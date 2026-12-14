-- Takumi Sushi loyalty platform — Postgres schema (Supabase or any Postgres 14+).
-- Safe to run more than once. Only the server (Vercel functions) connects to the database;
-- RLS is enabled with no policies, so Supabase's public API keys can read or write nothing.

create extension if not exists pgcrypto;
create extension if not exists citext;

do $$ begin
  create type staff_role as enum ('staff','manager','admin');
exception when duplicate_object then null; end $$;
do $$ begin
  create type reward_status as enum ('none','unlocked');
exception when duplicate_object then null; end $$;
do $$ begin
  create type tx_type as enum ('stamp','redeem','rejected','adjust','expire');
exception when duplicate_object then null; end $$;

create table if not exists settings (
  id              int primary key default 1 check (id = 1),
  restaurant_name text not null default 'Takumi Sushi',
  currency        text not null default '€',
  timezone        text not null default 'Europe/Paris',
  promo_message   text not null default 'Seasonal special: aburi salmon is back on the counter.',
  sms_enabled     boolean not null default false,
  freq_cap_hours  int not null default 24
);

create table if not exists staff (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  email         citext not null unique,
  password_hash text not null,
  role          staff_role not null default 'staff',
  active        boolean not null default true,
  failed_logins int not null default 0,
  locked_until  timestamptz,
  created_at    timestamptz not null default now()
);

create table if not exists loyalty_rules (
  id                   int primary key default 1 check (id = 1),
  visits_required      int not null default 5 check (visits_required between 2 and 20),
  reward_plates        int not null default 6 check (reward_plates between 1 and 20),
  min_spend_cents      int not null default 1500 check (min_spend_cents >= 0),
  cooldown_hours       int not null default 4 check (cooldown_hours >= 0),
  max_stamps_per_day   int not null default 1 check (max_stamps_per_day >= 1),
  reward_validity_days int not null default 60 check (reward_validity_days >= 1),
  dine_in_only         boolean not null default false,
  lock_before_redeem   boolean not null default true,
  blocked_redeem_dow   int[] not null default '{}',
  eligible_plates      text[] not null default array['Salmon nigiri','Tuna nigiri','Yellowtail nigiri','Ebi nigiri','Tamago nigiri','Salmon avocado maki','California maki','Cucumber maki','Inari'],
  attribution_days     int not null default 7,
  updated_at           timestamptz not null default now()
);

create table if not exists customers (
  id              uuid primary key default gen_random_uuid(),
  first_name      text not null,
  last_name       text,
  phone           text not null,
  email           citext not null,
  favourite_plate text not null default 'salmon',
  is_demo         boolean not null default false,
  created_at      timestamptz not null default now(),
  deleted_at      timestamptz
);
create unique index if not exists customers_phone_uq on customers (phone) where deleted_at is null;
create unique index if not exists customers_email_uq on customers (email) where deleted_at is null;

create table if not exists loyalty_cards (
  id                 uuid primary key default gen_random_uuid(),
  customer_id        uuid not null unique references customers on delete cascade,
  card_number        text not null unique,
  link_secret_hash   text not null unique,        -- sha256 of the personal-link secret
  token_salt         text not null default encode(gen_random_bytes(16),'hex'),
  stamps             int not null default 0,
  cycle              int not null default 1,
  total_visits       int not null default 0,
  spend_cents        bigint not null default 0,
  first_visit_at     timestamptz,
  last_visit_at      timestamptz,
  reward_status      reward_status not null default 'none',
  current_reward_id  uuid,
  rewards_unlocked   int not null default 0,
  rewards_redeemed   int not null default 0,
  apple_serial       text unique default encode(gen_random_bytes(12),'hex'),
  apple_auth_token   text default encode(gen_random_bytes(20),'hex'),
  wallet_apple       boolean not null default false,
  wallet_google      boolean not null default false,
  last_inactive_msg_at timestamptz,
  last_offer_at      timestamptz,
  updated_at         timestamptz not null default now()
);

create table if not exists rewards (
  id           uuid primary key default gen_random_uuid(),
  card_id      uuid not null references loyalty_cards on delete cascade,
  plates       int not null,
  unlocked_at  timestamptz not null default now(),
  expires_at   timestamptz not null,
  status       text not null default 'available' check (status in ('available','redeemed','expired')),
  seen         boolean not null default false,
  reminded     boolean not null default false,
  redeemed_at  timestamptz,
  redeemed_plates text[]
);
create index if not exists rewards_card on rewards (card_id);

create table if not exists transactions (
  id           uuid primary key default gen_random_uuid(),
  card_id      uuid references loyalty_cards on delete set null,
  type         tx_type not null,
  staff_id     uuid references staff,
  receipt_no   text,
  amount_cents int,
  order_type   text,
  plates       text[],
  stamps_after int,
  source       text,
  reason       text,
  created_at   timestamptz not null default now()
);
create unique index if not exists tx_receipt_once on transactions (receipt_no) where type = 'stamp';
create index if not exists tx_card_time on transactions (card_id, created_at desc);
create index if not exists tx_time on transactions (created_at desc);

create or replace function tx_append_only() returns trigger language plpgsql as $$
begin
  -- only the admin "remove demo data" action may lift this, inside its own transaction
  if current_setting('takumi.allow_delete', true) = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  raise exception 'transactions is append-only';
end $$;
drop trigger if exists tx_append_only on transactions;
create trigger tx_append_only before update or delete on transactions for each row execute function tx_append_only();

create table if not exists scan_sessions (
  id         uuid primary key default gen_random_uuid(),
  card_id    uuid not null references loyalty_cards on delete cascade,
  staff_id   uuid not null references staff,
  source     text not null,
  expires_at timestamptz not null default now() + interval '5 minutes',
  used_at    timestamptz
);

create table if not exists consent_records (
  id          bigserial primary key,
  customer_id uuid not null references customers on delete cascade,
  kind        text not null check (kind in ('terms','push','email','sms','marketing','erasure')),
  granted     boolean not null,
  source      text not null,
  user_agent  text,
  created_at  timestamptz not null default now()
);
create index if not exists consent_customer on consent_records (customer_id, kind, created_at desc);
create or replace view current_consent as
  select distinct on (customer_id, kind) customer_id, kind, granted
  from consent_records order by customer_id, kind, created_at desc, id desc;

create table if not exists push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references customers on delete cascade,
  endpoint    text not null unique,
  p256dh      text not null,
  auth        text not null,
  user_agent  text,
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz
);

create table if not exists wallet_registrations (
  device_library_id text not null,
  push_token   text not null,
  apple_serial text not null,
  created_at   timestamptz not null default now(),
  primary key (device_library_id, apple_serial)
);

create table if not exists automations (
  code      text primary key,
  name      text not null,
  kind      text not null check (kind in ('service','marketing')),
  trigger_desc text not null,
  enabled   boolean not null default true,
  channels  text[] not null,
  title_tpl text not null default '',
  body_tpl  text not null default '',
  params    jsonb not null default '{}'
);

create table if not exists campaigns (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  segment      text not null,
  channels     text[] not null,
  title_tpl    text not null,
  body_tpl     text not null,
  scheduled_at timestamptz not null default now(),
  status       text not null default 'scheduled' check (status in ('scheduled','sending','sent','cancelled')),
  created_by   uuid references staff,
  created_at   timestamptz not null default now(),
  sent_at      timestamptz
);

create table if not exists notifications (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references customers on delete cascade,
  channel     text not null check (channel in ('push','email','sms','wallet','inbox')),
  automation  text,
  campaign_id uuid references campaigns on delete set null,
  kind        text not null,
  title       text,
  body        text,
  status      text not null check (status in ('queued','delivered','failed','suppressed')),
  reason      text,
  clicked_at  timestamptz,
  converted_tx uuid,
  created_at  timestamptz not null default now()
);
create index if not exists notif_customer on notifications (customer_id, created_at desc);
create index if not exists notif_time on notifications (created_at desc);

create table if not exists audit_log (
  id        bigserial primary key,
  staff_id  uuid references staff,
  action    text not null,
  detail    jsonb,
  created_at timestamptz not null default now()
);

-- ---------- segmentation ----------
create or replace view customer_segments as
select c.id as customer_id, k.id as card_id,
  case
    when k.reward_status = 'unlocked' then 'reward_ready'
    when k.last_visit_at is null and now() - c.created_at < interval '14 days' then 'new'
    when k.last_visit_at is null then 'never'
    when now() - k.last_visit_at >= interval '45 days' then 'lapsed'
    when now() - k.last_visit_at >= interval '14 days' then 'at_risk'
    when k.total_visits >= 10 then 'vip'
    else 'active' end as segment
from customers c join loyalty_cards k on k.customer_id = c.id
where c.deleted_at is null;

-- ---------- stamp: all checks + write in one locked transaction ----------
create or replace function stamp_visit(p_scan uuid, p_staff uuid, p_receipt text, p_amount_cents int, p_order text)
returns jsonb language plpgsql as $$
declare s scan_sessions; k loyalty_cards; r loyalty_rules; tz text; last_ts timestamptz; today_n int;
  tx uuid; fail text; rw uuid;
begin
  select timezone into tz from settings where id = 1;
  select * into r from loyalty_rules where id = 1;
  select * into s from scan_sessions where id = p_scan for update;
  if not found or s.staff_id <> p_staff then return jsonb_build_object('ok',false,'error','Scan session not found — scan the card again.'); end if;
  select * into k from loyalty_cards where id = s.card_id for update;
  p_receipt := upper(trim(coalesce(p_receipt,'')));

  if s.expires_at < now() then fail := 'Scan session expired after 5 minutes — scan the card again.';
  elsif s.used_at is not null then fail := 'This scan was already used — one stamp per scan.';
  elsif p_receipt = '' then fail := 'Receipt number is required for every stamp.';
  elsif exists (select 1 from transactions where type = 'stamp' and receipt_no = p_receipt) then fail := 'Receipt ' || p_receipt || ' was already stamped — duplicate blocked.';
  elsif coalesce(p_amount_cents,0) < r.min_spend_cents then fail := 'Below the qualifying minimum purchase.';
  elsif r.dine_in_only and p_order <> 'dine-in' then fail := 'Only dine-in orders qualify.';
  elsif r.lock_before_redeem and k.reward_status = 'unlocked' then fail := 'Card is complete — redeem the free plates first.';
  end if;
  if fail is null then
    select max(created_at) into last_ts from transactions where card_id = k.id and type = 'stamp';
    if last_ts is not null and now() - last_ts < make_interval(hours => r.cooldown_hours) then
      fail := 'Already stamped ' || greatest(1, round(extract(epoch from now() - last_ts)/60))::int || ' min ago — one stamp per visit.';
    end if;
  end if;
  if fail is null then
    select count(*) into today_n from transactions where card_id = k.id and type = 'stamp'
      and created_at >= (date_trunc('day', now() at time zone tz) at time zone tz);
    if today_n >= r.max_stamps_per_day then fail := 'Daily stamp limit reached for this card.'; end if;
  end if;

  if fail is not null then
    insert into transactions(card_id,type,staff_id,receipt_no,amount_cents,order_type,reason,source)
      values (k.id,'rejected',p_staff,nullif(p_receipt,''),p_amount_cents,p_order,fail,s.source);
    return jsonb_build_object('ok',false,'error',fail,'card_id',k.id);
  end if;

  update scan_sessions set used_at = now() where id = p_scan;
  update loyalty_cards set stamps = stamps + 1, total_visits = total_visits + 1, spend_cents = spend_cents + p_amount_cents,
    first_visit_at = coalesce(first_visit_at, now()), last_visit_at = now(), updated_at = now()
    where id = k.id returning * into k;
  insert into transactions(card_id,type,staff_id,receipt_no,amount_cents,order_type,stamps_after,source)
    values (k.id,'stamp',p_staff,p_receipt,p_amount_cents,p_order,k.stamps,s.source) returning id into tx;

  if k.stamps >= r.visits_required then
    insert into rewards(card_id,plates,expires_at) values (k.id, r.reward_plates, now() + make_interval(days => r.reward_validity_days)) returning id into rw;
    update loyalty_cards set stamps = r.visits_required, reward_status = 'unlocked', current_reward_id = rw,
      rewards_unlocked = rewards_unlocked + 1 where id = k.id returning * into k;
  end if;

  update notifications set converted_tx = tx where id = (
    select n.id from notifications n where n.customer_id = k.customer_id and n.status = 'delivered'
      and n.channel in ('push','email','sms') and n.converted_tx is null
      and n.created_at > now() - make_interval(days => r.attribution_days)
    order by n.created_at desc limit 1);

  return jsonb_build_object('ok',true,'tx',tx,'card_id',k.id,'stamps',k.stamps,'total_visits',k.total_visits,'unlocked',k.reward_status = 'unlocked' and rw is not null);
end $$;

create or replace function redeem_reward(p_scan uuid, p_staff uuid, p_plates text[])
returns jsonb language plpgsql as $$
declare s scan_sessions; k loyalty_cards; r loyalty_rules; rw rewards; tz text; fail text; tx uuid;
begin
  select timezone into tz from settings where id = 1;
  select * into r from loyalty_rules where id = 1;
  select * into s from scan_sessions where id = p_scan for update;
  if not found or s.staff_id <> p_staff then return jsonb_build_object('ok',false,'error','Scan session not found — scan the card again.'); end if;
  select * into k from loyalty_cards where id = s.card_id for update;
  select * into rw from rewards where id = k.current_reward_id;

  if s.expires_at < now() then fail := 'Scan session expired — scan the card again.';
  elsif s.used_at is not null then fail := 'This scan was already used.';
  elsif k.reward_status <> 'unlocked' or rw.id is null or rw.status <> 'available' then fail := 'No reward available on this card.';
  elsif rw.expires_at < now() then fail := 'This reward expired on ' || to_char(rw.expires_at at time zone tz, 'DD Mon YYYY') || '.';
  elsif extract(dow from now() at time zone tz)::int = any(r.blocked_redeem_dow) then fail := 'Rewards cannot be redeemed today.';
  elsif coalesce(array_length(p_plates,1),0) not between 1 and rw.plates then fail := 'Choose between 1 and ' || rw.plates || ' plates.';
  elsif not (p_plates <@ r.eligible_plates) then fail := 'One of the plates is not eligible for the reward.';
  end if;
  if fail is not null then
    insert into transactions(card_id,type,staff_id,reason,source) values (k.id,'rejected',p_staff,fail,s.source);
    return jsonb_build_object('ok',false,'error',fail,'card_id',k.id);
  end if;

  update scan_sessions set used_at = now() where id = p_scan;
  update rewards set status = 'redeemed', redeemed_at = now(), redeemed_plates = p_plates where id = rw.id;
  update loyalty_cards set reward_status = 'none', current_reward_id = null, stamps = 0, cycle = cycle + 1,
    rewards_redeemed = rewards_redeemed + 1, last_visit_at = now(), updated_at = now() where id = k.id;
  insert into transactions(card_id,type,staff_id,plates,stamps_after,source) values (k.id,'redeem',p_staff,p_plates,0,s.source) returning id into tx;
  return jsonb_build_object('ok',true,'tx',tx,'card_id',k.id);
end $$;

-- lock down Supabase's public API roles (the app connects as the database owner)
do $$ declare t text; begin
  foreach t in array array['settings','staff','loyalty_rules','customers','loyalty_cards','rewards','transactions','scan_sessions',
    'consent_records','push_subscriptions','wallet_registrations','automations','campaigns','notifications','audit_log'] loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;

-- ---------- defaults ----------
insert into settings (id) values (1) on conflict do nothing;
insert into loyalty_rules (id) values (1) on conflict do nothing;
insert into automations (code,name,kind,trigger_desc,channels,title_tpl,body_tpl,params) values
 ('A','Welcome','service','Immediately after registration','{inbox,push,email}','Welcome to {restaurant}','Welcome to {restaurant}! Your sushi loyalty journey starts now. Scan your card on every visit and unlock {plates} free sushi plates!','{}'),
 ('B','After first visit','service','First qualifying visit','{inbox,push}','First visit validated','Your first sushi visit is validated! You''re one step closer to enjoying {plates} free plates.','{}'),
 ('C','Loyalty progress','service','Customer reaches visit number n','{inbox,push}','You''re halfway there!','Just {left} more visits to unlock your {plates} free sushi plates.','{"n":3}'),
 ('D','Inactive customers','marketing','No visit for n days','{inbox,push,email}','We miss you','We miss you! Your favorite sushi is waiting for you. Come back and continue your loyalty journey.','{"days":14}'),
 ('E','Reward unlocked','service','Final visit of the cycle','{inbox,push,email,sms}','{plates} free plates unlocked','Congratulations! You''ve unlocked {plates} FREE sushi plates. Your next sushi experience is on us!','{}'),
 ('F','Reward reminder','service','Reward unredeemed after n days','{inbox,push,sms}','Your free plates are waiting','Your {plates} free sushi plates are waiting for you! Don''t miss out.','{"days":7}'),
 ('G','Personalised offers','marketing','Weekly, by segment and favourite plate','{inbox,push,email}','','',
  '{"weekday":4,"offers":{
    "new":{"t":"Your first visit, sweetened","b":"Free miso soup with your first order, {first}. Show your card at the till."},
    "never":{"t":"Your card is ready to use","b":"Free miso soup with your first order, {first}."},
    "active":{"t":"{fav} season is here","b":"Regulars who love {fav} get first taste of our aburi tasting plate this week."},
    "vip":{"t":"Chef''s counter, reserved for you","b":"Book the 8-piece omakase preview before it opens to the public."},
    "at_risk":{"t":"Mochi on us this week","b":"Come back by Sunday and dessert is on the house. Your stamps are waiting."},
    "lapsed":{"t":"We saved you a seat","b":"15% off your next dinner, {first}. Valid for 10 days."},
    "close":{"t":"One visit to go","b":"Your next visit unlocks {plates} free plates."}}}')
on conflict (code) do nothing;
