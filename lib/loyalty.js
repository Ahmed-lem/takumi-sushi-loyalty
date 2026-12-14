// Customer card and staff till operations.
import { HttpError, all, cardNumber, cleanPhone, config, one, q, randomToken, sha256, str, tx, validEmail, validPhone, fill } from './core.js';
import { fire, consentMap, emailReady, deliver } from './notify.js';
import { issueToken, verifyToken } from './token.js';
import { walletUpdate } from './wallet.js';

const CONSENTS = ['email', 'sms', 'marketing'];

/* ======================= customers ======================= */
export async function register(body, ua) {
  const first = str(body.first, 60), last = str(body.last, 60), email = str(body.email).toLowerCase(), phone = cleanPhone(body.phone);
  if (!first) throw new HttpError(400, 'Please enter your first name.');
  if (!validPhone(phone)) throw new HttpError(400, 'Please enter a valid mobile number, e.g. +33 6 12 34 56 78.');
  if (!validEmail(email)) throw new HttpError(400, 'Please enter a valid email address.');
  if (!body.consent?.terms) throw new HttpError(400, 'Please accept the programme terms to create your card.');
  const secret = randomToken(24);
  let created;
  try {
    created = await tx(async (c) => {
      const cu = (await c.query(`insert into customers (first_name,last_name,phone,email) values ($1,$2,$3,$4) returning *`, [first, last || null, phone, email])).rows[0];
      let card;
      for (let i = 0; i < 5 && !card; i++) {
        card = (await c.query(`insert into loyalty_cards (customer_id, card_number, link_secret_hash) values ($1,$2,$3)
          on conflict (card_number) do nothing returning *`, [cu.id, cardNumber(), sha256(secret)])).rows[0];
      }
      await c.query(`insert into consent_records (customer_id, kind, granted, source, user_agent)
        select $1, k, g, 'registration', $3 from unnest($2::text[], $4::bool[]) as t(k, g)`,
        [cu.id, ['terms', ...CONSENTS], ua, [true, ...CONSENTS.map((k) => !!body.consent[k])]]);
      return { cu, card };
    });
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'A card already exists for this phone number or email. Use “Lost your card link?” to get it back.');
    throw e;
  }
  await fire('A', created.cu, created.card);
  return { secret, card_number: created.card.card_number };
}

/** Lost link: issue a new secret (old link stops working) and email it, if email is configured. */
export async function recoverLink(body, base) {
  const email = str(body.email).toLowerCase();
  const generic = { ok: true, message: 'If a card exists for this email, we’ve sent its link. No email? Ask our staff at the till.' };
  if (!validEmail(email) || !emailReady()) return generic;
  const cu = await one('select c.*, k.id as card_id from customers c join loyalty_cards k on k.customer_id=c.id where c.email=$1 and c.deleted_at is null', [email]);
  if (!cu) return generic;
  const secret = randomToken(24);
  await q('update loyalty_cards set link_secret_hash=$2 where id=$1', [cu.card_id, sha256(secret)]);
  const { settings } = await config();
  await deliver(cu, 'email', { kind: 'service', title: `Your ${settings.restaurant_name} card`, body: `Here is your personal card link: ${base}/c/${secret} — keep it private.` }, { email: true });
  return generic;
}

export async function cardView(card) {
  const { settings, rules } = await config();
  const [reward, visits, inbox, consentRows, subs] = await Promise.all([
    card.current_reward_id ? one('select * from rewards where id=$1', [card.current_reward_id]) : null,
    all(`select type, created_at, receipt_no, order_type, stamps_after, plates, reason from transactions
      where card_id=$1 and type <> 'rejected' order by created_at desc limit 30`, [card.id]),
    all(`select id, title, body, created_at, clicked_at, kind from notifications where customer_id=$1 and channel='inbox' and status='delivered'
      order by created_at desc limit 30`, [card.customer_id]),
    consentMap([card.customer_id]),
    one('select count(*)::int n from push_subscriptions where customer_id=$1 and revoked_at is null', [card.customer_id]),
  ]);
  const consent = consentRows[card.customer_id] || {};
  const seg = await one('select segment from customer_segments where customer_id=$1', [card.customer_id]);
  const g = await one(`select params from automations where code='G'`);
  const segKey = card.stamps === rules.visits_required - 1 && card.reward_status !== 'unlocked' ? 'close' : seg?.segment;
  const o = g?.params?.offers?.[segKey];
  const v = { first: card.first_name, fav: card.favourite_plate, plates: rules.reward_plates, restaurant: settings.restaurant_name };
  return {
    restaurant: settings.restaurant_name, currency: settings.currency, promo: settings.promo_message,
    rules: { visits: rules.visits_required, plates: rules.reward_plates, minSpend: rules.min_spend_cents / 100, dineInOnly: rules.dine_in_only, validityDays: rules.reward_validity_days, eligible: rules.eligible_plates },
    card: { number: card.card_number, stamps: card.stamps, totalVisits: card.total_visits, memberSince: card.member_since, walletApple: card.wallet_apple, walletGoogle: card.wallet_google, rewardsRedeemed: card.rewards_redeemed },
    customer: { first: card.first_name, last: card.last_name, phone: card.phone, email: card.email, fav: card.favourite_plate },
    reward: reward && reward.status === 'available' ? { plates: reward.plates, expiresAt: reward.expires_at, seen: reward.seen } : null,
    consent: { email: !!consent.email, sms: !!consent.sms, marketing: !!consent.marketing, push: !!consent.push && subs.n > 0 },
    offer: o ? { title: fill(o.t, v), body: fill(o.b, v) } : null,
    visits, inbox,
  };
}
export const cardToken = (card) => issueToken(card);

export async function updateProfile(card, body, ua) {
  const first = str(body.first, 60) || card.first_name, last = str(body.last, 60);
  const email = body.email !== undefined ? str(body.email).toLowerCase() : card.email;
  const phone = body.phone !== undefined ? cleanPhone(body.phone) : card.phone;
  if (!validEmail(email)) throw new HttpError(400, 'Please enter a valid email address.');
  if (!validPhone(phone)) throw new HttpError(400, 'Please enter a valid mobile number.');
  const fav = ['salmon', 'tuna', 'yellowtail', 'ebi', 'tamago', 'eel'].includes(body.fav) ? body.fav : card.favourite_plate;
  try {
    await q('update customers set first_name=$2, last_name=$3, email=$4, phone=$5, favourite_plate=$6 where id=$1', [card.customer_id, first, last || null, email, phone, fav]);
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'Another card already uses this phone or email.'); throw e; }
  const cur = (await consentMap([card.customer_id]))[card.customer_id] || {};
  for (const k of CONSENTS) if (k in (body.consent || {}) && !!body.consent[k] !== !!cur[k])
    await q(`insert into consent_records (customer_id, kind, granted, source, user_agent) values ($1,$2,$3,'customer settings',$4)`, [card.customer_id, k, !!body.consent[k], ua]);
  return { ok: true };
}

export async function savePush(card, sub, ua) {
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !/^https:\/\//.test(sub.endpoint)) throw new HttpError(400, 'Invalid push subscription.');
  await q(`insert into push_subscriptions (customer_id, endpoint, p256dh, auth, user_agent) values ($1,$2,$3,$4,$5)
    on conflict (endpoint) do update set customer_id=excluded.customer_id, p256dh=excluded.p256dh, auth=excluded.auth, revoked_at=null`,
    [card.customer_id, sub.endpoint, sub.keys.p256dh, sub.keys.auth, ua]);
  await q(`insert into consent_records (customer_id, kind, granted, source, user_agent) values ($1,'push',true,'push permission prompt',$2)`, [card.customer_id, ua]);
  return { ok: true };
}
export async function removePush(card, ua) {
  await q('update push_subscriptions set revoked_at=now() where customer_id=$1 and revoked_at is null', [card.customer_id]);
  await q(`insert into consent_records (customer_id, kind, granted, source, user_agent) values ($1,'push',false,'customer settings',$2)`, [card.customer_id, ua]);
  return { ok: true };
}
export async function markSeen(card) { if (card.current_reward_id) await q('update rewards set seen=true where id=$1', [card.current_reward_id]); return { ok: true }; }
export async function markClicked(card, id) {
  await q('update notifications set clicked_at=coalesce(clicked_at, now()) where id=$1 and customer_id=$2', [id, card.customer_id]); return { ok: true };
}
export async function trackClick(id) {
  if (/^[0-9a-f-]{36}$/i.test(String(id || ''))) {
    const n = await one('update notifications set clicked_at=coalesce(clicked_at, now()) where id=$1 returning customer_id, created_at', [id]);
    // mark the matching inbox copy as read too
    if (n) await q(`update notifications set clicked_at=coalesce(clicked_at, now()) where customer_id=$1 and channel='inbox' and abs(extract(epoch from created_at - $2::timestamptz)) < 5`, [n.customer_id, n.created_at]);
  }
}
export async function deleteCustomer(customerId, source) {
  await tx(async (c) => {
    await c.query(`update customers set first_name='Deleted', last_name='customer', email=concat('deleted-', id, '@invalid'), phone=concat('deleted-', id),
      deleted_at=now() where id=$1`, [customerId]);
    await c.query('update loyalty_cards set link_secret_hash=$2 where customer_id=$1', [customerId, sha256(randomToken())]);
    await c.query('update push_subscriptions set revoked_at=now() where customer_id=$1', [customerId]);
    await c.query(`insert into consent_records (customer_id, kind, granted, source) values ($1,'erasure',false,$2)`, [customerId, source]);
  });
  return { ok: true };
}

/* ======================= staff till ======================= */
async function cardSummary(cardId) {
  const { rules } = await config();
  const card = await one(`select k.id, k.card_number, k.stamps, k.total_visits, k.last_visit_at, k.reward_status, k.rewards_redeemed,
    c.first_name, c.last_name, r.expires_at as reward_expires, r.plates as reward_plates
    from loyalty_cards k join customers c on c.id=k.customer_id left join rewards r on r.id=k.current_reward_id where k.id=$1 and c.deleted_at is null`, [cardId]);
  if (!card) throw new HttpError(404, 'Card not found or closed.');
  const history = await all(`select t.type, t.created_at, t.receipt_no, t.stamps_after, t.reason, t.amount_cents, s.name as staff
    from transactions t left join staff s on s.id=t.staff_id where t.card_id=$1 order by t.created_at desc limit 8`, [cardId]);
  return { ...card, visits_required: rules.visits_required, eligible: rules.eligible_plates, history };
}
export async function scan(staff, body) {
  let cardId, source;
  if (body.manual) {
    if (staff.role === 'staff') {
      await q(`insert into transactions (type, staff_id, reason, source) values ('rejected',$1,$2,'manual')`, [staff.id, 'Manual lookup refused: needs a manager']);
      throw new HttpError(403, 'Manual lookup needs a manager — ask the customer to open their live card.');
    }
    const term = str(body.manual).toUpperCase().replace(/\s/g, '');
    const digits = term.replace(/\D/g, '');
    const row = await one(`select k.id from loyalty_cards k join customers c on c.id=k.customer_id where c.deleted_at is null and
      (k.card_number=$1 or ($2 <> '' and length($2) >= 6 and right(regexp_replace(c.phone,'\\D','','g'), length($2)) = $2)) limit 1`, [term, digits]);
    if (!row) throw new HttpError(404, 'No card matches that number or phone.');
    cardId = row.id; source = 'manual';
  } else {
    const v = await verifyToken(body.token);
    if (v.error) {
      await q(`insert into transactions (card_id, type, staff_id, reason, source) values ($1,'rejected',$2,$3,'qr')`, [v.cardId || null, staff.id, v.error]);
      throw new HttpError(422, v.error);
    }
    cardId = v.cardId; source = v.source;
  }
  const s = await one('insert into scan_sessions (card_id, staff_id, source) values ($1,$2,$3) returning id, expires_at', [cardId, staff.id, source]);
  return { scan: s.id, expiresAt: s.expires_at, source, card: await cardSummary(cardId) };
}

async function afterChange(cardId, events) {
  const card = await one(`select k.*, c.first_name, c.email, c.phone, c.favourite_plate, c.deleted_at, c.id as cid
    from loyalty_cards k join customers c on c.id=k.customer_id where k.id=$1`, [cardId]);
  const cust = { ...card, id: card.cid };
  const C = await one(`select params from automations where code='C'`);
  const { rules } = await config();
  if (events.stamp) {
    if (card.total_visits === 1) await fire('B', cust, card);
    if (card.stamps === Number(C?.params?.n) && card.reward_status !== 'unlocked' && card.stamps < rules.visits_required) await fire('C', cust, card);
    if (events.unlocked) await fire('E', cust, card);
  }
  await walletUpdate(cardId).catch(() => {});
}
export async function stamp(staff, body) {
  const amount = Math.round(Number(String(body.amount ?? '').replace(',', '.')) * 100);
  if (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000) throw new HttpError(400, 'Enter the receipt amount.');
  if (!/^[0-9a-f-]{36}$/i.test(String(body.scan || ''))) throw new HttpError(400, 'Scan the card first.');
  let r;
  try {
    r = (await one('select stamp_visit($1,$2,$3,$4,$5) as r', [body.scan, staff.id, str(body.receipt, 40), amount, body.order === 'takeaway' ? 'takeaway' : 'dine-in'])).r;
  } catch (e) { if (e.code === '23505') throw new HttpError(422, 'This receipt was already stamped — duplicate blocked.'); throw e; }
  if (!r.ok) throw new HttpError(422, r.error);
  await afterChange(r.card_id, { stamp: true, unlocked: r.unlocked });
  return { ...r, card: await cardSummary(r.card_id) };
}
export async function redeem(staff, body) {
  const plates = Array.isArray(body.plates) ? body.plates.map((p) => str(p, 60)).slice(0, 20) : [];
  if (!/^[0-9a-f-]{36}$/i.test(String(body.scan || ''))) throw new HttpError(400, 'Scan the card first.');
  const r = (await one('select redeem_reward($1,$2,$3) as r', [body.scan, staff.id, plates])).r;
  if (!r.ok) throw new HttpError(422, r.error);
  await afterChange(r.card_id, {});
  return { ...r, card: await cardSummary(r.card_id) };
}
export async function staffToday(staff) {
  const { settings } = await config();
  return all(`select t.created_at, t.type, t.receipt_no, t.stamps_after, t.reason, t.amount_cents, c.first_name, c.last_name
    from transactions t left join loyalty_cards k on k.id=t.card_id left join customers c on c.id=k.customer_id
    where t.staff_id=$1 and t.created_at >= (date_trunc('day', now() at time zone $2) at time zone $2) order by t.created_at desc limit 50`, [staff.id, settings.timezone]);
}
