// Local server that behaves like the Vercel deployment: static files from /public with clean URLs,
// the same rewrites as vercel.json, and /api/* handled by api/router.js.
//   node scripts/dev-server.js   (reads .env)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
try { for (const l of fs.readFileSync(path.join(root, '.env'), 'utf8').split('\n')) { const m = /^([A-Z0-9_]+)=(.*)$/.exec(l.trim()); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); } } catch {}
const { default: handler } = await import('../api/router.js');
const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };

function rewrite(p) {
  for (const r of vercel.rewrites) {
    const re = new RegExp('^' + r.source.replace(/:(\w+)\*/g, '(?<$1>.*)').replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$');
    const m = re.exec(p);
    if (m) return r.destination.replace(/:(\w+)\*?/g, (_, k) => m.groups[k] ?? '');
  }
  return null;
}
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    // same as Vercel: /api/:path* → /api/router?path=…
    const d = new URL('/api/router', 'http://x'); d.searchParams.set('path', u.pathname.slice(5));
    for (const [k, v] of u.searchParams) d.searchParams.set(k, v); req.url = d.pathname + d.search;
    return handler(req, res);
  }
  let p = u.pathname;
  const dest = rewrite(p); if (dest) p = dest;
  let file = path.join(root, 'public', p);
  if (!file.startsWith(path.join(root, 'public'))) { res.statusCode = 403; return res.end(); }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file) && fs.existsSync(file + '.html')) file += '.html';
  if (!fs.existsSync(file)) { res.statusCode = 404; return res.end('Not found'); }
  for (const h of vercel.headers || []) if (new RegExp('^' + h.source.replace('(.*)', '.*') + '$').test(u.pathname)) for (const { key, value } of h.headers) res.setHeader(key, value);
  res.setHeader('content-type', TYPES[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
}).listen(process.env.PORT || 3000, () => console.log(`Takumi Sushi running on http://localhost:${process.env.PORT || 3000}`));
