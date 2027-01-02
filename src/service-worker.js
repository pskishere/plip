const CACHE_PREFIX = 'plip-assets-';
const CACHE_NAME = CACHE_PREFIX + BUILD_ID;
const STATIC_SHELL_ASSETS = [
  './index.html',
  './manifest.webmanifest',
  './manifest.en.webmanifest',
  './manifest.zh-TW.webmanifest',
  './manifest.ja.webmanifest',
  './plip-favicon.png',
  './plip-apple-touch-icon.png',
  './plip-app-icon-192.png',
  './plip-logo-192.png',
  './plip-logo-512.png',
  './plip-logo-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all([
        // Bypass HTTP cache for non-hashed shell files so each SW install captures
        // the exact index.html & manifests belonging to this BUILD_ID.
        cache.addAll(STATIC_SHELL_ASSETS.map((url) => new Request(url, { cache: 'reload' }))),
        cache.addAll(BUILD_ASSETS),
      ])
    )
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);
  if (
    url.origin !== scope.origin
    || !url.pathname.startsWith(scope.pathname)
    || url.pathname.startsWith(scope.pathname + 'api/')
    || url.pathname.startsWith(scope.pathname + 'auth/')
  ) {
    return;
  }

  // Serve the precached App Shell for navigations so a versioned cache never
  // gets overwritten with a newer build's index.html while the old SW is still
  // controlling the page. Updates are delivered cleanly via the waiting SW +
  // user-confirmed SKIP_WAITING reload (or automatically once all tabs close).
  if (request.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME)
        .then((cache) => cache.match('./index.html'))
        .then((cached) => cached || fetch(request))
    );
    return;
  }

  // Do not intercept or cache byte-range media requests.
  if (request.headers?.has?.('range')) return;

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => cache.match(request)).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((res) => {
        const cacheControl = res.headers?.get?.('cache-control') || '';
        if (res.status === 200 && res.type === 'basic' && !/\bno-store\b/i.test(cacheControl)) {
          const clone = res.clone();
          event.waitUntil(
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {})
          );
        }
        return res;
      });
    })
  );
});
