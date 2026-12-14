// Message delivery on every channel, with consent, device permission and frequency-cap checks.
// Channels: inbox (card page), push (Web Push / PWA), email (Resend), sms (Twilio), wallet (pass updates).
import webpush from 'web-push';
import { all, config, fill, one, q } from './core.js';

let vapidReady = false;
export function vapid() {
  if (vapidReady) return true;
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return false;
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:owner@example.com', pub, priv);
  return (vapidReady = true);
}
export const emailReady = () => !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
export const smsReady = () => !!(process.env.TWILIO_SID && process.env.TWILIO_TOKEN && process.env.TWILIO_FROM);

let base = process.env.APP_URL || '';
export const setBase = (b) => { base = b; };

export async function consentMap(ids) {
  if (!ids.length) return {};
  const rows = await all('select customer_id, kind, granted from current_consent where customer_id = any($1)', [ids]);
  const m = {}; for (const r of rows) (m[r.customer_id] ||= {})[r.kind] = r.granted; return m;
}
export async function templateVars(cust, card) {
  const { settings, rules } = await config();
  return { restaurant: settings.restaurant_name, plates: rules.reward_plates, visits: rules.visits_required,
    first: cust.first_name, fav: cust.favourite_plate || 'salmon', left: Math.max(0, rules.visits_required - (card?.stamps || 0)) };
}

/**
 * Deliver (or suppress, with the reason) one message on one channel.
 * cust needs: id, first_name, email, phone, deleted_at. consent is optional (preloaded map entry).
 */
export async function deliver(cust, channel, msg, consent) {
  const { settings } = await config();
  consent ||= (await consentMap([cust.id]))[cust.id] || {};
  let why = null, subs = [];
  if (cust.deleted_at) why = 'account deleted';
  else if (msg.kind === 'marketing' && !consent.marketing) why = 'no marketing consent';
  else if (channel === 'push') {
    subs = await all('select * from push_subscriptions where customer_id=$1 and revoked_at is null', [cust.id]);
    if (!consent.push || !subs.length) why = 'push not enabled on this customer’s device';
    else if (!vapid()) why = 'push not configured (VAPID keys missing)';
  } else if (channel === 'email') { if (!consent.email) why = 'no email consent'; else if (!emailReady()) why = 'email provider not configured'; }
  else if (channel === 'sms') { if (!settings.sms_enabled) why = 'SMS channel switched off'; else if (!consent.sms) why = 'no SMS consent'; else if (!smsReady()) why = 'SMS provider not configured'; }
  if (!why && msg.kind === 'marketing' && channel !== 'inbox') {
    const recent = await one(`select 1 from notifications where customer_id=$1 and channel=$2 and kind='marketing' and status='delivered'
      and created_at > now() - make_interval(hours => $3) limit 1`, [cust.id, channel, settings.freq_cap_hours]);
    if (recent) why = 'frequency cap';
  }
  const n = await one(`insert into notifications (customer_id, channel, automation, campaign_id, kind, title, body, status, reason)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [cust.id, channel, msg.automation || null, msg.campaign_id || null, msg.kind, msg.title, msg.body, why ? 'suppressed' : (channel === 'inbox' ? 'delivered' : 'queued'), why]);
  if (why || channel === 'inbox') return { id: n.id, channel, status: why ? 'suppressed' : 'delivered', reason: why };

  const link = `${base}/api/track?n=${n.id}`;
  let ok = false, error = null;
  try {
    if (channel === 'push') {
      for (const s of subs) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            JSON.stringify({ title: msg.title, body: msg.body, url: link, id: n.id }), { TTL: 86400, timeout: 8000 });
          ok = true;
        } catch (e) {
          error = `push ${e.statusCode || ''} ${e.body || e.message}`.trim();
          if (e.statusCode === 404 || e.statusCode === 410) await q('update push_subscriptions set revoked_at=now() where id=$1', [s.id]);
        }
      }
    } else if (channel === 'email') {
      const r = await fetch(process.env.RESEND_API_URL || 'https://api.resend.com/emails', {
        method: 'POST', headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: process.env.EMAIL_FROM, to: cust.email, subject: msg.title, html: emailHtml(settings, msg, link) }),
        signal: AbortSignal.timeout(8000) });
      ok = r.ok; if (!ok) error = `email ${r.status} ${(await r.text()).slice(0, 200)}`;
    } else if (channel === 'sms') {
      const sid = process.env.TWILIO_SID;
      const r = await fetch(`${process.env.TWILIO_API_URL || 'https://api.twilio.com'}/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST', headers: { authorization: 'Basic ' + Buffer.from(`${sid}:${process.env.TWILIO_TOKEN}`).toString('base64') },
        body: new URLSearchParams({ From: process.env.TWILIO_FROM, To: cust.phone, Body: `${settings.restaurant_name}: ${msg.body} ${link} Reply STOP to opt out` }),
        signal: AbortSignal.timeout(8000) });
      ok = r.ok; if (!ok) error = `sms ${r.status} ${(await r.text()).slice(0, 200)}`;
    }
  } catch (e) { error = e.message; }
  await q('update notifications set status=$2, reason=$3 where id=$1', [n.id, ok ? 'delivered' : 'failed', ok ? null : error]);
  return { id: n.id, channel, status: ok ? 'delivered' : 'failed', reason: ok ? null : error };
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function emailHtml(settings, msg, link) {
  return `<div style="font-family:Georgia,serif;max-width:520px;margin:auto;background:#121110;color:#f4efe6;border-radius:16px;padding:28px">
  <div style="font-size:20px;font-weight:bold">${esc(settings.restaurant_name)}</div>
  <h1 style="font-size:26px;margin:18px 0 8px">${esc(msg.title)}</h1><p style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5">${esc(msg.body)}</p>
  <p><a href="${link}" style="display:inline-block;background:#b3261e;color:#fff;padding:12px 20px;border-radius:999px;text-decoration:none;font-family:Arial,sans-serif">Open my card</a></p>
  <p style="font-family:Arial,sans-serif;font-size:12px;color:#a8a095">You get this because you joined our loyalty card. Change what you receive in your card's Profile tab.</p></div>`;
}

/** Run automation scenario `code` for one customer on all its channels. */
export async function fire(code, cust, card, extra = {}) {
  const a = await one('select * from automations where code=$1', [code]);
  if (!a || !a.enabled) return [];
  const v = { ...(await templateVars(cust, card)), ...extra };
  const consent = (await consentMap([cust.id]))[cust.id] || {};
  const out = [];
  for (const ch of a.channels) out.push(await deliver(cust, ch, { title: fill(a.title_tpl, v), body: fill(a.body_tpl, v), kind: a.kind, automation: code }, consent));
  return out;
}
