// Staff sessions (signed httpOnly cookie) and customer card keys (personal-link secret).
import bcrypt from 'bcryptjs';
import { HttpError, cookies, isHttps, one, q, rateLimit, clientIp, safeEqual, sha256, signSession, verifySession, str } from './core.js';

const COOKIE = 'tk_session';
let DUMMY; // equalise timing when the email doesn't exist
const TTL = 12 * 3600e3;

export async function staffLogin(req, res, body) {
  const email = str(body.email).toLowerCase(), password = String(body.password || '');
  rateLimit('login:' + clientIp(req), 20, 60_000);
  const s = await one('select * from staff where email=$1', [email]);
  const fail = () => new HttpError(401, 'Wrong email or password.');
  if (!s || !s.active) { DUMMY ||= bcrypt.hashSync('not-a-password', 10); await bcrypt.compare(password, DUMMY); throw fail(); }
  if (s.locked_until && new Date(s.locked_until) > new Date()) throw new HttpError(423, 'Account locked after too many attempts. Try again in 15 minutes.');
  if (!(await bcrypt.compare(password, s.password_hash))) {
    await q(`update staff set failed_logins = failed_logins + 1,
      locked_until = case when failed_logins + 1 >= 5 then now() + interval '15 minutes' else locked_until end where id=$1`, [s.id]);
    throw fail();
  }
  await q('update staff set failed_logins=0, locked_until=null where id=$1', [s.id]);
  const token = signSession({ sid: s.id, exp: Date.now() + TTL });
  res.setHeader('set-cookie', `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${TTL / 1000}${isHttps(req) ? '; Secure' : ''}`);
  return { id: s.id, name: s.name, email: s.email, role: s.role };
}
export function staffLogout(req, res) {
  res.setHeader('set-cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${isHttps(req) ? '; Secure' : ''}`);
}
export async function requireStaff(req, roles = ['staff', 'manager', 'admin']) {
  const p = verifySession(cookies(req)[COOKIE]);
  if (!p) throw new HttpError(401, 'Please sign in.');
  const s = await one('select id, name, email, role, active from staff where id=$1', [p.sid]);
  if (!s || !s.active) throw new HttpError(401, 'Please sign in.');
  if (!roles.includes(s.role)) throw new HttpError(403, 'Your role cannot do this.');
  return s;
}
export const hashPassword = (pw) => {
  if (String(pw).length < 8) throw new HttpError(400, 'Passwords need at least 8 characters.');
  return bcrypt.hash(String(pw), 10);
};

/** Customer card from the personal-link secret (header x-card-key or ?k=). */
export async function requireCard(req, key) {
  const k = key || req.headers['x-card-key'];
  if (!k || String(k).length < 20) throw new HttpError(401, 'This card link is not valid.');
  const row = await one(`select k.*, c.first_name, c.last_name, c.phone, c.email, c.favourite_plate, c.created_at as member_since, c.deleted_at
    from loyalty_cards k join customers c on c.id = k.customer_id where k.link_secret_hash = $1`, [sha256(String(k))]);
  if (!row || row.deleted_at) throw new HttpError(404, 'This card link is no longer valid. Ask the restaurant for a new one.');
  return row;
}
export const cronAllowed = (req) => {
  const s = process.env.CRON_SECRET;
  return !!s && safeEqual(req.headers.authorization || '', `Bearer ${s}`);
};
