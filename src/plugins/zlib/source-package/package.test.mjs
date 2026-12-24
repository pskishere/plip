import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateSourceManifest, resolvePluginText } from '../../../core/plugins/sourceProtocol.ts';

test('reference plip-source-zlib manifest validates and covers all shared mirrors', () => {
  const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  const sharedSites = JSON.parse(readFileSync(new URL('../../../../shared/zlib-sites.json', import.meta.url), 'utf8'));

  const validation = validateSourceManifest(manifest);
  assert.equal(validation.ok, true);
  assert.deepEqual(manifest.domains, sharedSites);
  assert.deepEqual(manifest.assetDomains, ['*.cdn-zlib.sk']);
  assert.equal(resolvePluginText('email', 'zh-CN', manifest.locales), '邮箱');
  assert.equal(resolvePluginText('email', 'ja', manifest.locales), 'Email');
});

test('reference plip-source-zlib adapter executes search and resolveDownload through host RPC', async () => {
  const code = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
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
              books: [{
                id: 42,
                hash: 'deadbeef',
                title: 'Test: Book?',
                author: 'Ada',
                extension: 'epub',
                cover: 'https://covers.cdn-zlib.sk/42.jpg',
              }],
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

  const mod = { exports: {} };
  const plugin = new Function('host', 'module', 'exports', `${code}\nreturn module.exports;`)(host, mod, mod.exports);

  const loggedIn = await plugin.login({ email: 'reader@example.com', password: 'secret' });
  assert.deepEqual(loggedIn, { signedIn: true, label: 'reader@example.com' });
  assert.deepEqual(await plugin.account(), { signedIn: true, label: 'reader@example.com' });

  const page = await plugin.search({ query: 'test', page: 1 });
  assert.equal(page.hasNext, true);
  assert.equal(page.totalPages, 3);
  assert.equal(page.items[0].externalId, '42:deadbeef');
  assert.equal(page.items[0].coverUrl, 'https://covers.cdn-zlib.sk/42.jpg');

  const dl = await plugin.resolveDownload({ externalId: page.items[0].externalId, item: page.items[0] });
  assert.deepEqual(dl, {
    ok: true,
    url: 'https://1lib.sk/dl/42',
    fileName: 'Test  Book.epub',
    format: 'epub',
  });
  await plugin.logout();
  assert.equal(cookiesCleared, true);
  assert.deepEqual(await plugin.account(), { signedIn: false });
  assert.equal(requests[1].url, 'https://1lib.sk/eapi/book/search');
  assert.equal(requests[1].redirect, 'deny');
});
