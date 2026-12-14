// Apple Wallet (PassKit) and Google Wallet. Both are optional: each turns on when its credentials are set.
import crypto from 'node:crypto';
import http2 from 'node:http2';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PKPass } from 'passkit-generator';
import { all, config, one, q } from './core.js';
import { walletCode } from './token.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MODEL = path.join(here, '..', 'wallet-model');
const pem = (v) => (!v ? '' : v.includes('-----BEGIN') ? v.replace(/\\n/g, '\n') : Buffer.from(v, 'base64').toString('utf8'));

export const appleReady = () => !!(process.env.APPLE_PASS_TYPE_ID && process.env.APPLE_TEAM_ID && process.env.APPLE_WWDR_CERT && process.env.APPLE_SIGNER_CERT && process.env.APPLE_SIGNER_KEY);
export const googleReady = () => !!(process.env.GOOGLE_ISSUER_ID && process.env.GOOGLE_SERVICE_ACCOUNT);

/* ------------------------- Apple ------------------------- */
let images;
function modelImages() {
  if (!images) { images = {}; for (const f of fs.readdirSync(MODEL)) if (f.endsWith('.png')) images[f] = fs.readFileSync(path.join(MODEL, f)); }
  return images;
}
export async function buildApplePass(card, base) {
  const { settings, rules } = await config();
  const won = card.reward_status === 'unlocked';
  const left = Math.max(0, rules.visits_required - card.stamps);
  const passJson = {
    formatVersion: 1, passTypeIdentifier: process.env.APPLE_PASS_TYPE_ID, teamIdentifier: process.env.APPLE_TEAM_ID,
    serialNumber: card.apple_serial, authenticationToken: card.apple_auth_token, webServiceURL: `${base}/api/passkit`,
    organizationName: settings.restaurant_name, description: `${settings.restaurant_name} membership card`, logoText: settings.restaurant_name,
    backgroundColor: 'rgb(18,17,16)', foregroundColor: 'rgb(244,239,230)', labelColor: 'rgb(255,138,122)',
    storeCard: {
      headerFields: [{ key: 'visits', label: 'VISITS', value: `${card.stamps}/${rules.visits_required}`, changeMessage: 'Visit stamped: %@' }],
      primaryFields: [{ key: 'reward', label: won ? 'REWARD READY' : 'TO UNLOCK', value: won ? `${rules.reward_plates} free plates` : `${left} more visit${left === 1 ? '' : 's'}`, changeMessage: '%@' }],
      secondaryFields: [{ key: 'member', label: 'MEMBER', value: card.first_name }, { key: 'card', label: 'CARD', value: card.card_number }],
      auxiliaryFields: [{ key: 'promo', label: 'AT THE RESTAURANT', value: settings.promo_message }],
      backFields: [{ key: 'how', label: 'How it works', value: `One stamp per qualifying visit. After ${rules.visits_required} visits you get ${rules.reward_plates} free sushi plates.` },
        { key: 'link', label: 'Your card', value: `${base}/card` }],
    },
    barcodes: [{ format: 'PKBarcodeFormatQR', message: walletCode(card), messageEncoding: 'iso-8859-1', altText: card.card_number }],
  };
  const pass = new PKPass({ ...modelImages(), 'pass.json': Buffer.from(JSON.stringify(passJson)) }, {
    wwdr: pem(process.env.APPLE_WWDR_CERT), signerCert: pem(process.env.APPLE_SIGNER_CERT), signerKey: pem(process.env.APPLE_SIGNER_KEY),
    signerKeyPassphrase: process.env.APPLE_SIGNER_KEY_PASSPHRASE || undefined,
  });
  return pass.getAsBuffer();
}

/** PassKit web service: https://developer.apple.com/documentation/walletpasses/adding-a-web-service-to-update-passes */
export async function passkitService(req, parts, body, base) {
  // parts after /api/passkit: ['v1','devices',dev,'registrations',type,serial] | ['v1','passes',type,serial] | ['v1','log']
  const auth = String(req.headers.authorization || '').replace(/^ApplePass /, '');
  const cardBySerial = (serial) => one(`select k.*, c.first_name from loyalty_cards k join customers c on c.id=k.customer_id
    where k.apple_serial=$1 and c.deleted_at is null`, [serial]);
  if (parts[1] === 'log') return { status: 200, json: {} };
  if (parts[1] === 'devices' && parts[3] === 'registrations') {
    const [, , dev, , type, serial] = parts;
    if (type !== process.env.APPLE_PASS_TYPE_ID) return { status: 404 };
    if (serial) {
      const card = await cardBySerial(serial);
      if (!card || auth !== card.apple_auth_token) return { status: 401 };
      if (req.method === 'DELETE') { await q('delete from wallet_registrations where device_library_id=$1 and apple_serial=$2', [dev, serial]); return { status: 200 }; }
      const existed = await one('select 1 from wallet_registrations where device_library_id=$1 and apple_serial=$2', [dev, serial]);
      await q(`insert into wallet_registrations (device_library_id, push_token, apple_serial) values ($1,$2,$3)
        on conflict (device_library_id, apple_serial) do update set push_token = excluded.push_token`, [dev, String(body.pushToken || ''), serial]);
      await q('update loyalty_cards set wallet_apple=true where id=$1', [card.id]);
      return { status: existed ? 200 : 201 };
    }
    const since = Number(new URL(req.url, 'http://x').searchParams.get('passesUpdatedSince') || 0);
    const rows = await all(`select k.apple_serial, k.updated_at from wallet_registrations w join loyalty_cards k on k.apple_serial = w.apple_serial
      where w.device_library_id=$1 and k.updated_at > to_timestamp($2)`, [dev, since]);
    if (!rows.length) return { status: 204 };
    const last = Math.ceil(Math.max(...rows.map((r) => new Date(r.updated_at).getTime())) / 1000);
    return { status: 200, json: { serialNumbers: rows.map((r) => r.apple_serial), lastUpdated: String(last) } };
  }
  if (parts[1] === 'passes') {
    const [, , type, serial] = parts;
    const card = await cardBySerial(serial);
    if (type !== process.env.APPLE_PASS_TYPE_ID || !card || auth !== card.apple_auth_token) return { status: 401 };
    return { status: 200, pkpass: await buildApplePass(card, base), modified: card.updated_at };
  }
  return { status: 404 };
}

function apnsPush(tokens) {
  if (!tokens.length) return Promise.resolve();
  return new Promise((resolve) => {
    const guard = setTimeout(() => { try { client.destroy(); } catch {} resolve(); }, 10_000);
    const finish = () => { clearTimeout(guard); resolve(); };
    const client = http2.connect('https://api.push.apple.com', {
      cert: pem(process.env.APPLE_SIGNER_CERT), key: pem(process.env.APPLE_SIGNER_KEY), passphrase: process.env.APPLE_SIGNER_KEY_PASSPHRASE || undefined });
    client.on('error', finish);
    let pending = tokens.length;
    const done = () => { if (--pending === 0) { client.close(); finish(); } };
    for (const t of tokens) {
      const r = client.request({ ':method': 'POST', ':path': `/3/device/${t}`, 'apns-topic': process.env.APPLE_PASS_TYPE_ID, 'content-type': 'application/json' });
      r.on('response', () => {}); r.on('close', done); r.on('error', done); r.setTimeout(8000, () => r.close());
      r.end('{}');
    }
  });
}

/* ------------------------- Google ------------------------- */
function serviceAccount() {
  const v = process.env.GOOGLE_SERVICE_ACCOUNT || '';
  return JSON.parse(v.trim().startsWith('{') ? v : Buffer.from(v, 'base64').toString('utf8'));
}
const b64u = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
export function signRs256(payload, privateKey) {
  const head = b64u({ alg: 'RS256', typ: 'JWT' }), body = b64u(payload);
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey, 'base64url');
  return `${head}.${body}.${sig}`;
}
const classId = () => `${process.env.GOOGLE_ISSUER_ID}.takumi_sushi_loyalty`;
const objectId = (card) => `${process.env.GOOGLE_ISSUER_ID}.${card.card_number.replace(/[^A-Za-z0-9]/g, '_')}`;
export async function googleObject(card) {
  const { settings, rules } = await config();
  const won = card.reward_status === 'unlocked';
  return {
    id: objectId(card), classId: classId(), state: 'ACTIVE',
    accountId: card.card_number, accountName: card.first_name,
    loyaltyPoints: { label: 'Visits', balance: { string: won ? 'Reward ready' : `${card.stamps}/${rules.visits_required}` } },
    secondaryLoyaltyPoints: { label: 'Reward', balance: { string: `${rules.reward_plates} free plates` } },
    barcode: { type: 'QR_CODE', value: walletCode(card), alternateText: card.card_number },
    textModulesData: [{ id: 'promo', header: 'At the restaurant', body: settings.promo_message }],
  };
}
async function googleClass(base) {
  const { settings } = await config();
  return { id: classId(), issuerName: settings.restaurant_name, programName: `${settings.restaurant_name} membership`, reviewStatus: 'UNDER_REVIEW',
    hexBackgroundColor: '#121110',
    programLogo: { sourceUri: { uri: `${process.env.APP_URL || base}/icons/icon-512.png` }, contentDescription: { defaultValue: { language: 'en', value: settings.restaurant_name } } } };
}
let gToken = { at: 0 };
async function googleAccessToken() {
  if (Date.now() - gToken.at < 50 * 60e3) return gToken.value;
  const sa = serviceAccount(), now = Math.floor(Date.now() / 1000);
  const assertion = signRs256({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/wallet_object.issuer', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, sa.private_key);
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(8000) });
  const j = await r.json(); if (!j.access_token) throw new Error('Google auth failed: ' + JSON.stringify(j));
  gToken = { at: Date.now(), value: j.access_token }; return j.access_token;
}
async function googleApi(p, method, body) {
  return fetch(`https://walletobjects.googleapis.com/walletobjects/v1/${p}`, { method, signal: AbortSignal.timeout(8000),
    headers: { authorization: `Bearer ${await googleAccessToken()}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
}
let classEnsured = false;
export async function ensureGoogleClass(base) {
  if (classEnsured) return;
  const r = await googleApi('loyaltyClass', 'POST', await googleClass(base));
  if (r.ok || r.status === 409) classEnsured = true; else throw new Error('Google class: ' + (await r.text()).slice(0, 300));
}
/** "Add to Google Wallet" link (signed JWT containing the object; Google creates it on save). */
export async function googleSaveUrl(card, base) {
  const sa = serviceAccount();
  const jwt = signRs256({ iss: sa.client_email, aud: 'google', typ: 'savetowallet', origins: [base],
    payload: { loyaltyObjects: [await googleObject(card)] } }, sa.private_key);
  return `https://pay.google.com/gp/v/save/${jwt}`;
}

/* ------------------------- after every stamp/redeem ------------------------- */
export async function walletUpdate(cardId) {
  const card = await one(`select k.*, c.first_name, c.id as cust_id from loyalty_cards k join customers c on c.id=k.customer_id where k.id=$1`, [cardId]);
  if (!card) return;
  const jobs = [];
  if (appleReady() && card.wallet_apple) {
    const regs = await all('select push_token from wallet_registrations where apple_serial=$1', [card.apple_serial]);
    jobs.push(apnsPush(regs.map((r) => r.push_token)).then(() => 'apple'));
  }
  if (googleReady() && card.wallet_google) {
    jobs.push(googleObject(card).then((o) => googleApi(`loyaltyObject/${o.id}`, 'PATCH', { loyaltyPoints: o.loyaltyPoints, barcode: o.barcode })).then(() => 'google'));
  }
  const done = (await Promise.allSettled(jobs)).filter((r) => r.status === 'fulfilled').map((r) => r.value);
  for (const w of done) await q(`insert into notifications (customer_id, channel, kind, title, body, status) values ($1,'wallet','pass',$2,$3,'delivered')`,
    [card.cust_id, `${w === 'apple' ? 'Apple' : 'Google'} Wallet pass updated`, card.reward_status === 'unlocked' ? 'Reward ready' : `${card.stamps} visits`]);
}
