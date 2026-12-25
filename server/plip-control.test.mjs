import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPlipControl } from './plip-control.mjs';

const password = 'test-only-configured-admin-password';
const origin = 'https://plip.example.org';
const adminAuth = 'Basic ' + Buffer.from('plip-admin:' + password).toString('base64');

async function start(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'plip-control-test-'));
  const handler = createPlipControl({ origin, directory, adminPassword: password, identityKey: 'test-only-account-key-with-enough-bytes', ...options });
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    handler.close();
    rmSync(directory, { recursive: true });
  });
  return (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options);
}

test('the website links to the reader and serves its assets under /app without exposing other files', async t => {
  const readerDirectory = mkdtempSync(join(tmpdir(), 'plip-reader-test-'));
  t.after(() => rmSync(readerDirectory, { recursive: true }));
  mkdirSync(join(readerDirectory, 'assets'));
  writeFileSync(join(readerDirectory, 'index.html'), '<title>Plip</title>');
  writeFileSync(join(readerDirectory, 'assets', 'app-test.js'), 'export {};');
  writeFileSync(join(readerDirectory, '.env'), 'test-only secret');
  const request = await start(t, { readerDirectory });

  assert.match(await (await request('/')).text(), /href="\/app\/">网页版/);
  assert.equal((await request('/app', { redirect: 'manual' })).headers.get('location'), '/app/');
  assert.equal(await (await request('/app/')).text(), '<title>Plip</title>');
  const script = await request('/app/assets/app-test.js');
  assert.match(script.headers.get('content-type'), /javascript/);
  assert.match(script.headers.get('cache-control'), /immutable/);
  assert.equal(await script.text(), 'export {};');
  assert.equal((await request('/app/.env')).status, 404);
  assert.equal((await request('/app/api/zlib/account')).status, 404);

  // Compressible assets >= 1 KiB negotiate Brotli/Gzip with Vary and ETag 304 support.
  const largeBundle = 'export const payload = ' + JSON.stringify('plip-reader-'.repeat(200)) + ';\n';
  writeFileSync(join(readerDirectory, 'assets', 'bundle-large.js'), largeBundle);
  const brRes = await request('/app/assets/bundle-large.js', { headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers.get('content-encoding'), 'br');
  assert.equal(brRes.headers.get('vary'), 'Accept-Encoding');
  const etag = brRes.headers.get('etag');
  assert.ok(etag && etag.includes('-br'));
  assert.equal(await brRes.text(), largeBundle);
  const notModified = await request('/app/assets/bundle-large.js', {
    headers: { 'accept-encoding': 'br', 'if-none-match': etag },
  });
  assert.equal(notModified.status, 304);

  // PWA assets: webmanifest, webp screenshots/textures, and sw.js with no-cache & Service-Worker-Allowed.
  writeFileSync(join(readerDirectory, 'manifest.webmanifest'), '{"name":"Plip"}');
  writeFileSync(join(readerDirectory, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  writeFileSync(join(readerDirectory, 'pwa-screenshot-wide.webp'), Buffer.from('RIFF\0\0\0\0WEBP'));
  const manifestRes = await request('/app/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type') ?? '', /application\/manifest\+json/i);
  assert.equal(manifestRes.headers.get('cache-control'), 'no-cache');
  const swRes = await request('/app/sw.js');
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('content-type') ?? '', /javascript/i);
  assert.equal(swRes.headers.get('cache-control'), 'no-cache');
  assert.equal(swRes.headers.get('service-worker-allowed'), '/app/');
  const webpRes = await request('/app/pwa-screenshot-wide.webp');
  assert.equal(webpRes.status, 200);
  assert.equal(webpRes.headers.get('content-type'), 'image/webp');
});

test('only authenticated same-origin administrators can publish a desktop update', async t => {
  const request = await start(t);
  const manifest = {
    version: '1.0.2', notes: 'Release 1.0.2',
    downloads: { macos: 'https://github.com/pskishere/plip/releases/download/v1.0.2/Plip-1.0.2-mac-arm64.dmg' },
    platforms: { 'darwin-aarch64': { url: 'https://github.com/pskishere/plip/releases/download/v1.0.2/Plip-mac-aarch64.app.tar.gz', signature: 'c2lnbmF0dXJl' } },
  };
  const submit = (headers, value = manifest) => request('/admin/release', {
    method: 'POST', headers, redirect: 'manual', body: new URLSearchParams({ manifest: JSON.stringify(value) }),
  });
  assert.equal((await submit({ origin })).status, 401);
  assert.equal((await submit({ origin: 'https://example.net', authorization: adminAuth })).status, 403);
  const headers = { origin, authorization: adminAuth };
  assert.equal((await submit(headers, { ...manifest, platforms: { 'darwin-aarch64': { url: 'http://github.com/pskishere/plip/releases/download/v1.0.2/Plip-mac-aarch64.app.tar.gz' } } })).status, 400);
  assert.equal((await submit(headers)).status, 303);
  assert.equal((await (await request('/api/releases/latest')).json()).version, manifest.version);
  assert.equal((await (await request('/api/updates/darwin/aarch64/1.0.1')).json()).signature, 'c2lnbmF0dXJl');
  for (const path of ['darwin/aarch64/1.0.2', 'darwin/aarch64/1.2.0', 'windows/x86_64/1.0.1']) {
    assert.equal((await request('/api/updates/' + path)).status, 204);
  }
});

test('serves same-version updates only to older builds on the matching platform', async t => {
  const request = await start(t);
  const version = '1.0.2';
  const packageInfo = { url: 'https://github.com/pskishere/plip/releases/download/v1.0.2/Plip-mac-aarch64.app.tar.gz', signature: 'c2lnbmF0dXJl' };
  const publish = build => request('/admin/release', {
    method: 'POST', headers: { origin, authorization: adminAuth }, redirect: 'manual',
    body: new URLSearchParams({ manifest: JSON.stringify({
      version, platforms: { 'darwin-aarch64': { ...packageInfo, build } },
    }) }),
  });
  const update = (version, build, target = 'darwin/aarch64') => request(
    '/api/updates/' + target + '/' + version,
    { headers: build == null ? undefined : { 'x-plip-update-build': build } },
  );

  assert.equal((await publish('19')).status, 400);
  assert.equal((await publish(19)).status, 303);
  assert.equal((await (await update(version, '18')).json()).version, version + '+build.19');
  assert.equal((await (await update(version, '9')).json()).version, version + '+build.19');
  for (const build of [undefined, '0', '019', '19', '20']) {
    assert.equal((await update(version, build)).status, 204);
  }
  assert.equal((await update('1.0.3', '1')).status, 204);
  assert.equal((await update(version, '18', 'windows/x86_64')).status, 204);
  assert.equal((await (await update('1.0.1', '40')).json()).version, version + '+build.19');
  assert.equal((await (await update('1.0.1')).json()).version, version + '+build.19');
});

test('publishes Android APK metadata and retains it during matching download-page edits', async t => {
  const request = await start(t);
  const headers = { origin, authorization: adminAuth };
  const url = 'https://plip.ycheung.cn/downloads/Plip-1.0.2-android-arm64.apk';
  const sha256 = 'A3'.repeat(32);
  const android = { url, sha256, build: 2_100_000_000 };
  const manifest = { version: '1.0.2', downloads: { android: url } };
  const submit = fields => request('/admin/release', {
    method: 'POST', headers, redirect: 'manual', body: new URLSearchParams(fields),
  });
  const publish = value => submit({ manifest: JSON.stringify(value) });
  const latest = async () => (await request('/api/releases/latest')).json();

  assert.equal((await publish(manifest)).status, 303);
  assert.equal((await latest()).android, undefined);
  assert.equal((await publish({ ...manifest, android })).status, 303);
  const saved = { ...android, sha256: sha256.toLowerCase() };
  assert.deepEqual((await latest()).android, saved);

  for (const changes of [
    { url: url.replace('https:', 'http:') },
    { url: url.replace('plip.ycheung.cn', 'plip.ycheung.cn@example.org') },
    { url: url.replace('/downloads/', '/downloads/%2e%2e/') },
    { url: url + '?file=other.apk' },
    { url: url + '#apk' },
    { url: url + '\n' },
    { build: 0 },
    { build: 2_100_000_001 },
    { build: '42' },
    { sha256: 'G'.repeat(64) },
    { sha256: sha256.slice(1) },
  ]) {
    assert.equal((await publish({ ...manifest, android: { ...android, ...changes } })).status, 400);
  }
  assert.deepEqual((await latest()).android, saved);

  assert.equal((await submit({ version: manifest.version, android: url, notes: 'Edited release notes' })).status, 303);
  const edited = await latest();
  assert.equal(edited.notes, 'Edited release notes');
  assert.deepEqual(edited.android, saved);
  assert.equal((await publish({ ...manifest, android: null })).status, 303);
  assert.equal((await latest()).android, undefined);
  assert.equal((await publish({ ...manifest, android })).status, 303);
  assert.equal((await publish({ ...manifest, version: '1.0.3' })).status, 303);
  assert.equal((await latest()).android, undefined);
});

test('Google and Dropbox sign-in are disabled even when credentials are configured', async t => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const request = await start(t, {
    apple: { clientId: 'org.example.plip', teamId: 'test-team', keyId: 'test-key', privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) },
    google: { clientId: 'test-google', clientSecret: 'test-only' },
    dropbox: { clientId: 'test-dropbox' },
  });

  assert.deepEqual(await (await request('/api/auth/providers')).json(), { apple: true, google: false, dropbox: false });
  assert.equal((await request('/api/apple/start', { method: 'POST' })).status, 200);
  for (const provider of ['google', 'dropbox']) {
    for (const endpoint of ['start', 'status', 'callback']) {
      const response = await request('/api/' + provider + '/' + endpoint, {
        method: endpoint === 'callback' ? 'GET' : 'POST',
      });
      assert.equal(response.status, 503, provider + '/' + endpoint);
    }
  }
});

test('Google OAuth binds the callback and token to the initiating device and records each identity once', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clientId = 'fake-web.apps.googleusercontent.com';
  let authorization;
  const request = await start(t, {
    googleAndDropboxSignInEnabled: true,
    google: {
      clientId, clientSecret: 'test-provider-secret',
      fetchGoogle: async (url, options) => {
        if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
          return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'mock-google' }] });
        }
        assert.equal(url, 'https://oauth2.googleapis.com/token');
        assert.equal(options.body.get('redirect_uri'), origin + '/api/google/callback');
        const challenge = createHash('sha256').update(options.body.get('code_verifier')).digest('base64url');
        assert.equal(challenge, authorization.searchParams.get('code_challenge'));
        const token = [{ alg: 'RS256', kid: 'mock-google' }, {
          iss: 'https://accounts.google.com', sub: 'test-subject', aud: clientId,
          nonce: authorization.searchParams.get('nonce'), exp: Math.floor(Date.now() / 1000) + 60,
        }].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
        return Response.json({ id_token: token + '.' + sign('RSA-SHA256', Buffer.from(token), privateKey).toString('base64url') });
      },
    },
  });
  const attempt = async () => {
    const startResponse = await request('/api/google/start', { method: 'POST' });
    const { authorizationUrl, pollToken } = await startResponse.json();
    authorization = new URL(authorizationUrl);
    const state = authorization.searchParams.get('state');
    const callback = '/api/google/callback?' + new URLSearchParams({ state, code: 'test-code' });
    assert.equal((await request(callback)).status, 200);
    assert.equal((await request(callback)).status, 400);
    const poll = await request('/api/google/status', { method: 'POST', headers: { Authorization: 'Bearer ' + pollToken } });
    return poll.json();
  };
  const result = await attempt();
  assert.equal(result.status, 'complete');
  assert.match(result.accountId, /^[\w-]{43}$/);
  assert.equal((await attempt()).accountId, result.accountId);
  assert.equal((await request('/api/google/status', { method: 'POST' })).status, 404);
  assert.match(await (await request('/admin', { headers: { authorization: adminAuth } })).text(), /已配置 · 1 个账号/);
});

test('the landing page supports Accept-Language negotiation, explicit ?lang switching, and cookie persistence', async t => {
  const readerDirectory = mkdtempSync(join(tmpdir(), 'plip-reader-i18n-test-'));
  t.after(() => rmSync(readerDirectory, { recursive: true }));
  writeFileSync(join(readerDirectory, 'index.html'), '<title>Plip</title>');
  const request = await start(t, { readerDirectory });

  const enRes = await request('/', { headers: { 'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.5' } });
  const enHtml = await enRes.text();
  assert.match(enRes.headers.get('vary') ?? '', /Accept-Language/i);
  assert.match(enHtml, /<html lang="en">/);
  assert.match(enHtml, /href="\/app\/">Web App/);
  assert.match(enHtml, /Reader for ebooks, PDFs, and comics/);

  const jaHtml = await (await request('/', { headers: { 'accept-language': 'ja-JP,ja;q=0.9' } })).text();
  assert.match(jaHtml, /<html lang="ja">/);
  assert.match(jaHtml, /href="\/app\/">Web版/);

  const twHtml = await (await request('/', { headers: { 'accept-language': 'zh-HK,zh-TW;q=0.9' } })).text();
  assert.match(twHtml, /<html lang="zh-TW">/);
  assert.match(twHtml, /href="\/app\/">網頁版/);

  const explicitRes = await request('/?lang=en', { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } });
  const setCookie = explicitRes.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /plip_site_lang=en/);
  assert.match(await explicitRes.text(), /<html lang="en">/);

  const cookieHtml = await (await request('/', {
    headers: { 'accept-language': 'zh-CN', cookie: 'plip_site_lang=ja' },
  })).text();
  assert.match(cookieHtml, /<html lang="ja">/);
});

test('/yt-embed serves an HTTPS YouTube bridge with Referrer-Policy and validates video ids', async t => {
  const request = await start(t);
  assert.equal((await request('/yt-embed?v=invalid')).status, 400);
  const res = await request('/yt-embed?v=dQw4w9WgXcQ&bid=test123');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.doesNotMatch(res.headers.get('content-security-policy') ?? '', /frame-ancestors/i);
  assert.equal(res.headers.get('x-frame-options'), null);
  const html = await res.text();
  assert.match(html, /dQw4w9WgXcQ/);
  assert.match(html, /youtube\.com\/iframe_api/);
});
