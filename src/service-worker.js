const CACHE_PREFIX = 'plip-assets-';
const CACHE_NAME = CACHE_PREFIX + BUILD_ID;
const CORE_ASSETS = [
  './',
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
  ...BUILD_ASSETS,
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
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

  // The cache is named after the build that wrote it, so an entry of another
  // build is stale: a deployment swaps `current` while the old service
  // worker is still controlling the page, and serving the old cache for a
  // hashed asset would mix two builds into one page load.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', clone)).catch(() => {})
            );
          }
          return res;
        })
        .catch(() =>
          caches.match('./index.html', { cacheName: CACHE_NAME })
            .then((cached) => cached || caches.match('./', { cacheName: CACHE_NAME }))
        )
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => cache.match(request)).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((res) => {
        if (res.ok && res.type === 'basic') {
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
