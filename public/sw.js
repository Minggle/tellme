const CACHE_NAME = 'tellme-shell-v11';
const RELATIVE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './qrcode.js',
  './manifest.json',
  './icon.svg',
  './icon-512.png',
];

function getScopeContext() {
  const scopeUrl = new URL('./', self.registration.scope);
  const scopePath = scopeUrl.pathname; // Always ends with '/' (e.g. '/' or '/c/<code>/')
  const indexUrl = new URL('./index.html', scopeUrl).href;
  const assetUrls = RELATIVE_ASSETS.map((p) => new URL(p, scopeUrl).href);
  const assetUrlSet = new Set(assetUrls);
  return { scopeUrl, scopePath, indexUrl, assetUrls, assetUrlSet };
}

self.addEventListener('install', (event) => {
  const { assetUrls } = getScopeContext();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(assetUrls)).then(() => self.skipWaiting()),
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

  const { scopePath, indexUrl, assetUrlSet } = getScopeContext();
  if (!url.pathname.startsWith(scopePath)) return;

  const relPath = url.pathname.slice(scopePath.length);
  // Never intercept /api/* or /c/<code>/api/* (especially SSE /api/stream & WS /api/ws)
  if (relPath.startsWith('api/')) {
    return;
  }

  // Strip ?token=... / ?mode=... / ?v=... when matching app shell & static assets
  const isNavigation = request.mode === 'navigate' || relPath === '' || relPath === 'index.html';
  const cacheKey = isNavigation ? indexUrl : `${url.origin}${url.pathname}`;

  // Network-First for local/relay Hub shell so UI updates take effect immediately; fallback to cache offline
  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response && response.ok && (isNavigation || assetUrlSet.has(cacheKey))) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, clone));
        }
        return response;
      })
      .catch(() => caches.match(cacheKey)),
  );
});
