// Database, HTTP and security helpers shared by every endpoint.
import pg from 'pg';
import crypto from 'node:crypto';

/* ---------------- database ---------------- */
let pool;
// DATABASE_URL, or the variables Vercel's Supabase / Neon / Postgres integrations add automatically
export const dbUrl = () => process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL || process.env.DATABASE_POSTGRES_URL || '';
export function db() {
  if (!pool) {
    const raw = dbUrl();
    if (!raw) throw new HttpError(503, 'The database is not connected yet. Open /setup to finish installing the app.');
    const url = new URL(raw);
    url.searchParams.delete('sslmode');
    const local = ['localhost', '127.0.0.1'].includes(url.hostname) || url.hostname.startsWith('/') || url.searchParams.has('host');
    pool = new pg.Pool({ connectionString: url.toString(), max: 3, idleTimeoutMillis: 10_000, ssl: local ? false : { rejectUnauthorized: false } });
  }
  return pool;
}
export const q = (text, params) => db().query(text, params);
export const one = async (text, params) => (await q(text, params)).rows[0];
export const all = async (text, params) => (await q(text, params)).rows;
export async function tx(fn) {
  const c = await db().connect();
  try { await c.query('begin'); const r = await fn(c); await c.query('commit'); return r; }
  catch (e) { await c.query('rollback'); throw e; }
  finally { c.release(); }
}

/* ---------------- http ---------------- */
export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
export function send(res, status, body, headers = {}) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}
export function redirect(res, url) { res.statusCode = 302; res.setHeader('location', url); res.setHeader('cache-control', 'no-store'); res.end(); }
const parse = (s) => { if (!s) return {}; try { return JSON.parse(s); } catch { return {}; } };
export async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') return parse(req.body);
    if (Buffer.isBuffer(req.body)) return parse(req.body.toString());
    return req.body;
  }
  const chunks = []; for await (const c of req) chunks.push(c);
  return parse(Buffer.concat(chunks).toString());
}
export function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
export function baseUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}
export const isHttps = (req) => (req.headers['x-forwarded-proto'] || '').includes('https') || (process.env.APP_URL || '').startsWith('https');
export const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();

/* in-memory rate limiter (per serverless instance; DB lockouts back it up for logins) */
const buckets = new Map();
export function rateLimit(key, max, perMs) {
  if (process.env.DISABLE_RATE_LIMIT === '1') return;
  const now = Date.now(); const a = (buckets.get(key) || []).filter((t) => now - t < perMs);
  a.push(now); buckets.set(key, a);
  if (buckets.size > 5000) buckets.clear();
  if (a.length > max) throw new HttpError(429, 'Too many attempts — please wait a minute.');
}

/* ---------------- secrets & signing ---------------- */
export function secret(name) {
  const v = process.env[name];
  if (!v || v.length < 16) throw new HttpError(500, `${name} is not set (min 16 characters)`);
  return v;
}
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
export function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', secret('SESSION_SECRET')).update(body).digest('base64url');
}
export function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const exp = crypto.createHmac('sha256', secret('SESSION_SECRET')).update(body).digest('base64url');
  if (!safeEqual(sig, exp)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}

/* ---------------- validation ---------------- */
export const cleanPhone = (p) => String(p || '').replace(/[^\d+]/g, '');
export const validPhone = (p) => /^\+?\d{8,15}$/.test(p);
export const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 200;
export const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
export const fill = (tpl, v) => String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const cardNumber = () => 'TK-' + Array.from(crypto.randomBytes(6), (b) => ALPHA[b % ALPHA.length]).join('');

/* settings + rules, cached briefly per instance */
let cache = { at: 0 };
export async function config(fresh = false) {
  if (fresh || Date.now() - cache.at > 15_000) {
    const [settings, rules] = await Promise.all([one('select * from settings where id=1'), one('select * from loyalty_rules where id=1')]);
    cache = { at: Date.now(), settings, rules };
  }
  return cache;
}
export const resetConfigCache = () => { cache = { at: 0 }; };
