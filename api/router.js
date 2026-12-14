// Single Vercel serverless function behind /api/* (see vercel.json rewrites).
import { HttpError, baseUrl, clientIp, config, rateLimit, readBody, redirect, send } from '../lib/core.js';
import { cronAllowed, requireCard, requireStaff, staffLogin, staffLogout } from '../lib/auth.js';
import * as L from '../lib/loyalty.js';
import * as A from '../lib/admin.js';
import { runDaily, runDueCampaigns } from '../lib/automations.js';
import { emailReady, setBase, smsReady, vapid } from '../lib/notify.js';
import { appleReady, buildApplePass, ensureGoogleClass, googleReady, googleSaveUrl, passkitService } from '../lib/wallet.js';
import { one, q, safeEqual, validEmail, resetConfigCache, dbUrl } from '../lib/core.js';
import { hashPassword } from '../lib/auth.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MGR = ['manager', 'admin'], ADM = ['admin'];
const SCHEMA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'schema.sql');

let schemaReady = false;
async function ensureSchema() {
  if (schemaReady) return;
  const t = await one(`select to_regclass('public.settings') s, to_regclass('public.customers') c`);
  if (!t.s || !t.c) { await q(fs.readFileSync(SCHEMA, 'utf8')); resetConfigCache(); }
  schemaReady = true;
}

/* First-run setup from the browser (/setup): no local tools needed. */
async function setupStatus() {
  const has = (k, min = 1) => (process.env[k] || '').length >= min;
  const env = { DATABASE_URL: !!dbUrl(), SESSION_SECRET: has('SESSION_SECRET', 16), QR_SECRET: has('QR_SECRET', 16), CRON_SECRET: has('CRON_SECRET', 16),
    VAPID_PUBLIC_KEY: has('VAPID_PUBLIC_KEY'), VAPID_PRIVATE_KEY: has('VAPID_PRIVATE_KEY') };
  let dbState = 'not configured', admin = false;
  if (env.DATABASE_URL) {
    try { await one('select 1'); dbState = 'empty';
      if ((await one(`select to_regclass('public.staff') t`)).t) { dbState = 'ready'; admin = !!(await one(`select 1 from staff where role='admin' and active limit 1`)); }
    } catch (e) { dbState = 'unreachable: ' + (e.code || e.message).toString().slice(0, 80); }
  }
  return { env, db: dbState, admin, done: Object.values(env).every(Boolean) && dbState === 'ready' && admin };
}
async function setupInit(body) {
  if (!process.env.CRON_SECRET || !safeEqual(String(body.secret || ''), process.env.CRON_SECRET)) throw new HttpError(401, 'The setup code must equal your CRON_SECRET environment variable.');
  await q(fs.readFileSync(SCHEMA, 'utf8'));
  const exists = await one(`select 1 from staff where role='admin' and active limit 1`);
  if (!exists) {
    const email = String(body.email || '').trim().toLowerCase();
    if (!validEmail(email) || !String(body.name || '').trim()) throw new HttpError(400, 'Enter your name and a valid email.');
    await q(`insert into staff (name, email, password_hash, role) values ($1,$2,$3,'admin')`, [String(body.name).trim().slice(0, 60), email, await hashPassword(body.password)]);
  }
  let demo = null;
  if (body.demo) demo = await (await import('../scripts/seed-demo.js')).seedDemo();
  resetConfigCache();
  return { ok: true, adminCreated: !exists, demo };
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://local');
  // Vercel passes the matched /api/:path* segment as ?path=… when rewriting to this function
  const route = (url.searchParams.get('path') ?? url.pathname.replace(/^\/api\/?/, '')).replace(/^\/+|\/+$/g, '');
  url.searchParams.delete('path');
  const query = Object.fromEntries(url.searchParams);
  const base = baseUrl(req); setBase(base);
  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  const M = req.method;
  try {
    const body = await readBody(req);
    if (M === 'POST' && route !== 'passkit' && !route.startsWith('passkit/') && !String(req.headers['content-type'] || '').includes('application/json'))
      throw new HttpError(415, 'JSON body expected.');
    const ok = (data) => send(res, 200, data);

    // First request on a new database: create the tables automatically (safe to repeat; creates no accounts)
    if (!route.startsWith('setup/') && route !== 'health') await ensureSchema();

    /* ---------- public ---------- */
    if (route === 'health') { await one('select 1'); return ok({ ok: true }); }
    if (route === 'setup/status') return ok(await setupStatus());
    if (route === 'setup/init' && M === 'POST') { rateLimit('setup:' + clientIp(req), 10, 600_000); return ok(await setupInit(body)); }
    if (route === 'config') {
      const { settings, rules } = await config();
      return ok({ restaurant: settings.restaurant_name, currency: settings.currency, visits: rules.visits_required, plates: rules.reward_plates,
        vapidPublicKey: vapid() ? process.env.VAPID_PUBLIC_KEY : null, walletApple: appleReady(), walletGoogle: googleReady(), email: emailReady(), sms: smsReady() && settings.sms_enabled });
    }
    if (route === 'register' && M === 'POST') { rateLimit('reg:' + clientIp(req), 40, 600_000); return ok(await L.register(body, ua)); }
    if (route === 'card/recover' && M === 'POST') { rateLimit('rec:' + clientIp(req), 5, 600_000); return ok(await L.recoverLink(body, base)); }
    if (route === 'track') { await L.trackClick(query.n); return redirect(res, '/card#inbox'); }
    if (route === 'manifest') {
      const { settings } = await config(); const k = String(query.k || '').replace(/[^A-Za-z0-9_-]/g, '');
      res.setHeader('content-type', 'application/manifest+json');
      return res.end(JSON.stringify({ name: `${settings.restaurant_name} card`, short_name: settings.restaurant_name, start_url: k ? `/c/${k}` : '/card',
        scope: '/', display: 'standalone', background_color: '#121110', theme_color: '#121110',
        icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] }));
    }

    /* ---------- customer card (personal link key) ---------- */
    if (route.startsWith('card/') || route.startsWith('wallet/')) {
      const card = await requireCard(req, query.k);
      if (route === 'card/view') return ok(await L.cardView(card));
      if (route === 'card/token') return ok(L.cardToken(card));
      if (route === 'card/profile' && M === 'POST') return ok(await L.updateProfile(card, body, ua));
      if (route === 'card/push' && M === 'POST') return ok(await L.savePush(card, body.subscription, ua));
      if (route === 'card/push-off' && M === 'POST') return ok(await L.removePush(card, ua));
      if (route === 'card/seen' && M === 'POST') return ok(await L.markSeen(card));
      if (route === 'card/click' && M === 'POST') return ok(await L.markClicked(card, body.id));
      if (route === 'card/delete' && M === 'POST') return ok(await L.deleteCustomer(card.customer_id, 'customer request'));
      if (route === 'wallet/apple') {
        if (!appleReady()) throw new HttpError(503, 'Apple Wallet is not set up yet for this restaurant.');
        const buf = await buildApplePass(card, base);
        res.statusCode = 200; res.setHeader('content-type', 'application/vnd.apple.pkpass');
        res.setHeader('content-disposition', `attachment; filename="takumi-card.pkpass"`); res.setHeader('cache-control', 'no-store');
        return res.end(buf);
      }
      if (route === 'wallet/google') {
        if (!googleReady()) throw new HttpError(503, 'Google Wallet is not set up yet for this restaurant.');
        await ensureGoogleClass(base).catch((e) => console.error('Google Wallet class:', e.message)); // the save link still works once the class exists
        await q('update loyalty_cards set wallet_google=true where id=$1', [card.id]);
        return redirect(res, await googleSaveUrl(card, base));
      }
    }

    /* ---------- Apple PassKit web service ---------- */
    if (route === 'passkit' || route.startsWith('passkit/')) {
      const r = await passkitService(req, route.split('/').slice(1), body, base);
      res.statusCode = r.status;
      if (r.pkpass) { res.setHeader('content-type', 'application/vnd.apple.pkpass'); res.setHeader('last-modified', new Date(r.modified).toUTCString()); return res.end(r.pkpass); }
      if (r.json) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(r.json)); }
      return res.end();
    }

    /* ---------- cron ---------- */
    if (route === 'cron/daily') {
      if (!cronAllowed(req)) throw new HttpError(401, 'Cron secret required.');
      return ok(await runDaily());
    }

    /* ---------- staff ---------- */
    if (route === 'staff/login' && M === 'POST') return ok(await staffLogin(req, res, body));
    if (route === 'staff/logout' && M === 'POST') { staffLogout(req, res); return ok({ ok: true }); }
    if (route.startsWith('staff/')) {
      const staff = await requireStaff(req);
      if (route === 'staff/me') return ok(staff);
      if (route === 'staff/scan' && M === 'POST') { rateLimit('scan:' + staff.id, 60, 60_000); return ok(await L.scan(staff, body)); }
      if (route === 'staff/stamp' && M === 'POST') return ok(await L.stamp(staff, body));
      if (route === 'staff/redeem' && M === 'POST') return ok(await L.redeem(staff, body));
      if (route === 'staff/today') return ok(await L.staffToday(staff));
    }

    /* ---------- admin ---------- */
    if (route.startsWith('admin/')) {
      const staff = await requireStaff(req, MGR);
      const need = (roles) => { if (!roles.includes(staff.role)) throw new HttpError(403, 'Only an admin can change this.'); };
      // opportunistic scheduler: due campaigns also go out whenever an admin page loads (Vercel Hobby cron is daily)
      if (route === 'admin/overview') { await runDueCampaigns(); return ok(await A.overview()); }
      if (route === 'admin/customers') return ok(await A.customers(query));
      if (route === 'admin/customer') return ok(await A.customerDetail(query.id));
      if (route === 'admin/customer/adjust' && M === 'POST') return ok(await A.adjustStamps(staff, body));
      if (route === 'admin/customer/message' && M === 'POST') return ok(await A.directMessage(staff, body));
      if (route === 'admin/customer/link' && M === 'POST') return ok(await A.newCardLink(staff, body));
      if (route === 'admin/customer/delete' && M === 'POST') { need(ADM); return ok(await A.removeCustomer(staff, body)); }
      if (route === 'admin/campaigns') { await runDueCampaigns(); return ok({ campaigns: await A.listCampaigns(), audiences: await A.audienceSizes() }); }
      if (route === 'admin/campaigns/create' && M === 'POST') return ok(await A.createCampaign(staff, body));
      if (route === 'admin/campaigns/send' && M === 'POST') return ok(await A.sendCampaignNow(staff, body));
      if (route === 'admin/campaigns/cancel' && M === 'POST') return ok(await A.cancelCampaign(staff, body));
      if (route === 'admin/automations') return ok(await A.listAutomations());
      if (route === 'admin/automations/save' && M === 'POST') { need(ADM); return ok(await A.saveAutomation(staff, body)); }
      if (route === 'admin/automations/run' && M === 'POST') return ok(await runDaily({ forceOffers: !!body.forceOffers }));
      if (route === 'admin/rules') return ok(await A.getRules());
      if (route === 'admin/rules/save' && M === 'POST') { need(ADM); return ok(await A.saveRules(staff, body)); }
      if (route === 'admin/staff') { need(ADM); return ok(await A.listStaff()); }
      if (route === 'admin/staff/create' && M === 'POST') { need(ADM); return ok(await A.createStaff(staff, body)); }
      if (route === 'admin/staff/update' && M === 'POST') { need(ADM); return ok(await A.updateStaff(staff, body)); }
      if (route === 'admin/logs') return ok(await A.logs(query));
      if (route === 'admin/export') {
        const csv = await A.exportCsv(query);
        res.statusCode = 200; res.setHeader('content-type', 'text/csv; charset=utf-8'); res.setHeader('cache-control', 'no-store');
        res.setHeader('content-disposition', `attachment; filename="takumi-${String(query.type || 'tx').replace(/\W/g, '')}-${new Date().toISOString().slice(0, 10)}.csv"`);
        return res.end(csv);
      }
      if (route === 'admin/demo/remove' && M === 'POST') { need(ADM); return ok(await A.removeDemo(staff)); }
      if (route === 'admin/status') return ok({ push: vapid(), email: emailReady(), sms: smsReady(), walletApple: appleReady(), walletGoogle: googleReady(), cron: !!process.env.CRON_SECRET });
    }
    throw new HttpError(404, 'Not found.');
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(route, e);
    return send(res, 500, { error: 'Something went wrong on our side. Please try again.' });
  }
}
