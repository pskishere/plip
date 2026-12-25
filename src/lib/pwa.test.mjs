import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {
  detectIosInstallable,
  detectStandaloneMode,
  INSTALL_DISMISS_TTL_MS,
  isInstallDismissedAt,
  resolveLaunchFiles,
} from './pwa.ts';

test('detectStandaloneMode detects display-mode standalone, minimal-ui, and iOS navigator.standalone', () => {
  assert.equal(detectStandaloneMode({ matchMedia: () => ({ matches: false }), navigator: {} }), false);
  assert.equal(
    detectStandaloneMode({
      matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }),
      navigator: {},
    }),
    true,
  );
  assert.equal(
    detectStandaloneMode({
      matchMedia: (q) => ({ matches: q === '(display-mode: minimal-ui)' }),
      navigator: {},
    }),
    true,
  );
  assert.equal(
    detectStandaloneMode({
      matchMedia: () => ({ matches: false }),
      navigator: { standalone: true },
    }),
    true,
  );
});

test('detectIosInstallable identifies iPhone/iPad Safari only when not already standalone', () => {
  const iphoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';
  const ipadDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
  const macUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
  assert.equal(detectIosInstallable(iphoneUa, 5, false), true);
  assert.equal(detectIosInstallable(iphoneUa, 5, true), false);
  assert.equal(detectIosInstallable(ipadDesktopUa, 5, false), true);
  assert.equal(detectIosInstallable(macUa, 0, false), false);
});

test('isInstallDismissedAt expires after the dismissal TTL and ignores malformed values', () => {
  const now = 1_700_000_000_000;
  assert.equal(isInstallDismissedAt(null, now), false);
  assert.equal(isInstallDismissedAt('not-a-number', now), false);
  assert.equal(isInstallDismissedAt('0', now), false);
  assert.equal(isInstallDismissedAt(String(now - 1000), now), true);
  assert.equal(isInstallDismissedAt(String(now - INSTALL_DISMISS_TTL_MS - 1), now), false);
});

test('resolveLaunchFiles extracts File instances and skips unreadable handles', async () => {
  const goodFile = new File(['hello'], 'book.epub', { type: 'application/epub+zip' });
  const files = await resolveLaunchFiles({
    files: [
      { kind: 'file', name: 'book.epub', getFile: async () => goodFile },
      { kind: 'file', name: 'broken.pdf', getFile: async () => { throw new Error('denied'); } },
      { kind: 'directory' },
    ],
  });
  assert.deepEqual(files, [goodFile]);
  assert.deepEqual(await resolveLaunchFiles(undefined), []);
});

test('all localized PWA webmanifests are valid JSON with matching core fields and file handlers', () => {
  const manifests = [
    ['../../public/manifest.webmanifest', 'zh-CN'],
    ['../../public/manifest.zh-TW.webmanifest', 'zh-TW'],
    ['../../public/manifest.en.webmanifest', 'en'],
    ['../../public/manifest.ja.webmanifest', 'ja'],
  ];
  for (const [relPath, expectedLang] of manifests) {
    const manifest = JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'));
    assert.equal(manifest.name, 'Plip');
    assert.equal(manifest.lang, expectedLang);
    assert.equal(manifest.id, './plip');
    assert.equal(manifest.start_url, './');
    assert.equal(manifest.scope, './');
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
    assert.ok(manifest.icons.some((icon) => icon.purpose === 'maskable'));
    assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length >= 2);
    assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 3);
    assert.ok(Array.isArray(manifest.file_handlers) && manifest.file_handlers.length === 1);
    const accept = manifest.file_handlers[0].accept;
    assert.ok(accept['application/epub+zip']?.includes('.epub'));
    assert.ok(accept['application/pdf']?.includes('.pdf'));
    assert.ok(accept['application/vnd.comicbook+zip']?.includes('.cbz'));
  }
});

test('service-worker precaches shell with reload, honors SKIP_WAITING, serves app-shell cache-first, and skips api/auth', async () => {
  const swSource = readFileSync(new URL('../service-worker.js', import.meta.url), 'utf8');
  const scopeOrigin = 'https://plip.example.org';
  const scopeUrl = `${scopeOrigin}/app/`;
  const resolveUrl = (input) => new URL(typeof input === 'string' ? input : input.url, scopeUrl).href;

  const store = new Map([
    ['plip-assets-oldbuild', new Map()],
    ['unrelated-cache', new Map()],
  ]);
  const addedRequests = [];
  const fetchCalls = [];
  let skipWaitingCalls = 0;
  let claimCalls = 0;

  const makeCache = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const map = store.get(name);
    return {
      async addAll(items) {
        for (const item of items) {
          const url = resolveUrl(item);
          addedRequests.push({ url, cache: typeof item === 'string' ? undefined : item.cache });
          map.set(url, { ok: true, type: 'basic', body: `cached:${url}`, clone() { return { ...this }; } });
        }
      },
      async match(req) {
        return map.get(resolveUrl(req));
      },
      async put(req, res) {
        map.set(resolveUrl(req), res);
      },
    };
  };

  const listeners = new Map();
  const selfObj = {
    registration: { scope: scopeUrl },
    skipWaiting() { skipWaitingCalls += 1; return Promise.resolve(); },
    clients: { claim() { claimCalls += 1; return Promise.resolve(); } },
    addEventListener(type, fn) { listeners.set(type, fn); },
  };

  const sandbox = {
    BUILD_ID: 'build123',
    BUILD_ASSETS: ['./assets/index-abc.js'],
    self: selfObj,
    URL,
    Request: class MockRequest {
      constructor(input, init = {}) {
        this.url = resolveUrl(input);
        this.method = init.method ?? 'GET';
        this.cache = init.cache;
        this.mode = init.mode ?? 'cors';
      }
    },
    caches: {
      async open(name) { return makeCache(name); },
      async keys() { return [...store.keys()]; },
      async delete(name) { return store.delete(name); },
      async match(req, opts) {
        if (opts?.cacheName) return store.get(opts.cacheName)?.get(resolveUrl(req));
        for (const map of store.values()) {
          const hit = map.get(resolveUrl(req));
          if (hit) return hit;
        }
        return undefined;
      },
    },
    async fetch(req) {
      const url = resolveUrl(req);
      fetchCalls.push(url);
      return { ok: true, type: 'basic', body: `network:${url}`, clone() { return { ...this }; } };
    },
  };

  vm.runInNewContext(swSource, sandbox);

  // 1. Install precaches static shell with reload and does NOT auto-skipWaiting.
  let installPromise;
  listeners.get('install')({ waitUntil(p) { installPromise = p; } });
  await installPromise;
  assert.equal(skipWaitingCalls, 0);
  const indexEntry = addedRequests.find((entry) => entry.url === `${scopeUrl}index.html`);
  assert.equal(indexEntry?.cache, 'reload');
  assert.ok(addedRequests.some((entry) => entry.url === `${scopeUrl}assets/index-abc.js`));

  // 2. Message SKIP_WAITING triggers self.skipWaiting().
  listeners.get('message')({ data: { type: 'OTHER' } });
  assert.equal(skipWaitingCalls, 0);
  listeners.get('message')({ data: { type: 'SKIP_WAITING' } });
  assert.equal(skipWaitingCalls, 1);

  // 3. Activate deletes only stale plip-assets-* caches and claims clients.
  let activatePromise;
  listeners.get('activate')({ waitUntil(p) { activatePromise = p; } });
  await activatePromise;
  assert.equal(store.has('plip-assets-oldbuild'), false);
  assert.equal(store.has('plip-assets-build123'), true);
  assert.equal(store.has('unrelated-cache'), true);
  assert.equal(claimCalls, 1);

  // 4. Navigate uses precached App Shell without hitting network or overwriting cache.
  let navResponsePromise;
  listeners.get('fetch')({
    request: { method: 'GET', mode: 'navigate', url: `${scopeUrl}?source=pwa` },
    respondWith(p) { navResponsePromise = p; },
    waitUntil() {},
  });
  const navRes = await navResponsePromise;
  assert.equal(navRes.body, `cached:${scopeUrl}index.html`);
  assert.equal(fetchCalls.length, 0);

  // 5. Skips api/, auth/, out-of-scope, and non-GET requests.
  for (const skipped of [
    { method: 'POST', mode: 'cors', url: `${scopeUrl}assets/index-abc.js` },
    { method: 'GET', mode: 'cors', url: `${scopeUrl}api/tts/speak` },
    { method: 'GET', mode: 'navigate', url: `${scopeUrl}auth/callback?code=123` },
    { method: 'GET', mode: 'navigate', url: `${scopeOrigin}/` },
  ]) {
    let intercepted = false;
    listeners.get('fetch')({
      request: skipped,
      respondWith() { intercepted = true; },
      waitUntil() {},
    });
    assert.equal(intercepted, false, `expected skip for ${skipped.method} ${skipped.url}`);
  }

  // 6. Uncached same-origin asset is fetched once and runtime-cached into current build cache.
  const waitPromises = [];
  let lazyPromise;
  listeners.get('fetch')({
    request: { method: 'GET', mode: 'cors', url: `${scopeUrl}assets/lazy-chunk.js` },
    respondWith(p) { lazyPromise = p; },
    waitUntil(p) { waitPromises.push(p); },
  });
  const lazyRes = await lazyPromise;
  await Promise.all(waitPromises);
  assert.equal(lazyRes.body, `network:${scopeUrl}assets/lazy-chunk.js`);
  assert.equal(store.get('plip-assets-build123').get(`${scopeUrl}assets/lazy-chunk.js`)?.body, `network:${scopeUrl}assets/lazy-chunk.js`);
});
