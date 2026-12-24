import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateSourceManifest, resolvePluginText } from '../../../core/plugins/sourceProtocol.ts';

const PLUGIN_CODE = readFileSync(new URL('./index.js', import.meta.url), 'utf8');

function loadZlibPlugin(host) {
  const mod = { exports: {} };
  return new Function('host', 'module', 'exports', `${PLUGIN_CODE}\nreturn module.exports;`)(host, mod, mod.exports);
}

test('reference plip-source-zlib manifest validates and covers all shared mirrors', () => {
  const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  const sharedSites = JSON.parse(readFileSync(new URL('../../../../shared/zlib-sites.json', import.meta.url), 'utf8'));

  const validation = validateSourceManifest(manifest);
  assert.equal(validation.ok, true);
  assert.deepEqual(manifest.domains, sharedSites);
  assert.deepEqual(manifest.assetDomains, ['*.cdn-zlib.sk']);
  assert.equal(resolvePluginText('email', 'zh-CN', manifest.locales), '邮箱');
  assert.equal(resolvePluginText('email', 'ja', manifest.locales), 'Email');
  assert.equal(resolvePluginText('name', 'zh-CN', manifest.locales), 'Zlib 书源');
});

test('reference plip-source-zlib executes auth, search, cover filtering, and resolveDownload through host RPC', async () => {
  const requests = [];
  let session = { signedIn: false };
  let cookiesCleared = false;
  const host = {
    storage: { get: async () => '1lib.sk' },
    auth: {
      getSession: async () => session,
      saveSession: async (meta) => { session = { signedIn: true, label: meta.label }; },
      clearSession: async () => { session = { signedIn: false }; },
      clearCookies: async () => { cookiesCleared = true; },
    },
    http: {
      fetch: async (req) => {
        requests.push(req);
        if (req.url.includes('/eapi/user/login')) {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({ success: 1, user: { email: 'reader@example.com' } }),
          };
        }
        if (req.url.includes('/eapi/book/search')) {
          return {
            status: 200,
            url: req.url,
            headers: {},
            bodyText: JSON.stringify({
              success: 1,
              books: [
                {
                  id: 42,
                  hash: 'deadbeef',
                  title: 'Test: Book?',
                  author: 'Ada',
                  extension: 'epub',
                  cover: 'https://covers.cdn-zlib.sk/42.jpg',
                },
                {
                  id: 43,
                  hash: 'cafebabe',
                  title: 'Archive Book',
                  extension: 'fb2.zip',
                  cover: 'https://evil.example/tracker.jpg',
                },
                {
                  id: 44,
                  hash: '12345678',
                  title: 'Weird Ext',
                  extension: '../bad',
                  cover: 'http://covers.cdn-zlib.sk/insecure.jpg',
                },
              ],
              pagination: { next: 2, total_pages: 3 },
            }),
          };
        }
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({ success: 1, file: { downloadLink: '/dl/42' } }),
        };
      },
    },
  };

  const plugin = loadZlibPlugin(host);

  // Blank queries short-circuit without hitting the network.
  assert.deepEqual(await plugin.search({ query: '   ', page: 1 }), { items: [], hasNext: false });
  assert.equal(requests.length, 0);

  const loggedIn = await plugin.login({ email: 'reader@example.com', password: 'secret' });
  assert.deepEqual(loggedIn, { signedIn: true, label: 'reader@example.com' });
  assert.deepEqual(await plugin.account(), { signedIn: true, label: 'reader@example.com' });

  const page = await plugin.search({ query: 'test', page: 1 });
  assert.equal(page.hasNext, true);
  assert.equal(page.totalPages, 3);
  assert.equal(page.items[0].externalId, '42:deadbeef');
  assert.equal(page.items[0].coverUrl, 'https://covers.cdn-zlib.sk/42.jpg');
  // Untrusted and non-HTTPS cover URLs are stripped.
  assert.equal(page.items[1].coverUrl, undefined);
  assert.equal(page.items[2].coverUrl, undefined);

  const dl = await plugin.resolveDownload({ externalId: page.items[0].externalId, item: page.items[0] });
  assert.deepEqual(dl, {
    ok: true,
    url: 'https://1lib.sk/dl/42',
    fileName: 'Test  Book.epub',
    format: 'epub',
  });

  const fb2Dl = await plugin.resolveDownload({ externalId: page.items[1].externalId, item: page.items[1] });
  assert.equal(fb2Dl.fileName, 'Archive Book.fb2.zip');
  const weirdDl = await plugin.resolveDownload({ externalId: page.items[2].externalId, item: page.items[2] });
  assert.equal(weirdDl.fileName, 'Weird Ext.bin');

  await plugin.logout();
  assert.equal(cookiesCleared, true);
  assert.deepEqual(await plugin.account(), { signedIn: false });
  assert.equal(requests[1].url, 'https://1lib.sk/eapi/book/search');
  assert.equal(requests[1].redirect, 'deny');
});

test('reference plip-source-zlib maps HTTP and payload failure codes cleanly', async () => {
  let response = { status: 401, url: 'https://z-library.sk/', headers: {}, bodyText: '{}' };
  const plugin = loadZlibPlugin({
    storage: { get: async () => null },
    auth: {
      getSession: async () => ({ signedIn: false }),
      saveSession: async () => {},
      clearSession: async () => {},
      clearCookies: async () => {},
    },
    http: { fetch: async () => response },
  });

  assert.deepEqual(await plugin.resolveDownload({ item: { raw: {} } }), {
    ok: false,
    errorCode: 'file_unavailable',
  });

  const item = { title: 'Book', ext: 'epub', raw: { id: 1, hash: 'abc' } };
  assert.deepEqual(await plugin.resolveDownload({ item }), { ok: false, errorCode: 'auth_required' });

  response = { status: 429, url: 'https://z-library.sk/', headers: {}, bodyText: '' };
  assert.deepEqual(await plugin.resolveDownload({ item }), { ok: false, errorCode: 'rate_limited' });
  await assert.rejects(() => plugin.search({ query: 'dune' }), /rate_limited/);

  response = { status: 200, url: 'https://z-library.sk/', headers: {}, bodyText: 'not-json' };
  assert.deepEqual(await plugin.resolveDownload({ item }), { ok: false, errorCode: 'invalid_response' });
  await assert.rejects(() => plugin.search({ query: 'dune' }), /invalid_response/);

  await assert.rejects(() => plugin.login({ email: '', password: 'secret' }), /auth_required/);
  response = { status: 200, url: 'https://z-library.sk/', headers: {}, bodyText: JSON.stringify({ success: 0 }) };
  await assert.rejects(() => plugin.login({ email: 'a@b.c', password: 'wrong' }), /auth_required/);
});
