// Admin CRM: analytics, customers, campaigns, automations, rules, staff, logs and exports.
import { HttpError, all, config, one, q, randomToken, resetConfigCache, sha256, str, tx, validEmail } from './core.js';
import { deliver, fire } from './notify.js';
import { hashPassword } from './auth.js';
import { audience, sendCampaign } from './automations.js';
import { walletUpdate } from './wallet.js';
import { deleteCustomer } from './loyalty.js';

const SEGMENTS = ['all', 'new', 'never', 'active', 'vip', 'at_risk', 'lapsed', 'reward_ready', 'close'];
const audit = (staff, action, detail) => q('insert into audit_log (staff_id, action, detail) values ($1,$2,$3)', [staff.id, action, detail]);

export async function overview() {
  const { rules, settings } = await config();
  const k = await one(`
    with st as (select t.card_id, t.created_at, t.amount_cents from transactions t where t.type='stamp'),
    gaps as (select created_at - lag(created_at) over (partition by card_id order by created_at) g from st)
    select
      (select count(*) from customers where deleted_at is null)::int total,
      (select count(*) from customers where deleted_at is null and created_at > now() - interval '30 days')::int new30,
      (select count(*) from loyalty_cards k join customers c on c.id=k.customer_id where c.deleted_at is null and k.last_visit_at > now() - interval '30 days')::int active,
      (select count(*) from loyalty_cards k join customers c on c.id=k.customer_id where c.deleted_at is null and k.total_visits >= 2)::int returning_n,
      (select count(*) from loyalty_cards where first_visit_at < now() - interval '30 days')::int cohort,
      (select count(*) from loyalty_cards k where k.first_visit_at < now() - interval '30 days' and exists (select 1 from st where st.card_id=k.id
         and st.created_at > k.first_visit_at + interval '1 hour' and st.created_at <= k.first_visit_at + interval '60 days'))::int retained,
      (select count(*) from st where created_at > now() - interval '30 days')::int visits30,
      (select extract(epoch from avg(g))/86400 from gaps where g is not null)::float avg_gap,
      (select count(*) from rewards)::int unlocked,
      (select count(*) from rewards where status='redeemed')::int redeemed,
      (select count(*) from loyalty_cards where reward_status='unlocked')::int ready,
      (select coalesce(sum(amount_cents),0) from st where created_at > now() - interval '30 days')::bigint rev30,
      (select coalesce(sum(amount_cents),0) from st)::bigint rev`);
  const weeks = await all(`select to_char(w, 'DD Mon') label, (select count(*) from transactions t where t.type='stamp' and t.created_at >= w and t.created_at < w + interval '7 days')::int n
    from generate_series(date_trunc('day', now()) - interval '77 days', date_trunc('day', now()), interval '7 days') w order by w`);
  const dist = await all(`select case when k.reward_status='unlocked' then -1 else k.stamps end s, count(*)::int n from loyalty_cards k join customers c on c.id=k.customer_id
    where c.deleted_at is null group by 1 order by 1`);
  const segments = await all(`select segment, count(*)::int n from customer_segments group by 1`);
  const channels = await all(`select channel, count(*)::int sent, count(*) filter (where status='delivered')::int delivered,
    count(*) filter (where status='delivered' and clicked_at is not null)::int clicked, count(*) filter (where converted_tx is not null)::int converted
    from notifications where channel in ('push','email','sms','inbox') group by 1`);
  const scenarios = await all(`select automation code, count(*) filter (where status='delivered')::int delivered, count(*) filter (where clicked_at is not null)::int clicked
    from notifications where automation is not null and channel <> 'inbox' group by 1`);
  return { kpi: k, weeks, dist, segments, channels, scenarios, visitsRequired: rules.visits_required, currency: settings.currency, attributionDays: rules.attribution_days };
}

export async function customers(query) {
  const term = str(query.q, 80), seg = SEGMENTS.includes(query.seg) ? query.seg : 'all';
  const { rules } = await config();
  return all(`select c.id, c.first_name, c.last_name, c.phone, c.email, c.created_at, c.is_demo, k.card_number, k.stamps, k.total_visits, k.last_visit_at,
      k.reward_status, k.rewards_redeemed, k.spend_cents, s.segment,
      coalesce((select json_object_agg(kind, granted) from current_consent cc where cc.customer_id=c.id), '{}') consent,
      exists (select 1 from push_subscriptions p where p.customer_id=c.id and p.revoked_at is null) push_device
    from customers c join loyalty_cards k on k.customer_id=c.id join customer_segments s on s.customer_id=c.id
    where c.deleted_at is null
      and ($1 = '' or concat_ws(' ', c.first_name, c.last_name, c.email, c.phone, k.card_number) ilike '%' || $1 || '%')
      and ($2 = 'all' or ($2 = 'close' and k.stamps = $3 and k.reward_status <> 'unlocked') or s.segment = $2)
    order by k.last_visit_at desc nulls last, c.created_at desc limit 500`, [term, seg, rules.visits_required - 1]);
}
export async function customerDetail(id) {
  const c = await one(`select c.*, k.id card_id, k.card_number, k.stamps, k.total_visits, k.spend_cents, k.rewards_redeemed, k.rewards_unlocked, k.reward_status,
      k.wallet_apple, k.wallet_google, k.last_visit_at, s.segment
    from customers c join loyalty_cards k on k.customer_id=c.id join customer_segments s on s.customer_id=c.id where c.id=$1`, [id]);
  if (!c) throw new HttpError(404, 'Customer not found.');
  const [txs, notes, consent] = await Promise.all([
    all(`select t.*, s.name staff from transactions t left join staff s on s.id=t.staff_id where card_id=$1 order by created_at desc limit 50`, [c.card_id]),
    all(`select * from notifications where customer_id=$1 order by created_at desc limit 50`, [id]),
    all(`select * from consent_records where customer_id=$1 order by created_at desc`, [id])]);
  return { customer: c, transactions: txs, notifications: notes, consent };
}
export async function adjustStamps(staff, body) {
  const delta = Math.trunc(Number(body.delta)), reason = str(body.reason, 200);
  if (!delta || Math.abs(delta) > 20 || !reason) throw new HttpError(400, 'Enter a non-zero number of stamps and a reason.');
  const { rules } = await config();
  const res = await tx(async (cn) => {
    const k = (await cn.query(`select k.* from loyalty_cards k where customer_id=$1 for update`, [body.id])).rows[0];
    if (!k) throw new HttpError(404, 'Customer not found.');
    if (k.reward_status === 'unlocked' && delta > 0) throw new HttpError(422, 'This card already has a reward waiting — redeem it first.');
    const stamps = Math.max(0, Math.min(rules.visits_required, k.stamps + delta));
    let unlocked = false;
    await cn.query('update loyalty_cards set stamps=$2, updated_at=now() where id=$1', [k.id, stamps]);
    if (stamps >= rules.visits_required) {
      const rw = (await cn.query(`insert into rewards (card_id, plates, expires_at) values ($1,$2, now() + make_interval(days => $3)) returning id`, [k.id, rules.reward_plates, rules.reward_validity_days])).rows[0];
      await cn.query(`update loyalty_cards set reward_status='unlocked', current_reward_id=$2, rewards_unlocked=rewards_unlocked+1 where id=$1`, [k.id, rw.id]);
      unlocked = true;
    }
    await cn.query(`insert into transactions (card_id, type, staff_id, stamps_after, reason, source) values ($1,'adjust',$2,$3,$4,'admin')`, [k.id, staff.id, stamps, `${delta > 0 ? '+' : ''}${delta}: ${reason}`]);
    return { cardId: k.id, unlocked };
  });
  if (res.unlocked) { const c = await one(`select c.*, k.stamps from customers c join loyalty_cards k on k.customer_id=c.id where c.id=$1`, [body.id]); await fire('E', c, c); }
  await walletUpdate(res.cardId).catch(() => {});
  return { ok: true };
}
export async function directMessage(staff, body) {
  const text = str(body.body, 500), title = str(body.title, 80);
  if (!text) throw new HttpError(400, 'Write a message.');
  const c = await one('select * from customers where id=$1', [body.id]);
  if (!c) throw new HttpError(404, 'Customer not found.');
  const { settings } = await config();
  const kind = body.kind === 'service' ? 'service' : 'marketing';
  const out = [];
  for (const ch of ['inbox', 'push', 'email']) out.push(await deliver(c, ch, { title: title || settings.restaurant_name, body: text, kind }));
  await audit(staff, 'direct_message', { customer: c.id, kind });
  return { results: out };
}
export async function newCardLink(staff, body) {
  const secret = randomToken(24);
  const r = await q('update loyalty_cards set link_secret_hash=$2 where customer_id=$1', [body.id, sha256(secret)]);
  if (!r.rowCount) throw new HttpError(404, 'Customer not found.');
  await audit(staff, 'new_card_link', { customer: body.id });
  return { path: `/c/${secret}` };
}
export async function removeCustomer(staff, body) { await deleteCustomer(body.id, 'admin: ' + staff.name); await audit(staff, 'delete_customer', { customer: body.id }); return { ok: true }; }

/* ---------- campaigns ---------- */
export const listCampaigns = () => all(`select cp.*, s.name created_by_name,
    (select count(*) from notifications n where n.campaign_id=cp.id)::int sent,
    (select count(*) from notifications n where n.campaign_id=cp.id and n.status='delivered')::int delivered,
    (select count(*) from notifications n where n.campaign_id=cp.id and n.clicked_at is not null)::int clicked,
    (select count(*) from notifications n where n.campaign_id=cp.id and n.converted_tx is not null)::int converted
  from campaigns cp left join staff s on s.id=cp.created_by order by cp.created_at desc limit 100`);
export async function audienceSizes() {
  const out = {}; for (const s of SEGMENTS) out[s] = (await audience(s)).length; return out;
}
export async function createCampaign(staff, body) {
  const channels = ['inbox', 'push', 'email', 'sms'].filter((c) => body.channels?.includes(c));
  const name = str(body.name, 80), title = str(body.title, 80), text = str(body.body, 500);
  if (!name || !text || !channels.length || !SEGMENTS.includes(body.segment)) throw new HttpError(400, 'Add a name, message, audience and at least one channel.');
  const when = body.scheduledAt ? new Date(body.scheduledAt) : new Date();
  if (isNaN(when)) throw new HttpError(400, 'Invalid date.');
  const cp = await one(`insert into campaigns (name, segment, channels, title_tpl, body_tpl, scheduled_at, created_by) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
    [name, body.segment, channels, title || name, text, when, staff.id]);
  await audit(staff, 'create_campaign', { id: cp.id, name });
  if (when <= new Date()) {
    const claimed = await one(`update campaigns set status='sending' where id=$1 and status='scheduled' returning *`, [cp.id]);
    if (claimed) return { campaign: cp, result: await sendCampaign(claimed) };
  }
  return { campaign: cp };
}
export async function sendCampaignNow(staff, body) {
  const cp = await one(`update campaigns set status='sending' where id=$1 and status='scheduled' returning *`, [body.id]);
  if (!cp) throw new HttpError(409, 'This campaign was already sent or cancelled.');
  await audit(staff, 'send_campaign', { id: cp.id });
  return { result: await sendCampaign(cp) };
}
export async function cancelCampaign(staff, body) {
  await q(`update campaigns set status='cancelled' where id=$1 and status='scheduled'`, [body.id]);
  await audit(staff, 'cancel_campaign', { id: body.id }); return { ok: true };
}

/* ---------- automations / rules / settings ---------- */
export const listAutomations = () => all('select * from automations order by code');
export async function saveAutomation(staff, body) {
  const a = await one('select * from automations where code=$1', [body.code]);
  if (!a) throw new HttpError(404, 'Unknown automation.');
  const channels = ['inbox', 'push', 'email', 'sms'].filter((c) => body.channels?.includes(c));
  const params = { ...a.params };
  if ('n' in a.params) params.n = Math.max(1, Math.trunc(Number(body.params?.n) || a.params.n));
  if ('days' in a.params) params.days = Math.max(1, Math.trunc(Number(body.params?.days) || a.params.days));
  if (a.code === 'G') {
    if (body.params?.weekday !== undefined) params.weekday = Math.min(6, Math.max(0, Math.trunc(Number(body.params.weekday))));
    if (body.params?.offers) for (const k of Object.keys(a.params.offers)) if (body.params.offers[k]) params.offers[k] = { t: str(body.params.offers[k].t, 80), b: str(body.params.offers[k].b, 300) };
  }
  await q(`update automations set enabled=$2, channels=$3, title_tpl=$4, body_tpl=$5, params=$6 where code=$1`,
    [a.code, !!body.enabled, channels, a.code === 'G' ? '' : str(body.title, 80), a.code === 'G' ? '' : str(body.body, 500), params]);
  await audit(staff, 'save_automation', { code: a.code, enabled: !!body.enabled });
  return { ok: true };
}
export async function getRules() { const { rules, settings } = await config(true); return { rules, settings }; }
export async function saveRules(staff, body) {
  const r = body.rules || {}, s = body.settings || {};
  const int = (v, lo, hi) => { const n = Math.trunc(Number(v)); if (!Number.isFinite(n) || n < lo || n > hi) throw new HttpError(400, `Value out of range (${lo}–${hi}).`); return n; };
  const eligible = (Array.isArray(r.eligible_plates) ? r.eligible_plates : []).map((p) => str(p, 60)).filter(Boolean);
  if (!eligible.length) throw new HttpError(400, 'Choose at least one eligible plate.');
  const blocked = (r.blocked_redeem_dow || []).map(Number).filter((d) => d >= 0 && d <= 6);
  const tz = str(s.timezone, 60) || 'Europe/Paris';
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw new HttpError(400, 'Unknown time zone.'); }
  const visits = int(r.visits_required, 2, 20);
  await tx(async (c) => {
    await c.query(`update loyalty_rules set visits_required=$1, reward_plates=$2, min_spend_cents=$3, cooldown_hours=$4, max_stamps_per_day=$5,
      reward_validity_days=$6, dine_in_only=$7, lock_before_redeem=$8, blocked_redeem_dow=$9, eligible_plates=$10, attribution_days=$11, updated_at=now() where id=1`,
      [visits, int(r.reward_plates, 1, 20), Math.round(Number(r.min_spend) * 100) || 0, int(r.cooldown_hours, 0, 168), int(r.max_stamps_per_day, 1, 10),
       int(r.reward_validity_days, 1, 3650), !!r.dine_in_only, !!r.lock_before_redeem, blocked, eligible, int(r.attribution_days, 1, 60)]);
    await c.query(`update settings set restaurant_name=$1, currency=$2, timezone=$3, promo_message=$4, sms_enabled=$5, freq_cap_hours=$6 where id=1`,
      [str(s.restaurant_name, 60) || 'Takumi Sushi', str(s.currency, 4) || '€', tz, str(s.promo_message, 160), !!s.sms_enabled, int(s.freq_cap_hours ?? 24, 0, 720)]);
    await c.query(`update automations set params = jsonb_set(params, '{n}', to_jsonb(least((params->>'n')::int, $1 - 1))) where code='C'`, [visits]);
  });
  resetConfigCache();
  // cards that now meet a lower target unlock immediately
  const { rules } = await config(true);
  const ready = await all(`select k.id, k.customer_id from loyalty_cards k join customers c on c.id=k.customer_id where c.deleted_at is null and k.reward_status='none' and k.stamps >= $1`, [rules.visits_required]);
  for (const k of ready) {
    const rw = await one(`insert into rewards (card_id, plates, expires_at) values ($1,$2, now() + make_interval(days => $3)) returning id`, [k.id, rules.reward_plates, rules.reward_validity_days]);
    await q(`update loyalty_cards set stamps=$2, reward_status='unlocked', current_reward_id=$3, rewards_unlocked=rewards_unlocked+1, updated_at=now() where id=$1`, [k.id, rules.visits_required, rw.id]);
    const c = await one(`select c.*, k.stamps from customers c join loyalty_cards k on k.customer_id=c.id where c.id=$1`, [k.customer_id]);
    await fire('E', c, c);
  }
  await audit(staff, 'save_rules', { rules: body.rules, settings: body.settings, unlockedNow: ready.length });
  return { ok: true, unlockedNow: ready.length };
}

/* ---------- staff accounts ---------- */
export const listStaff = () => all('select id, name, email, role, active, locked_until, created_at from staff order by created_at');
export async function createStaff(staff, body) {
  const email = str(body.email).toLowerCase();
  if (!str(body.name) || !validEmail(email) || !['staff', 'manager', 'admin'].includes(body.role)) throw new HttpError(400, 'Name, valid email and role are required.');
  try {
    const s = await one('insert into staff (name, email, password_hash, role) values ($1,$2,$3,$4) returning id', [str(body.name, 60), email, await hashPassword(body.password), body.role]);
    await audit(staff, 'create_staff', { id: s.id, email, role: body.role });
    return { ok: true, id: s.id };
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'A staff account with this email exists.'); throw e; }
}
export async function updateStaff(staff, body) {
  const t = await one('select * from staff where id=$1', [body.id]);
  if (!t) throw new HttpError(404, 'Staff member not found.');
  if (t.id === staff.id && (body.active === false || (body.role && body.role !== 'admin'))) throw new HttpError(400, 'You can’t demote or deactivate yourself.');
  if (body.role && !['staff', 'manager', 'admin'].includes(body.role)) throw new HttpError(400, 'Invalid role.');
  await q('update staff set role=coalesce($2, role), active=coalesce($3, active), failed_logins=0, locked_until=null where id=$1', [t.id, body.role || null, typeof body.active === 'boolean' ? body.active : null]);
  if (body.password) await q('update staff set password_hash=$2 where id=$1', [t.id, await hashPassword(body.password)]);
  await audit(staff, 'update_staff', { id: t.id, role: body.role, active: body.active, password: !!body.password });
  return { ok: true };
}

/* ---------- logs & exports ---------- */
const LOGS = {
  tx: `select t.created_at, concat_ws(' ', c.first_name, c.last_name) customer, k.card_number, t.type, t.stamps_after, t.receipt_no, t.amount_cents, t.order_type,
        array_to_string(t.plates, '; ') plates, t.source, t.reason, s.name staff
       from transactions t left join loyalty_cards k on k.id=t.card_id left join customers c on c.id=k.customer_id left join staff s on s.id=t.staff_id
       where ($1 = 'all' or ($1 = 'rejected' and t.type='rejected') or ($1 = 'ok' and t.type <> 'rejected')) order by t.created_at desc limit $2`,
  notifications: `select n.created_at, concat_ws(' ', c.first_name, c.last_name) customer, n.channel, n.automation, cp.name campaign, n.kind, n.title, n.body,
        n.status, n.reason, n.clicked_at, (n.converted_tx is not null) visited
       from notifications n join customers c on c.id=n.customer_id left join campaigns cp on cp.id=n.campaign_id where $1 = $1 order by n.created_at desc limit $2`,
  consent: `select r.created_at, concat_ws(' ', c.first_name, c.last_name) customer, r.kind, r.granted, r.source
       from consent_records r join customers c on c.id=r.customer_id where $1 = $1 order by r.created_at desc limit $2`,
  audit: `select a.created_at, s.name staff, a.action, a.detail::text detail from audit_log a left join staff s on s.id=a.staff_id where $1 = $1 order by a.created_at desc limit $2`,
  customers: `select k.card_number, c.first_name, c.last_name, c.phone, c.email, c.created_at registered, k.total_visits, k.stamps, k.reward_status,
        k.rewards_redeemed, k.last_visit_at, s.segment, round(k.spend_cents/100.0, 2) spend,
        (select granted from current_consent x where x.customer_id=c.id and kind='email') email_ok,
        (select granted from current_consent x where x.customer_id=c.id and kind='sms') sms_ok,
        (select granted from current_consent x where x.customer_id=c.id and kind='marketing') marketing_ok,
        exists (select 1 from push_subscriptions p where p.customer_id=c.id and p.revoked_at is null) push_device
       from customers c join loyalty_cards k on k.customer_id=c.id join customer_segments s on s.customer_id=c.id where c.deleted_at is null and $1 = $1
       order by c.created_at limit $2`,
};
export async function logs(query) {
  const type = LOGS[query.type] ? query.type : 'tx';
  return all(LOGS[type], [query.filter || 'all', Math.min(Number(query.limit) || 200, 1000)]);
}
const csvCell = (v) => { if (v === null || v === undefined) return ''; v = v instanceof Date ? v.toISOString() : String(v); return /[",\n;]/.test(v) || /^[=+\-@]/.test(v) ? `"${v.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : v; };
export async function exportCsv(query) {
  let rows;
  if (query.type === 'kpi') {
    const o = await overview(), k = o.kpi;
    rows = [{ metric: 'report_date', value: new Date().toISOString() }, ...Object.entries({
      registered_customers: k.total, new_last_30_days: k.new30, active_members_30_days: k.active, returning_customers: k.returning_n,
      retention_60_days: k.cohort ? (k.retained / k.cohort * 100).toFixed(1) + '%' : '', visits_per_active_member_30_days: k.active ? (k.visits30 / k.active).toFixed(2) : '',
      avg_days_between_visits: k.avg_gap?.toFixed(1) ?? '', rewards_unlocked: k.unlocked, rewards_redeemed: k.redeemed, rewards_waiting: k.ready,
      member_revenue_30_days: (Number(k.rev30) / 100).toFixed(2), member_revenue_total: (Number(k.rev) / 100).toFixed(2),
      ...Object.fromEntries(o.channels.flatMap((c) => [[`${c.channel}_sent`, c.sent], [`${c.channel}_delivered`, c.delivered], [`${c.channel}_clicked`, c.clicked], [`${c.channel}_visit_after`, c.converted]])),
    }).map(([metric, value]) => ({ metric, value }))];
  } else rows = await logs({ type: query.type, filter: 'all', limit: 100000 });
  const head = rows.length ? Object.keys(rows[0]) : ['empty'];
  return '﻿' + [head.join(','), ...rows.map((r) => head.map((h) => csvCell(r[h])).join(','))].join('\n');
}

export async function removeDemo(staff) {
  const n = await tx(async (c) => {
    await c.query(`set local takumi.allow_delete = 'on'`);
    await c.query(`delete from transactions where card_id in (select k.id from loyalty_cards k join customers c on c.id=k.customer_id where c.is_demo)`);
    return (await c.query('delete from customers where is_demo')).rowCount;
  });
  await q(`delete from campaigns cp where cp.name like '[Demo]%'`);
  await audit(staff, 'remove_demo_data', { customers: n });
  return { removed: n };
}
