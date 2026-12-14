// Daily job (scenarios D, F, G + reward expiry) and the campaign scheduler.
import { all, config, fill, one, q } from './core.js';
import { consentMap, deliver, fire, templateVars } from './notify.js';
import { walletUpdate } from './wallet.js';

const SEGMENT_SQL = `select c.id, c.first_name, c.email, c.phone, c.favourite_plate, c.deleted_at, k.id as card_id, k.stamps, k.reward_status, s.segment
  from customers c join loyalty_cards k on k.customer_id=c.id join customer_segments s on s.customer_id=c.id where c.deleted_at is null`;

export async function audience(segment) {
  const { rules } = await config();
  if (segment === 'close') return all(SEGMENT_SQL + ` and k.stamps = $1 and k.reward_status <> 'unlocked'`, [rules.visits_required - 1]);
  if (segment === 'all') return all(SEGMENT_SQL);
  return all(SEGMENT_SQL + ' and s.segment = $1', [segment]);
}

export async function sendCampaign(cp) {
  const people = await audience(cp.segment);
  const consents = await consentMap(people.map((p) => p.id));
  const out = { recipients: people.length, delivered: 0, suppressed: 0, failed: 0 };
  for (const p of people) {
    const v = await templateVars(p, p);
    for (const ch of cp.channels) {
      const r = await deliver(p, ch, { title: fill(cp.title_tpl, v), body: fill(cp.body_tpl, v), kind: 'marketing', campaign_id: cp.id }, consents[p.id] || {});
      out[r.status]++;
    }
  }
  await q(`update campaigns set status='sent', sent_at=now() where id=$1`, [cp.id]);
  return out;
}
export async function runDueCampaigns() {
  const due = await all(`update campaigns set status='sending' where status='scheduled' and scheduled_at <= now() returning *`);
  for (const cp of due) await sendCampaign(cp);
  return due.length;
}

export async function runDaily({ forceOffers = false } = {}) {
  const out = { expired: 0, inactive: 0, reminders: 0, offers: 0, campaigns: 0 };
  const { settings } = await config(true);
  const autos = Object.fromEntries((await all('select * from automations')).map((a) => [a.code, a]));

  // reward expiry
  for (const r of await all(`select r.id, r.card_id from rewards r where r.status='available' and r.expires_at < now()`)) {
    await q(`update rewards set status='expired' where id=$1`, [r.id]);
    await q(`update loyalty_cards set reward_status='none', current_reward_id=null, stamps=0, cycle=cycle+1, updated_at=now() where id=$1 and current_reward_id=$2`, [r.card_id, r.id]);
    await q(`insert into transactions (card_id, type, source, reason) values ($1,'expire','system','Reward expired unredeemed')`, [r.card_id]);
    await walletUpdate(r.card_id).catch(() => {});
    out.expired++;
  }
  // D: inactivity — once per period of inactivity
  const D = autos.D;
  if (D?.enabled) {
    const rows = await all(`select c.id, c.first_name, c.email, c.phone, c.favourite_plate, c.deleted_at, k.id as card_id, k.stamps
      from customers c join loyalty_cards k on k.customer_id=c.id where c.deleted_at is null
      and coalesce(k.last_visit_at, c.created_at) < now() - make_interval(days => $1)
      and (k.last_inactive_msg_at is null or k.last_inactive_msg_at < coalesce(k.last_visit_at, c.created_at))`, [Number(D.params.days) || 14]);
    for (const c of rows) { await fire('D', c, c); await q('update loyalty_cards set last_inactive_msg_at=now() where id=$1', [c.card_id]); out.inactive++; }
  }
  // F: reward reminder — once per reward
  const F = autos.F;
  if (F?.enabled) {
    const rows = await all(`select c.id, c.first_name, c.email, c.phone, c.favourite_plate, c.deleted_at, k.stamps, r.id as reward_id
      from rewards r join loyalty_cards k on k.id=r.card_id join customers c on c.id=k.customer_id
      where r.status='available' and not r.reminded and c.deleted_at is null and r.unlocked_at < now() - make_interval(days => $1)`, [Number(F.params.days) || 7]);
    for (const c of rows) { await fire('F', c, c); await q('update rewards set reminded=true where id=$1', [c.reward_id]); out.reminders++; }
  }
  // G: personalised offers — weekly on the configured weekday (restaurant time zone)
  const G = autos.G;
  const dow = Number((await one(`select extract(dow from now() at time zone $1)::int d`, [settings.timezone])).d);
  if (G?.enabled && (forceOffers || dow === Number(G.params.weekday ?? 4))) {
    const { rules } = await config();
    const rows = await all(SEGMENT_SQL + ` and k.last_visit_at is not null and (k.last_offer_at is null or k.last_offer_at < now() - interval '6 days')`);
    const consents = await consentMap(rows.map((r) => r.id));
    for (const c of rows) {
      if (!consents[c.id]?.marketing) continue;
      const key = c.stamps === rules.visits_required - 1 && c.reward_status !== 'unlocked' ? 'close' : c.segment;
      const o = G.params.offers?.[key];
      if (!o || key === 'reward_ready') continue;
      const v = await templateVars(c, c);
      for (const ch of G.channels) await deliver(c, ch, { title: fill(o.t, v), body: fill(o.b, v), kind: 'marketing', automation: 'G' }, consents[c.id]);
      await q('update loyalty_cards set last_offer_at=now() where id=$1', [c.card_id]);
      out.offers++;
    }
  }
  out.campaigns = await runDueCampaigns();
  return out;
}
