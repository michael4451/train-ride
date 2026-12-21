// Offline cache: everything the app needs is stored on the phone on first visit.
// Bump VERSION on every release: that is what makes phones download the new copy.
// A release is stored all-or-nothing, so a dropped connection never leaves mixed versions.
const VERSION = 'trainride-v6';
const FILES = ['./', 'index.html', 'styles.css', 'conn.js', 'export.js', 'app.js', 'manifest.webmanifest',
  'data/network.json', 'data/timetable.json', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// cache first (works with no signal at all)
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async cache => {
    const hit = await cache.match(e.request, { ignoreSearch: true });
    return hit || fetch(e.request).catch(() => new Response('Offline', { status: 503 }));
  }));
});
