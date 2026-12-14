// End-to-end API tests against a real Postgres database.
//   TEST_DATABASE_URL=postgres://… npm test
// WARNING: wipes the "public" schema of TEST_DATABASE_URL. Never point it at production.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import webpush from 'web-push';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.TEST_DATABASE_URL) { console.log('Set TEST_DATABASE_URL to run the tests.'); process.exit(0); }
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.SESSION_SECRET = 'test-session-secret-0123456789';
process.env.QR_SECRET = 'test-qr-secret-0123456789abcdef';
process.env.CRON_SECRET = 'test-cron-secret-0123456789';
const vk = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = vk.publicKey; process.env.VAPID_PRIVATE_KEY = vk.privateKey; process.env.VAPID_SUBJECT = 'mailto:t@example.com';
process.env.DISABLE_RATE_LIMIT = '1';
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // local self-signed push endpoint
delete process.env.APP_URL;

const { q, one, db, tx } = await import('../lib/core.js');
const { issueToken } = await import('../lib/token.js');
const { default: handler } = await import('../api/router.js');

let base, server, mock, mockUrl, pushSrv, pushUrl, tmp;
const inbox = { email: [], sms: [], push: [] };
const jar = {};

async function call(p, { method, body, cookie, key, raw, headers = {} } = {}) {
  const h = { ...headers }; if (body !== undefined) h['content-type'] = 'application/json';
  if (cookie && jar[cookie]) h.cookie = jar[cookie]; if (key) h['x-card-key'] = key;
  const r = await fetch(base + p, { method: method || (body !== undefined ? 'POST' : 'GET'), headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const sc = r.headers.get('set-cookie'); if (sc && cookie) jar[cookie] = sc.split(';')[0];
  if (raw) return r;
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}
const login = async (who, email, password) => call('/api/staff/login', { body: { email, password }, cookie: who });
const tokenOf = async (key) => (await call('/api/card/token', { key })).data.token;
const scanAndStamp = async (who, key, receipt, amount = 30) => {
  const s = await call('/api/staff/scan', { body: { token: await tokenOf(key) }, cookie: who });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  return call('/api/staff/stamp', { body: { scan: s.data.scan, receipt, amount, order: 'dine-in' }, cookie: who });
};
const register = (n, extra = {}) => call('/api/register', { body: { first: 'Test' + n, last: 'User', phone: '+3361234' + String(n).padStart(4, '0'), email: `t${n}@example.com`, consent: { terms: true, email: true, sms: true, marketing: true }, ...extra } });

before(async () => {
  await q('drop schema if exists public cascade; create schema public;');
  await q(fs.readFileSync(path.join(root, 'db/schema.sql'), 'utf8'));
  const bcrypt = (await import('bcryptjs')).default;
  for (const [n, e, r] of [['Owner', 'owner@t.example', 'admin'], ['Ken', 'manager@t.example', 'manager'], ['Yuki', 'staff@t.example', 'staff'], ['Lock', 'lock@t.example', 'staff']])
    await q('insert into staff (name,email,password_hash,role) values ($1,$2,$3,$4)', [n, e, await bcrypt.hash('password-123', 10), r]);
  // mock email/SMS provider
  mock = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    if (req.url.includes('/emails')) inbox.email.push(JSON.parse(b)); else inbox.sms.push(Object.fromEntries(new URLSearchParams(b)));
    res.setHeader('content-type', 'application/json'); res.end('{"id":"x","sid":"y"}'); }); });
  await new Promise((r) => mock.listen(0, r)); mockUrl = `http://127.0.0.1:${mock.address().port}`;
  process.env.RESEND_API_KEY = 'test'; process.env.EMAIL_FROM = 'Takumi <hi@takumi.example>'; process.env.RESEND_API_URL = mockUrl + '/emails';
  process.env.TWILIO_SID = 'AC1'; process.env.TWILIO_TOKEN = 't'; process.env.TWILIO_FROM = '+100'; process.env.TWILIO_API_URL = mockUrl;
  // mock push service (https, self-signed)
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  pushSrv = https.createServer({ key: fs.readFileSync(path.join(tmp, 'k.pem')), cert: fs.readFileSync(path.join(tmp, 'c.pem')) }, (req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { inbox.push.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = req.url.includes('gone') ? 410 : 201; res.end(); }); });
  await new Promise((r) => pushSrv.listen(0, r)); pushUrl = `https://127.0.0.1:${pushSrv.address().port}`;
  server = http.createServer(handler); await new Promise((r) => server.listen(0, r)); base = `http://127.0.0.1:${server.address().port}`;
  await login('admin', 'owner@t.example', 'password-123'); await login('mgr', 'manager@t.example', 'password-123'); await login('staff', 'staff@t.example', 'password-123');
  // fast test rules: no cooldown, several stamps a day
  await q('update loyalty_rules set cooldown_hours=0, max_stamps_per_day=10');
  await q('update settings set sms_enabled=true');
});
after(async () => { server?.close(); mock?.close(); pushSrv?.close(); await db().end(); });

/* ---------------------------------------------------------------- */
test('health and public config (renamed restaurant)', async () => {
  assert.equal((await call('/api/health')).status, 200);
  const c = await call('/api/config');
  assert.equal(c.data.restaurant, 'Takumi Sushi'); assert.equal(c.data.visits, 5); assert.equal(c.data.plates, 6);
  assert.ok(c.data.vapidPublicKey); assert.equal(c.data.walletApple, false);
});

test('registration validates, creates a card, sends welcome (A), blocks duplicates', async () => {
  assert.equal((await call('/api/register', { body: { first: '', phone: '1', email: 'x' } })).status, 400);
  assert.equal((await register(1, { consent: { terms: false } })).status, 400);
  const r = await register(1);
  assert.equal(r.status, 200); assert.match(r.data.card_number, /^TK-[A-Z0-9]{6}$/); assert.ok(r.data.secret.length >= 30);
  assert.equal((await register(1)).status, 409);
  const v = await call('/api/card/view', { key: r.data.secret });
  assert.equal(v.data.customer.first, 'Test1'); assert.equal(v.data.card.stamps, 0);
  assert.ok(v.data.inbox.some((n) => n.title === 'Welcome to Takumi Sushi'));
  assert.ok(inbox.email.some((e) => e.to === 't1@example.com' && e.subject === 'Welcome to Takumi Sushi'), 'welcome email sent');
  assert.equal((await call('/api/card/view', { key: 'x'.repeat(32) })).status, 404);
  assert.equal((await call('/api/card/view')).status, 401);
});

test('POST without JSON content type is refused', async () => {
  const r = await fetch(base + '/api/register', { method: 'POST', body: 'first=a' });
  assert.equal(r.status, 415);
});

test('staff auth: wrong password, lockout after 5 tries, roles enforced', async () => {
  assert.equal((await login('x', 'staff@t.example', 'nope')).status, 401);
  for (let i = 0; i < 5; i++) await login('x', 'lock@t.example', 'wrong-pass');
  assert.equal((await login('x', 'lock@t.example', 'password-123')).status, 423);
  assert.equal((await call('/api/staff/me')).status, 401);
  assert.equal((await call('/api/staff/me', { cookie: 'staff' })).data.role, 'staff');
  assert.equal((await call('/api/admin/overview', { cookie: 'staff' })).status, 403);
  assert.equal((await call('/api/admin/rules/save', { body: {}, cookie: 'mgr' })).status, 403);
  const forged = await fetch(base + '/api/staff/me', { headers: { cookie: 'tk_session=eyJzaWQiOiJ4IiwiZXhwIjo5OTk5OTk5OTk5OTk5fQ.forged' } });
  assert.equal(forged.status, 401);
});

test('customers cannot stamp themselves: card key gives no staff access, opening the card writes nothing', async () => {
  const { data } = await register(2);
  for (let i = 0; i < 5; i++) { await call('/api/card/view', { key: data.secret }); await call('/api/card/token', { key: data.secret }); }
  assert.equal((await call('/api/staff/scan', { body: { token: await tokenOf(data.secret) }, key: data.secret })).status, 401);
  assert.equal((await call('/api/staff/stamp', { body: { scan: crypto.randomUUID(), receipt: 'R1', amount: 30 }, key: data.secret })).status, 401);
  assert.equal((await call('/api/card/view', { key: data.secret })).data.card.stamps, 0);
});

test('QR codes: valid, expired screenshot, tampered, foreign', async () => {
  const { data } = await register(3);
  const card = await one('select * from loyalty_cards where card_number=$1', [data.card_number]);
  assert.equal((await call('/api/staff/scan', { body: { token: issueToken(card).token }, cookie: 'staff' })).status, 200);
  const old = issueToken(card, Date.now() - 3 * 60e3).token;
  const r1 = await call('/api/staff/scan', { body: { token: old }, cookie: 'staff' });
  assert.equal(r1.status, 422); assert.match(r1.data.error, /Expired code/);
  const good = issueToken(card).token; const bad = good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA');
  assert.match((await call('/api/staff/scan', { body: { token: bad }, cookie: 'staff' })).data.error, /signature/);
  assert.match((await call('/api/staff/scan', { body: { token: 'https://evil.example' }, cookie: 'staff' })).data.error, /not a Takumi/);
  const rejected = await one(`select count(*)::int n from transactions where type='rejected' and card_id=$1`, [card.id]);
  assert.ok(rejected.n >= 2, 'rejections are logged with the card');
});

test('stamp rules: receipt required, minimum spend, duplicate receipt, scan reuse, cooldown, daily limit', async () => {
  const { data } = await register(4);
  const s = await call('/api/staff/scan', { body: { token: await tokenOf(data.secret) }, cookie: 'staff' });
  assert.match((await call('/api/staff/stamp', { body: { scan: s.data.scan, receipt: '', amount: 30 }, cookie: 'staff' })).data.error, /Receipt number is required/);
  assert.match((await call('/api/staff/stamp', { body: { scan: s.data.scan, receipt: 'A100', amount: 5 }, cookie: 'staff' })).data.error, /minimum/);
  const ok = await call('/api/staff/stamp', { body: { scan: s.data.scan, receipt: 'a100', amount: '32,50' }, cookie: 'staff' });
  assert.equal(ok.status, 200); assert.equal(ok.data.stamps, 1);
  assert.match((await call('/api/staff/stamp', { body: { scan: s.data.scan, receipt: 'A101', amount: 30 }, cookie: 'staff' })).data.error, /already used/);
  assert.match((await scanAndStamp('staff', data.secret, 'A100')).data.error, /duplicate/);
  await q('update loyalty_rules set cooldown_hours=4');
  assert.match((await scanAndStamp('staff', data.secret, 'A102')).data.error, /one stamp per visit/);
  await q('update loyalty_rules set cooldown_hours=0, max_stamps_per_day=1');
  assert.match((await scanAndStamp('staff', data.secret, 'A103')).data.error, /Daily stamp limit/);
  await q('update loyalty_rules set max_stamps_per_day=10, dine_in_only=true');
  const s2 = await call('/api/staff/scan', { body: { token: await tokenOf(data.secret) }, cookie: 'staff' });
  assert.match((await call('/api/staff/stamp', { body: { scan: s2.data.scan, receipt: 'A104', amount: 30, order: 'takeaway' }, cookie: 'staff' })).data.error, /dine-in/);
  await q('update loyalty_rules set dine_in_only=false');
  const tx = await one(`select * from transactions where receipt_no='A100' and type='stamp'`);
  assert.equal(tx.amount_cents, 3250); assert.ok(tx.staff_id); assert.ok(tx.created_at);
  await assert.rejects(q(`update transactions set amount_cents=1 where id=$1`, [tx.id]), /append-only/);
});

test('same receipt sent 6 times in parallel: exactly one stamp', async () => {
  const cards = []; for (let i = 0; i < 6; i++) cards.push((await register(40 + i)).data.secret);
  const scans = await Promise.all(cards.map(async (k) => (await call('/api/staff/scan', { body: { token: await tokenOf(k) }, cookie: 'staff' })).data.scan));
  const res = await Promise.all(scans.map((scan) => call('/api/staff/stamp', { body: { scan, receipt: 'RACE-1', amount: 30 }, cookie: 'staff' })));
  assert.equal(res.filter((r) => r.status === 200).length, 1);
  assert.equal((await one(`select count(*)::int n from transactions where receipt_no='RACE-1' and type='stamp'`)).n, 1);
});

test('full cycle: 5 visits unlock 6 plates (B, C, E fired), push+email+SMS delivered, redeem resets the card', async () => {
  const { data } = await register(5);
  const card = await one('select * from loyalty_cards where card_number=$1', [data.card_number]);
  // customer turns on push (subscription pointing at the mock push service)
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const sub = { endpoint: pushUrl + '/push/abc', keys: { p256dh: ecdh.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
  assert.equal((await call('/api/card/push', { body: { subscription: sub }, key: data.secret })).status, 200);
  assert.equal((await call('/api/card/view', { key: data.secret })).data.consent.push, true);
  for (let i = 1; i <= 5; i++) {
    const r = await scanAndStamp('staff', data.secret, `CYC-${i}`);
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.stamps, i);
    if (i === 5) assert.equal(r.data.unlocked, true);
  }
  const v = await call('/api/card/view', { key: data.secret });
  assert.equal(v.data.reward.plates, 6); assert.equal(v.data.reward.seen, false);
  const titles = v.data.inbox.map((n) => n.title);
  for (const t of ['First visit validated', "You're halfway there!", '6 free plates unlocked']) assert.ok(titles.includes(t), 'inbox has ' + t);
  const pushes = await one(`select count(*)::int n from notifications where customer_id=(select customer_id from loyalty_cards where id=$1) and channel='push' and status='delivered'`, [card.id]);
  assert.ok(pushes.n >= 3, 'B, C, E pushed'); assert.ok(inbox.push.length >= 3);
  const p = inbox.push.at(-1); assert.equal(p.headers['content-encoding'], 'aes128gcm'); assert.match(p.headers.authorization, /^vapid t=/);
  const ece = (await import('http_ece')).default;
  const plain = JSON.parse(ece.decrypt(p.body, { version: 'aes128gcm', privateKey: ecdh, authSecret: sub.keys.auth }).toString());
  assert.equal(plain.title, '6 free plates unlocked', 'push payload decrypts on the device'); assert.match(plain.url, /\/api\/track\?n=/);
  assert.ok(inbox.sms.some((m) => m.To === '+33612340005' && /FREE sushi plates/.test(m.Body)), 'reward SMS');
  // halfway message says 2 more visits
  assert.ok(v.data.inbox.find((n) => n.title === "You're halfway there!").body.includes('Just 2 more visits'));
  // full card: stamping is blocked until redeemed
  assert.match((await scanAndStamp('staff', data.secret, 'CYC-6')).data.error, /redeem the free plates first/);
  await call('/api/card/seen', { body: {}, key: data.secret });
  assert.equal((await call('/api/card/view', { key: data.secret })).data.reward.seen, true);
  const s = await call('/api/staff/scan', { body: { token: await tokenOf(data.secret) }, cookie: 'staff' });
  assert.equal(s.data.card.reward_status, 'unlocked');
  assert.match((await call('/api/staff/redeem', { body: { scan: s.data.scan, plates: ['Lobster'] }, cookie: 'staff' })).data.error, /not eligible/);
  assert.match((await call('/api/staff/redeem', { body: { scan: s.data.scan, plates: Array(7).fill('Tuna nigiri') }, cookie: 'staff' })).data.error, /between 1 and 6/);
  const ok = await call('/api/staff/redeem', { body: { scan: s.data.scan, plates: ['Salmon nigiri', 'Salmon nigiri', 'Tuna nigiri', 'Tuna nigiri', 'Inari', 'Ebi nigiri'] }, cookie: 'staff' });
  assert.equal(ok.status, 200); assert.equal(ok.data.card.stamps, 0); assert.equal(ok.data.card.reward_status, 'none');
  assert.match((await call('/api/staff/redeem', { body: { scan: s.data.scan, plates: ['Inari'] }, cookie: 'staff' })).data.error, /already used|No reward/);
  const after = await call('/api/card/view', { key: data.secret });
  assert.equal(after.data.reward, null); assert.equal(after.data.card.rewardsRedeemed, 1);
  // a new cycle starts
  assert.equal((await scanAndStamp('staff', data.secret, 'CYC-7')).data.stamps, 1);
  // expired push subscription is revoked automatically
  await q(`update push_subscriptions set endpoint=$2 where endpoint=$1`, [sub.endpoint, pushUrl + '/gone/1']);
  await call('/api/admin/customer/message', { body: { id: card.customer_id, body: 'hello', kind: 'service' }, cookie: 'admin' });
  assert.ok((await one(`select revoked_at from push_subscriptions where endpoint=$1`, [pushUrl + '/gone/1'])).revoked_at);
});

test('redemption blocked on configured weekdays and after expiry', async () => {
  const { data } = await register(6);
  for (let i = 1; i <= 5; i++) await scanAndStamp('staff', data.secret, `EXP-${i}`);
  await q('update loyalty_rules set blocked_redeem_dow=array[0,1,2,3,4,5,6]');
  let s = await call('/api/staff/scan', { body: { token: await tokenOf(data.secret) }, cookie: 'staff' });
  assert.match((await call('/api/staff/redeem', { body: { scan: s.data.scan, plates: ['Inari'] }, cookie: 'staff' })).data.error, /cannot be redeemed today/);
  await q(`update loyalty_rules set blocked_redeem_dow='{}'`);
  const card = await one('select * from loyalty_cards where card_number=$1', [data.card_number]);
  await q(`update rewards set expires_at=now() - interval '1 day' where id=$1`, [card.current_reward_id]);
  s = await call('/api/staff/scan', { body: { token: await tokenOf(data.secret) }, cookie: 'staff' });
  assert.match((await call('/api/staff/redeem', { body: { scan: s.data.scan, plates: ['Inari'] }, cookie: 'staff' })).data.error, /expired/);
  const r = await call('/api/admin/automations/run', { body: {}, cookie: 'admin' });
  assert.ok(r.data.expired >= 1);
  const c2 = await one('select * from loyalty_cards where id=$1', [card.id]);
  assert.equal(c2.reward_status, 'none'); assert.equal(c2.stamps, 0); assert.equal(c2.cycle, 2);
});

test('consent: marketing needs opt-in; profile changes are recorded; push off', async () => {
  const { data } = await register(7, { consent: { terms: true, email: true, sms: false, marketing: false } });
  const cust = await one('select customer_id id from loyalty_cards where card_number=$1', [data.card_number]);
  const m = await call('/api/admin/customer/message', { body: { id: cust.id, body: '15% off' }, cookie: 'mgr' });
  assert.ok(m.data.results.every((x) => x.status === 'suppressed' && x.reason === 'no marketing consent'));
  assert.equal((await call('/api/card/profile', { body: { first: 'Seven', consent: { marketing: true, sms: true } }, key: data.secret })).status, 200);
  const v = await call('/api/card/view', { key: data.secret });
  assert.equal(v.data.customer.first, 'Seven'); assert.equal(v.data.consent.marketing, true); assert.equal(v.data.consent.sms, true);
  const m2 = await call('/api/admin/customer/message', { body: { id: cust.id, body: '15% off' }, cookie: 'mgr' });
  assert.equal(m2.data.results.find((x) => x.channel === 'email').status, 'delivered');
  assert.equal(m2.data.results.find((x) => x.channel === 'push').reason, 'push not enabled on this customer’s device');
  const m3 = await call('/api/admin/customer/message', { body: { id: cust.id, body: 'again' }, cookie: 'mgr' });
  assert.equal(m3.data.results.find((x) => x.channel === 'email').reason, 'frequency cap');
  assert.ok((await one(`select count(*)::int n from consent_records where customer_id=$1 and source='customer settings'`, [cust.id])).n >= 2);
  assert.equal((await call('/api/card/profile', { body: { email: 'bad' }, key: data.secret })).status, 400);
});

test('daily job: inactivity (D) once per lapse, reminder (F) once, weekly offers (G), scheduled campaigns', async () => {
  const { data } = await register(8);
  const card = await one('select * from loyalty_cards where card_number=$1', [data.card_number]);
  await scanAndStamp('staff', data.secret, 'D-1');
  await tx(async (c) => { await c.query(`set local takumi.allow_delete = 'on'`); // back-date the stamp (test only)
    await c.query(`update transactions set created_at = now() - interval '20 days' where receipt_no='D-1'`); });
  await q(`update loyalty_cards set last_visit_at = now() - interval '20 days' where id=$1`, [card.id]);
  const before = await one(`select count(*)::int n from notifications where automation='D' and customer_id=$1`, [card.customer_id]);
  const r1 = await call('/api/cron/daily', { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
  assert.equal(r1.status, 200); assert.ok(r1.data.inactive >= 1);
  const mid = await one(`select count(*)::int n from notifications where automation='D' and customer_id=$1`, [card.customer_id]);
  assert.ok(mid.n > before.n);
  await call('/api/cron/daily', { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
  assert.equal((await one(`select count(*)::int n from notifications where automation='D' and customer_id=$1`, [card.customer_id])).n, mid.n, 'not repeated');
  assert.equal((await call('/api/cron/daily')).status, 401);
  // F
  const { data: d9 } = await register(9);
  for (let i = 1; i <= 5; i++) await scanAndStamp('staff', d9.secret, `F-${i}`);
  const c9 = await one('select * from loyalty_cards where card_number=$1', [d9.card_number]);
  await q(`update rewards set unlocked_at = now() - interval '8 days' where id=$1`, [c9.current_reward_id]);
  const r2 = await call('/api/admin/automations/run', { body: {}, cookie: 'mgr' }); assert.ok(r2.data.reminders >= 1);
  const r3 = await call('/api/admin/automations/run', { body: {}, cookie: 'mgr' }); assert.equal(r3.data.reminders, 0);
  assert.ok((await call('/api/card/view', { key: d9.secret })).data.inbox.some((n) => n.title === 'Your free plates are waiting'));
  // G
  const r4 = await call('/api/admin/automations/run', { body: { forceOffers: true }, cookie: 'mgr' }); assert.ok(r4.data.offers >= 1);
  // scheduled campaign becomes due
  await call('/api/admin/campaigns/create', { body: { name: 'Due', segment: 'all', channels: ['inbox'], title: 'Hi {first}', body: 'Sake night', scheduledAt: new Date(Date.now() + 3600e3).toISOString() }, cookie: 'mgr' });
  await q(`update campaigns set scheduled_at = now() - interval '1 minute' where name='Due'`);
  const r5 = await call('/api/admin/automations/run', { body: {}, cookie: 'mgr' }); assert.equal(r5.data.campaigns, 1);
  assert.ok((await call('/api/card/view', { key: d9.secret })).data.inbox.some((n) => n.title === 'Hi Test9'));
});

test('campaigns: send now to a segment, schedule, send scheduled, cancel; click tracking', async () => {
  const r = await call('/api/admin/campaigns/create', { body: { name: 'Omakase', segment: 'all', channels: ['inbox', 'email'], title: 'Omakase, {first}', body: 'Thursday 8pm' }, cookie: 'mgr' });
  assert.equal(r.status, 200); assert.ok(r.data.result.recipients >= 5); assert.ok(r.data.result.delivered >= 1);
  const s = await call('/api/admin/campaigns/create', { body: { name: 'Later', segment: 'close', channels: ['push'], title: 't', body: 'b', scheduledAt: new Date(Date.now() + 864e5).toISOString() }, cookie: 'mgr' });
  assert.equal(s.data.campaign.status, 'scheduled');
  assert.equal((await call('/api/admin/campaigns/send', { body: { id: s.data.campaign.id }, cookie: 'mgr' })).status, 200);
  assert.equal((await call('/api/admin/campaigns/send', { body: { id: s.data.campaign.id }, cookie: 'mgr' })).status, 409);
  const c = await call('/api/admin/campaigns/create', { body: { name: 'Cancel me', segment: 'all', channels: ['inbox'], title: 't', body: 'b', scheduledAt: new Date(Date.now() + 864e5).toISOString() }, cookie: 'mgr' });
  await call('/api/admin/campaigns/cancel', { body: { id: c.data.campaign.id }, cookie: 'mgr' });
  const list = await call('/api/admin/campaigns', { cookie: 'mgr' });
  assert.equal(list.data.campaigns.find((x) => x.id === c.data.campaign.id).status, 'cancelled');
  const n = await one(`select id from notifications where channel='email' and status='delivered' limit 1`);
  const t = await call('/api/track?n=' + n.id, { raw: true }); assert.equal(t.status, 302); assert.equal(t.headers.get('location'), '/card#inbox');
  assert.ok((await one('select clicked_at from notifications where id=$1', [n.id])).clicked_at);
  assert.ok(inbox.email.some((e) => e.subject.startsWith('Omakase, Test')));
});

test('admin: overview KPIs, customers search/segments, detail, adjust, new link, delete, exports, logs', async () => {
  const o = await call('/api/admin/overview', { cookie: 'mgr' });
  assert.equal(o.status, 200); assert.ok(o.data.kpi.total >= 10); assert.equal(o.data.weeks.length, 12); assert.ok(o.data.kpi.redeemed >= 1);
  const list = await call('/api/admin/customers?q=Test1&seg=all', { cookie: 'mgr' }); assert.ok(list.data.length >= 1);
  assert.ok((await call('/api/admin/customers?seg=reward_ready', { cookie: 'mgr' })).data.every((c) => c.reward_status === 'unlocked'));
  const { data } = await register(10);
  const cust = await one('select customer_id id from loyalty_cards where card_number=$1', [data.card_number]);
  assert.equal((await call('/api/admin/customer/adjust', { body: { id: cust.id, delta: 5, reason: 'Paper card transfer' }, cookie: 'mgr' })).status, 200);
  assert.equal((await call('/api/card/view', { key: data.secret })).data.reward.plates, 6);
  assert.equal((await call('/api/admin/customer/adjust', { body: { id: cust.id, delta: 1, reason: '' }, cookie: 'mgr' })).status, 400);
  const d = await call('/api/admin/customer?id=' + cust.id, { cookie: 'mgr' });
  assert.ok(d.data.transactions.some((t) => t.type === 'adjust')); assert.ok(d.data.consent.length >= 4);
  const link = await call('/api/admin/customer/link', { body: { id: cust.id }, cookie: 'mgr' });
  assert.equal((await call('/api/card/view', { key: data.secret })).status, 404, 'old link stops working');
  const newKey = link.data.path.split('/').pop();
  assert.equal((await call('/api/card/view', { key: newKey })).status, 200);
  assert.equal((await call('/api/admin/customer/delete', { body: { id: cust.id }, cookie: 'mgr' })).status, 403);
  assert.equal((await call('/api/admin/customer/delete', { body: { id: cust.id }, cookie: 'admin' })).status, 200);
  assert.equal((await call('/api/card/view', { key: newKey })).status, 404);
  for (const type of ['kpi', 'customers', 'tx', 'notifications', 'consent', 'audit']) {
    const r = await call('/api/admin/export?type=' + type, { cookie: 'mgr', raw: true });
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/csv/);
    const text = await r.text(); assert.ok(text.split('\n').length >= 2, type + ' has rows');
  }
  for (const type of ['tx', 'notifications', 'consent', 'audit']) assert.equal((await call('/api/admin/logs?type=' + type, { cookie: 'mgr' })).status, 200);
  assert.ok((await call('/api/admin/logs?type=tx&filter=rejected', { cookie: 'mgr' })).data.every((r) => r.type === 'rejected'));
});

test('rules & settings: validation, rename, lowering the target unlocks cards, audit', async () => {
  const { data } = await register(11);
  for (let i = 1; i <= 3; i++) await scanAndStamp('staff', data.secret, `RL-${i}`);
  const cur = (await call('/api/admin/rules', { cookie: 'admin' })).data;
  const body = { rules: { ...cur.rules, visits_required: 3, min_spend: 15, eligible_plates: cur.rules.eligible_plates }, settings: { ...cur.settings, restaurant_name: 'Takumi Sushi Lyon' } };
  assert.equal((await call('/api/admin/rules/save', { body: { ...body, rules: { ...body.rules, eligible_plates: [] } }, cookie: 'admin' })).status, 400);
  assert.equal((await call('/api/admin/rules/save', { body: { ...body, settings: { ...body.settings, timezone: 'Mars/Base' } }, cookie: 'admin' })).status, 400);
  const r = await call('/api/admin/rules/save', { body, cookie: 'admin' });
  assert.equal(r.status, 200); assert.ok(r.data.unlockedNow >= 1);
  assert.equal((await call('/api/card/view', { key: data.secret })).data.reward.plates, 6);
  assert.equal((await call('/api/config')).data.restaurant, 'Takumi Sushi Lyon');
  assert.equal((await one(`select params->>'n' n from automations where code='C'`)).n, '2');
  await call('/api/admin/rules/save', { body: { ...body, rules: { ...body.rules, visits_required: 5 }, settings: { ...body.settings, restaurant_name: 'Takumi Sushi' } }, cookie: 'admin' });
  await q(`update automations set params = jsonb_set(params,'{n}','3') where code='C'`);
  assert.ok((await call('/api/admin/logs?type=audit', { cookie: 'admin' })).data.some((a) => a.action === 'save_rules'));
});

test('automations: edit and disable', async () => {
  const list = (await call('/api/admin/automations', { cookie: 'admin' })).data; assert.equal(list.length, 7);
  const B = list.find((a) => a.code === 'B');
  assert.equal((await call('/api/admin/automations/save', { body: { code: 'B', enabled: false, channels: B.channels, title: B.title_tpl, body: B.body_tpl }, cookie: 'admin' })).status, 200);
  const { data } = await register(12); await scanAndStamp('staff', data.secret, 'AU-1');
  assert.ok(!(await call('/api/card/view', { key: data.secret })).data.inbox.some((n) => n.title === 'First visit validated'));
  await call('/api/admin/automations/save', { body: { code: 'B', enabled: true, channels: B.channels, title: B.title_tpl, body: B.body_tpl }, cookie: 'admin' });
  assert.equal((await call('/api/admin/automations/save', { body: { code: 'B', enabled: true, channels: [] }, cookie: 'mgr' })).status, 403);
});

test('staff management: create, role change, deactivate, password reset, self-protection', async () => {
  const c = await call('/api/admin/staff/create', { body: { name: 'New', email: 'new@t.example', role: 'staff', password: 'password-456' }, cookie: 'admin' });
  assert.equal(c.status, 200);
  assert.equal((await call('/api/admin/staff/create', { body: { name: 'New', email: 'new@t.example', role: 'staff', password: 'password-456' }, cookie: 'admin' })).status, 409);
  assert.equal((await call('/api/admin/staff/create', { body: { name: 'Short', email: 's@t.example', role: 'staff', password: '123' }, cookie: 'admin' })).status, 400);
  assert.equal((await login('new', 'new@t.example', 'password-456')).status, 200);
  await call('/api/admin/staff/update', { body: { id: c.data.id, active: false }, cookie: 'admin' });
  assert.equal((await call('/api/staff/me', { cookie: 'new' })).status, 401, 'deactivated staff lose access immediately');
  const me = (await call('/api/staff/me', { cookie: 'admin' })).data;
  assert.equal((await call('/api/admin/staff/update', { body: { id: me.id, role: 'staff' }, cookie: 'admin' })).status, 400);
  await call('/api/admin/staff/update', { body: { id: c.data.id, active: true, password: 'password-789' }, cookie: 'admin' });
  assert.equal((await login('new', 'new@t.example', 'password-789')).status, 200);
});

test('manual lookup: managers only', async () => {
  const { data } = await register(13);
  assert.equal((await call('/api/staff/scan', { body: { manual: data.card_number }, cookie: 'staff' })).status, 403);
  const r = await call('/api/staff/scan', { body: { manual: data.card_number }, cookie: 'mgr' });
  assert.equal(r.status, 200); assert.equal(r.data.source, 'manual');
  assert.equal((await call('/api/staff/scan', { body: { manual: '2340013' }, cookie: 'mgr' })).data.card.card_number, data.card_number, 'phone digits');
});

test('customer deletes their own card (GDPR erasure)', async () => {
  const { data } = await register(14);
  assert.equal((await call('/api/card/delete', { body: {}, key: data.secret })).status, 200);
  assert.equal((await call('/api/card/view', { key: data.secret })).status, 404);
  const c = await one(`select c.* from customers c join loyalty_cards k on k.customer_id=c.id where k.card_number=$1`, [data.card_number]);
  assert.equal(c.first_name, 'Deleted'); assert.ok(!c.email.includes('t14')); assert.ok(c.deleted_at);
  assert.equal((await register(14)).status, 200, 'same person can sign up again');
});

test('PWA manifest points the Home Screen icon at the personal card', async () => {
  const r = await call('/api/manifest?k=abcDEF_123-xyzxyzxyzxyz');
  assert.equal(r.data.start_url, '/c/abcDEF_123-xyzxyzxyzxyz'); assert.equal(r.data.display, 'standalone'); assert.equal(r.data.name, 'Takumi Sushi card');
});

test('Apple Wallet: signed .pkpass, PassKit web service, Wallet barcode accepted by the till', async () => {
  // throwaway signing chain (stands in for Apple's WWDR + your Pass Type ID certificate)
  const o = (...a) => execFileSync('openssl', a, { cwd: tmp, stdio: 'ignore' });
  o('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Test WWDR');
  o('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'signer.key', '-out', 'signer.csr', '-subj', '/CN=Pass Type ID: pass.test.takumi/UID=pass.test.takumi');
  o('x509', '-req', '-in', 'signer.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'signer.pem', '-days', '1');
  Object.assign(process.env, { APPLE_PASS_TYPE_ID: 'pass.test.takumi', APPLE_TEAM_ID: 'TEAM123456',
    APPLE_WWDR_CERT: fs.readFileSync(path.join(tmp, 'ca.pem'), 'utf8'), APPLE_SIGNER_CERT: fs.readFileSync(path.join(tmp, 'signer.pem'), 'utf8'),
    APPLE_SIGNER_KEY: Buffer.from(fs.readFileSync(path.join(tmp, 'signer.key'))).toString('base64') });
  assert.equal((await call('/api/config')).data.walletApple, true);
  const { data } = await register(15);
  const r = await call('/api/wallet/apple?k=' + data.secret, { raw: true });
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/vnd.apple.pkpass');
  const zip = Buffer.from(await r.arrayBuffer()); fs.writeFileSync(path.join(tmp, 'p.pkpass'), zip);
  const files = execFileSync('unzip', ['-Z1', path.join(tmp, 'p.pkpass')]).toString().split('\n').filter(Boolean);
  for (const f of ['pass.json', 'manifest.json', 'signature', 'icon.png', 'logo.png', 'strip.png']) assert.ok(files.includes(f), 'pkpass has ' + f);
  const pass = JSON.parse(execFileSync('unzip', ['-p', path.join(tmp, 'p.pkpass'), 'pass.json']).toString());
  assert.equal(pass.organizationName, 'Takumi Sushi'); assert.equal(pass.storeCard.secondaryFields[0].value, 'Test15');
  assert.match(pass.barcodes[0].message, /^TKW\.TK-/); assert.equal(pass.webServiceURL, base + '/api/passkit');
  // till accepts the Wallet barcode (static, signed) and records the source
  const s = await call('/api/staff/scan', { body: { token: pass.barcodes[0].message }, cookie: 'staff' });
  assert.equal(s.status, 200); assert.equal(s.data.source, 'wallet');
  assert.match((await call('/api/staff/scan', { body: { token: pass.barcodes[0].message.slice(0, -1) + (pass.barcodes[0].message.endsWith('A') ? 'B' : 'A') }, cookie: 'staff' })).data.error, /Invalid Wallet code|signature|not a Takumi/);
  // PassKit web service
  const auth = { authorization: 'ApplePass ' + pass.authenticationToken, 'content-type': 'application/json' };
  const reg = `/api/passkit/v1/devices/dev1/registrations/pass.test.takumi/${pass.serialNumber}`;
  assert.equal((await call(reg, { method: 'POST', body: { pushToken: 'tok1' }, headers: { authorization: 'ApplePass wrong' } })).status, 401);
  assert.equal((await call(reg, { method: 'POST', body: { pushToken: 'tok1' }, headers: auth })).status, 201);
  assert.equal((await call(reg, { method: 'POST', body: { pushToken: 'tok1' }, headers: auth })).status, 200);
  const upd = await call('/api/passkit/v1/devices/dev1/registrations/pass.test.takumi?passesUpdatedSince=0');
  assert.deepEqual(upd.data.serialNumbers, [pass.serialNumber]);
  const later = await call(`/api/passkit/v1/devices/dev1/registrations/pass.test.takumi?passesUpdatedSince=${upd.data.lastUpdated}`);
  assert.equal(later.status, 204);
  const latest = await call(`/api/passkit/v1/passes/pass.test.takumi/${pass.serialNumber}`, { headers: auth, raw: true });
  assert.equal(latest.status, 200); assert.equal(latest.headers.get('content-type'), 'application/vnd.apple.pkpass');
  assert.equal((await call(`/api/passkit/v1/passes/pass.test.takumi/${pass.serialNumber}`, { raw: true })).status, 401);
  assert.equal((await call(reg, { method: 'DELETE', headers: auth })).status, 200);
  for (const k of ['APPLE_PASS_TYPE_ID', 'APPLE_TEAM_ID', 'APPLE_WWDR_CERT', 'APPLE_SIGNER_CERT', 'APPLE_SIGNER_KEY']) delete process.env[k];
});

test('Google Wallet: signed save link with the loyalty object', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GOOGLE_ISSUER_ID = '3388000000012345678';
  process.env.GOOGLE_SERVICE_ACCOUNT = Buffer.from(JSON.stringify({ client_email: 'wallet@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) })).toString('base64');
  const { data } = await register(16);
  const r = await call('/api/wallet/google?k=' + data.secret, { raw: true });
  assert.equal(r.status, 302);
  const jwt = r.headers.get('location').replace('https://pay.google.com/gp/v/save/', '');
  const [h, b, sig] = jwt.split('.');
  assert.ok(crypto.createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, sig, 'base64url'), 'JWT signature valid');
  const p = JSON.parse(Buffer.from(b, 'base64url'));
  assert.equal(p.typ, 'savetowallet'); assert.equal(p.aud, 'google');
  const obj = p.payload.loyaltyObjects[0];
  assert.equal(obj.classId, '3388000000012345678.takumi_sushi_loyalty'); assert.equal(obj.accountName, 'Test16'); assert.match(obj.barcode.value, /^TKW\./);
  delete process.env.GOOGLE_ISSUER_ID; delete process.env.GOOGLE_SERVICE_ACCOUNT;
});
