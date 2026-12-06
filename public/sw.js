const CACHE_NAME = 'tellme-shell-v1';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/qrcode.js',
  '/manifest.json',
  '/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept /api/* (especially SSE /api/stream) — strictly Network-Only
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  // Strip ?token=... / ?mode=... when matching app shell navigation requests
  const isNavigation = request.mode === 'navigate' || url.pathname === '/';

  event.respondWith(
    caches.match(isNavigation ? '/index.html' : url.pathname).then((cached) => {
      if (cached) {
        // Revalidate in background for fresh static assets while keeping instant shell load
        fetch(isNavigation ? '/index.html' : url.pathname)
          .then((res) => {
            if (res && res.ok) {
              caches.open(CACHE_NAME).then((cache) => cache.put(isNavigation ? '/index.html' : url.pathname, res));
            }
          })
          .catch(() => {});
        return cached;
      }

      return fetch(request).then((response) => {
        if (response && response.ok && STATIC_ASSETS.includes(url.pathname)) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(url.pathname, clone));
        }
        return response;
      });
    }),
  );
});
