// One-time (and safe-to-repeat) database setup.
//   DATABASE_URL=... ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='long-password' node scripts/setup.js [--demo] [--secrets]
//   --demo     adds ~60 sample customers with visit history (removable from Admin → Customers)
//   --secrets  only prints fresh values for SESSION_SECRET, QR_SECRET, CRON_SECRET and VAPID keys
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import webpush from 'web-push';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
try { for (const l of fs.readFileSync(path.join(here, '..', '.env'), 'utf8').split('\n')) { const m = /^([A-Z0-9_]+)=(.*)$/.exec(l.trim()); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch {}

if (args.has('--secrets')) {
  const v = webpush.generateVAPIDKeys(), r = () => crypto.randomBytes(32).toString('base64url');
  console.log(`SESSION_SECRET=${r()}\nQR_SECRET=${r()}\nCRON_SECRET=${r()}\nVAPID_PUBLIC_KEY=${v.publicKey}\nVAPID_PRIVATE_KEY=${v.privateKey}`);
  process.exit(0);
}

const { db, q, one } = await import('../lib/core.js');
console.log('Applying schema…');
await q(fs.readFileSync(path.join(here, '..', 'db', 'schema.sql'), 'utf8'));

const email = (process.env.ADMIN_EMAIL || '').toLowerCase(), pw = process.env.ADMIN_PASSWORD || '';
if (email) {
  if (pw.length < 8) { console.error('ADMIN_PASSWORD must be at least 8 characters.'); process.exit(1); }
  await q(`insert into staff (name, email, password_hash, role) values ($1,$2,$3,'admin')
    on conflict (email) do update set password_hash=excluded.password_hash, role='admin', active=true, failed_logins=0, locked_until=null`,
    [process.env.ADMIN_NAME || 'Owner', email, await bcrypt.hash(pw, 10)]);
  console.log(`Admin account ready: ${email}`);
} else if (!(await one(`select 1 from staff where role='admin' limit 1`))) {
  console.warn('No admin yet — rerun with ADMIN_EMAIL and ADMIN_PASSWORD set.');
}
if (args.has('--demo')) {
  const { seedDemo } = await import('./seed-demo.js');
  console.log(await seedDemo());
}
await db().end();
console.log('Done.');
