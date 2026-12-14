// Takumi Sushi card — service worker: installable PWA + Web Push.
const SHELL = 'takumi-v1';
const FILES = ['/card.html', '/card.js', '/common.js', '/app.css', '/icons/icon-192.png'];
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).catch(() => {})); });
self.addEventListener('activate', (e) => e.waitUntil(Promise.all([self.clients.claim(),
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL).map((k) => caches.delete(k))))])));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  // network first, cached shell when offline
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok && FILES.includes(u.pathname)) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request).then((m) => m || (e.request.mode === 'navigate' ? caches.match('/card.html') : undefined))));
});
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Takumi Sushi', {
    body: d.body || '', icon: '/icons/icon-192.png', badge: '/icons/badge-72.png', tag: d.id || undefined, data: { url: d.url || '/card' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow(e.notification.data?.url || '/card'));
});
