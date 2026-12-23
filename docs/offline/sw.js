const cacheName = 'lms-offline-reader-v5';
const scope = new URL(self.registration.scope);
const shell = ['index.html', 'style.css', 'app.js', 'store.js', 'lan.js', '../config.js'].map(path => new URL(path, scope).href);

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(shell)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== cacheName && key.startsWith('lms-offline-reader-')) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const isReader = event.request.mode === 'navigate' && (url.pathname === scope.pathname ||
    url.pathname === new URL(shell[0]).pathname) && url.origin === scope.origin;
  const cached = isReader ? shell[0] : shell.includes(url.href) ? url.href : null;
  if (!cached) return;
  event.respondWith((async () => (await (await caches.open(cacheName)).match(cached)) || fetch(event.request))());
});
