// Helpers shared by the customer, staff and admin pages.
export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fD = (t) => (t ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '—');
export const fDY = (t) => (t ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
export const fDT = (t) => (t ? new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
export const fT = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
export const ago = (t) => { if (!t) return 'never'; const d = Math.floor((Date.now() - new Date(t)) / 864e5); return d < 1 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`; };
export const money = (cents, cur = '€') => { const n = Number(cents || 0); return cur + (n / 100).toLocaleString('en-GB', { minimumFractionDigits: n % 100 ? 2 : 0, maximumFractionDigits: 2 }); };
export const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '—');

export async function api(path, { method, body, headers = {} } = {}) {
  const r = await fetch('/api/' + path, {
    method: method || (body ? 'POST' : 'GET'), credentials: 'same-origin',
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {}; try { data = await r.json(); } catch {}
  if (!r.ok) { const e = new Error(data.error || `Request failed (${r.status})`); e.status = r.status; throw e; }
  return data;
}
export function msg(el, ok, text) { if (typeof el === 'string') el = $(el); if (el) el.innerHTML = `<div class="msg ${ok ? 'ok' : 'err'}" role="status">${esc(text)}</div>`; }
export function modal(html) {
  closeModal();
  const m = document.createElement('div'); m.className = 'modal'; m.id = 'modal';
  m.innerHTML = `<div role="dialog" aria-modal="true">${html}</div>`;
  m.addEventListener('click', (e) => { if (e.target === m || e.target.closest('[data-close]')) closeModal(); });
  document.body.append(m); m.querySelector('button,input,a')?.focus(); return m;
}
export const closeModal = () => $('#modal')?.remove();
let toastT;
export function toast(title, body) {
  $('#toast')?.remove();
  const t = document.createElement('div'); t.className = 'toast'; t.id = 'toast'; t.setAttribute('role', 'status');
  t.innerHTML = `<b>${esc(title)}</b>${body ? `<br><span style="font-size:14px">${esc(body)}</span>` : ''}`;
  document.body.append(t); clearTimeout(toastT); toastT = setTimeout(() => t.remove(), 5000);
}
export function qrSvg(text) {
  if (!window.qrcode) return `<code style="font-size:10px">${esc(text)}</code>`;
  const q = window.qrcode(0, 'M'); q.addData(text); q.make();
  return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
}
const FISH = ['#e8734a', '#c8323a', '#f2a07b', '#f0d36a', '#d9584d', '#ef8f6e'];
export const nigiri = (i = 0) => `<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="21" fill="#2a2724"/><circle cx="24" cy="24" r="16.5" fill="none" stroke="#b3261e" stroke-width="1.2"/><rect x="12" y="23" width="24" height="11" rx="5.5" fill="#f7f3ea"/><path d="M10 24c2-8 26-9 28-1 1 3-1 4-5 4H15c-4 0-6-1-5-3z" fill="${FISH[i % 6]}"/><path d="M17 18l3 7M23 17l1.6 8M29 17.5l.6 7.5" stroke="#fff" stroke-opacity=".55" stroke-width="1.4"/></svg>`;
export const SEG = { all: 'All customers', new: 'New, not yet visited', never: 'Registered, never visited', active: 'Active', vip: 'VIP regular (10+ visits)', at_risk: 'At risk (14–45 days)', lapsed: 'Lapsed (45+ days)', reward_ready: 'Reward ready', close: 'One visit from reward' };
