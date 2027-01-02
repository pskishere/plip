import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPlipControl } from './plip-control.mjs';
import { serializeJsonLd } from './plip-seo.mjs';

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
  const appIndexRes = await request('/app/');
  assert.equal(await appIndexRes.text(), '<title>Plip</title>');
  assert.match(appIndexRes.headers.get('link') ?? '', /<\/llms\.txt>; rel="alternate"; type="text\/plain"/);
  assert.match(appIndexRes.headers.get('link') ?? '', /<\/llms-full\.txt>; rel="alternate"; type="text\/plain"/);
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

test('web reader falls back to recent releases for hashed assets only while serving entry files strictly from current', async t => {
  const baseDir = mkdtempSync(join(tmpdir(), 'plip-releases-test-'));
  t.after(() => rmSync(baseDir, { recursive: true }));
  const oldRelease = join(baseDir, 'releases', '20261229T030000Z-11111111');
  const newRelease = join(baseDir, 'releases', '20261229T040000Z-22222222');
  mkdirSync(join(oldRelease, 'assets'), { recursive: true });
  mkdirSync(join(newRelease, 'assets'), { recursive: true });
  writeFileSync(join(oldRelease, 'index.html'), '<title>Old</title>');
  writeFileSync(join(oldRelease, 'old-only.json'), '{"stale":true}');
  writeFileSync(join(oldRelease, 'assets', 'ExternalBookSourcePage-OLDHASH.js'), 'export const v = "old";');
  writeFileSync(join(newRelease, 'index.html'), '<title>New</title>');
  writeFileSync(join(newRelease, 'assets', 'ExternalBookSourcePage-NEWHASH.js'), 'export const v = "new";');
  const currentLink = join(baseDir, 'current');
  symlinkSync('releases/20261229T040000Z-22222222', currentLink);

  const request = await start(t, { readerDirectory: currentLink });

  // Current entry and current hashed chunk come from the active release.
  assert.equal(await (await request('/app/')).text(), '<title>New</title>');
  const freshChunk = await request('/app/assets/ExternalBookSourcePage-NEWHASH.js');
  assert.equal(freshChunk.status, 200);
  assert.equal(await freshChunk.text(), 'export const v = "new";');

  // Previous release's hashed chunk still resolves seamlessly for already-open tabs.
  const staleChunk = await request('/app/assets/ExternalBookSourcePage-OLDHASH.js');
  assert.equal(staleChunk.status, 200);
  assert.match(staleChunk.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(await staleChunk.text(), 'export const v = "old";');

  // Non-assets files from older releases must never leak through fallback.
  assert.equal((await request('/app/old-only.json')).status, 404);
  assert.equal((await request('/app/assets/does-not-exist.js')).status, 404);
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

  const einkUrl = 'https://plip.ycheung.cn/downloads/Plip-1.0.2-android-eink.apk';
  const androidEink = { url: einkUrl, sha256: 'C5'.repeat(32), build: 1_000_148 };
  const einkManifest = { version: '1.0.2', downloads: { android: url, android_eink: einkUrl }, android, android_eink: androidEink };
  assert.equal((await publish(einkManifest)).status, 303);
  assert.deepEqual((await latest()).android_eink, { ...androidEink, sha256: 'c5'.repeat(32) });
  assert.equal((await submit({ version: '1.0.2', android: url, android_eink: einkUrl, notes: 'E-Ink release note' })).status, 303);
  assert.deepEqual((await latest()).android_eink, { ...androidEink, sha256: 'c5'.repeat(32) });
  const landingHtml = await (await request('/?lang=zh-CN')).text();
  assert.match(landingHtml, /Android 墨水屏/);
  const landingEnHtml = await (await request('/?lang=en')).text();
  assert.match(landingEnHtml, /Android E-Ink/);
});

test('Apple sign-in binds callback/token and records each identity once', async t => {
  const { privateKey: appleEcKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { privateKey: appleRsaPriv, publicKey: appleRsaPub } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clientId = 'org.example.plip';
  let authorization;
  const request = await start(t, {
    apple: {
      clientId,
      teamId: 'test-team',
      keyId: 'test-key',
      privateKey: appleEcKey.export({ format: 'pem', type: 'pkcs8' }),
      fetchApple: async (url, options) => {
        if (url === 'https://appleid.apple.com/auth/keys') {
          return Response.json({ keys: [{ ...appleRsaPub.export({ format: 'jwk' }), kid: 'mock-apple' }] });
        }
        assert.equal(url, 'https://appleid.apple.com/auth/token');
        assert.equal(options.body.get('redirect_uri'), origin + '/api/apple/callback');
        const token = [{ alg: 'RS256', kid: 'mock-apple' }, {
          iss: 'https://appleid.apple.com', sub: 'apple-test-subject', aud: clientId,
          nonce: authorization.searchParams.get('nonce'), exp: Math.floor(Date.now() / 1000) + 60,
        }].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
        return Response.json({ id_token: token + '.' + sign('RSA-SHA256', Buffer.from(token), appleRsaPriv).toString('base64url') });
      },
    },
  });

  assert.deepEqual(await (await request('/api/auth/providers')).json(), { apple: true });

  const attempt = async () => {
    const startResponse = await request('/api/apple/start', { method: 'POST' });
    assert.equal(startResponse.status, 200);
    const { authorizationUrl, pollToken } = await startResponse.json();
    authorization = new URL(authorizationUrl);
    const state = authorization.searchParams.get('state');
    const body = new URLSearchParams({ state, code: 'test-code' }).toString();
    const callbackOpts = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body };
    assert.equal((await request('/api/apple/callback', callbackOpts)).status, 200);
    assert.equal((await request('/api/apple/callback', callbackOpts)).status, 400);
    const poll = await request('/api/apple/status', { method: 'POST', headers: { Authorization: 'Bearer ' + pollToken } });
    return poll.json();
  };
  const result = await attempt();
  assert.equal(result.status, 'complete');
  assert.match(result.accountId, /^[\w-]{43}$/);
  assert.equal((await attempt()).accountId, result.accountId);
  assert.equal((await request('/api/apple/status', { method: 'POST' })).status, 404);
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
  assert.match(enHtml, /href="\/plugins\/">Plugins/);
  assert.doesNotMatch(enHtml, /docs\/plugin-development\/README\.md/);
  assert.match(enHtml, /Reader for ebooks, PDFs, and comics/);

  const jaHtml = await (await request('/', { headers: { 'accept-language': 'ja-JP,ja;q=0.9' } })).text();
  assert.match(jaHtml, /<html lang="ja">/);
  assert.match(jaHtml, /href="\/app\/">Web版/);
  assert.match(jaHtml, /href="\/plugins\/">プラグイン/);
  assert.doesNotMatch(jaHtml, /docs\/plugin-development\/README\.md/);

  const twHtml = await (await request('/', { headers: { 'accept-language': 'zh-HK,zh-TW;q=0.9' } })).text();
  assert.match(twHtml, /<html lang="zh-TW">/);
  assert.match(twHtml, /href="\/app\/">網頁版/);
  assert.match(twHtml, /href="\/plugins\/">外掛/);
  assert.doesNotMatch(twHtml, /docs\/plugin-development\/README\.md/);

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

test('/privacy discloses cloud sync data scope, user-owned WebDAV storage, and deletion propagation', async t => {
  const request = await start(t);
  for (const path of ['/privacy', '/privacy/']) {
    const res = await request(path);
    assert.equal(res.status, 200);
    const html = await res.text();
    // Chinese disclosure: synced data scope, private exclusion, user-owned WebDAV destination, deletion propagation.
    assert.match(html, /云盘同步（WebDAV）/);
    assert.match(html, /公开书籍（含原版 PDF）/);
    assert.match(html, /阅读进度/);
    assert.match(html, /书签/);
    assert.match(html, /划线批注与笔记/);
    assert.match(html, /译文/);
    assert.match(html, /桌面任务/);
    assert.match(html, /AI 对话记录/);
    assert.match(html, /私密的书籍不会上传/);
    assert.match(html, /自行配置的 WebDAV 云盘/);
    assert.match(html, /传播到其他已连接设备/);
    // English disclosure: synced data scope, private exclusion, user-owned WebDAV destination, deletion propagation.
    assert.match(html, /Cloud Sync \(WebDAV\)/);
    assert.match(html, /non-private books \(including original PDFs\)/);
    assert.match(html, /reading progress, bookmarks, annotations and notes, translations, desktop tasks, and AI conversations/);
    assert.match(html, /private books are excluded/i);
    assert.match(html, /your own configured WebDAV cloud storage/i);
    assert.match(html, /propagates those deletions across all synced devices/i);
  }
});

test('/app/api/webdav is mounted with readerDirectory and enforces same-origin and public-host guards', async t => {
  const readerDirectory = mkdtempSync(join(tmpdir(), 'plip-reader-webdav-'));
  t.after(() => rmSync(readerDirectory, { recursive: true }));
  writeFileSync(join(readerDirectory, 'index.html'), '<title>Plip</title>');
  const request = await start(t, { readerDirectory });

  const forbidden = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PROPFIND',
      'x-plip-webdav-url': 'https://dav.example.com:5006/home/Plip/',
    },
  });
  assert.equal(forbidden.status, 403);

  const privateHost = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin,
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PROPFIND',
      'x-plip-webdav-url': 'http://192.168.1.50:5244/dav',
    },
  });
  assert.equal(privateHost.status, 400);
  assert.equal(privateHost.headers.get('x-plip-webdav-error'), 'webdav_private_host');

  const forbiddenSearch = await request('/app/api/web-search', {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      'x-plip-fetch': '1',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query: 'test' }),
  });
  assert.equal(forbiddenSearch.status, 403);

  const missingSearchHeader = await request('/app/api/web-search', {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query: 'test' }),
  });
  assert.equal(missingSearchHeader.status, 403);
});

function webpDimensions(buf) {
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP');
  const chunk = buf.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8 ') {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return {
      width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
      height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
    };
  }
  throw new Error(`Unsupported WebP chunk: ${chunk}`);
}

test('the landing page serves all 16 WebP screenshots (zh + en) with matching HTML, PWA manifest, and deploy script parity', async t => {
  const readerDirectory = mkdtempSync(join(tmpdir(), 'plip-reader-site-assets-'));
  t.after(() => rmSync(readerDirectory, { recursive: true }));
  writeFileSync(join(readerDirectory, 'index.html'), '<title>Plip</title>');
  const request = await start(t, { readerDirectory });

  const zhScreenshots = [
    { name: 'plip-library.webp', width: 1600, height: 1000 },
    { name: 'plip-library-mobile.webp', width: 780, height: 1696 },
    { name: 'plip-reading.webp', width: 1280, height: 800 },
    { name: 'plip-translation.webp', width: 1280, height: 800 },
    { name: 'plip-notes.webp', width: 1280, height: 800 },
    { name: 'plip-ai.webp', width: 1280, height: 800 },
    { name: 'plip-plugins.webp', width: 1280, height: 800 },
    { name: 'plip-sync.webp', width: 1280, height: 800 },
  ];
  const enScreenshots = [
    { name: 'plip-library-en.webp', width: 1600, height: 1000 },
    { name: 'plip-library-mobile-en.webp', width: 780, height: 1696 },
    { name: 'plip-reading-en.webp', width: 1280, height: 800 },
    { name: 'plip-translation-en.webp', width: 1280, height: 800 },
    { name: 'plip-notes-en.webp', width: 1280, height: 800 },
    { name: 'plip-ai-en.webp', width: 1280, height: 800 },
    { name: 'plip-plugins-en.webp', width: 1280, height: 800 },
    { name: 'plip-sync-en.webp', width: 1280, height: 800 },
  ];

  const zhHtml = await (await request('/?lang=zh-CN')).text();
  const enHtml = await (await request('/?lang=en')).text();
  const deployScript = readFileSync(new URL('../scripts/deploy-plip-web.sh', import.meta.url), 'utf8');

  for (const [html, list] of [[zhHtml, zhScreenshots], [enHtml, enScreenshots]]) {
    assert.match(html, /href="\/plip-site\.css\?v=[0-9a-f]{8}"/, 'cache-busted stylesheet URL');
    for (const { name, width, height } of list) {
      const headRes = await request('/' + name, { method: 'HEAD' });
      assert.equal(headRes.status, 200, `HEAD /${name}`);
      assert.equal(headRes.headers.get('content-type'), 'image/webp');
      assert.match(headRes.headers.get('cache-control') ?? '', /max-age=3600/);

      const getRes = await request('/' + name);
      assert.equal(getRes.status, 200, `GET /${name}`);
      const bytes = Buffer.from(await getRes.arrayBuffer());
      assert.deepEqual(webpDimensions(bytes), { width, height }, `WebP dimensions for ${name}`);

      assert.match(html, new RegExp(`/${name.replace('.', '\\.')}\\?v=[0-9a-f]{8}"[^>]*width="${width}"\\s+height="${height}"`), `HTML width/height for ${name}`);
      assert.match(deployScript, new RegExp(`server/${name.replace('.', '\\.')}`), `deploy tar includes ${name}`);
      assert.match(deployScript, new RegExp(`\\b${name.replace('.', '\\.')}\\b`), `deploy files list includes ${name}`);
    }
  }

  // Verify PWA screenshots and all 4 manifest sizes stay in exact lockstep.
  const wideBytes = readFileSync(new URL('../public/pwa-screenshot-wide.webp', import.meta.url));
  const narrowBytes = readFileSync(new URL('../public/pwa-screenshot-narrow.webp', import.meta.url));
  const wideDims = webpDimensions(wideBytes);
  const narrowDims = webpDimensions(narrowBytes);
  assert.deepEqual(wideDims, { width: 1600, height: 1000 });
  assert.deepEqual(narrowDims, { width: 780, height: 1696 });
  for (const file of ['manifest.webmanifest', 'manifest.en.webmanifest', 'manifest.ja.webmanifest', 'manifest.zh-TW.webmanifest']) {
    const manifest = JSON.parse(readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'));
    const bySrc = Object.fromEntries(manifest.screenshots.map(s => [s.src, s]));
    assert.equal(bySrc['./pwa-screenshot-wide.webp']?.sizes, `${wideDims.width}x${wideDims.height}`, file);
    assert.equal(bySrc['./pwa-screenshot-narrow.webp']?.sizes, `${narrowDims.width}x${narrowDims.height}`, file);
  }
});

test('the landing page renders 6 visual previews and 6 capability rows across all 4 locales', async t => {
  const readerDirectory = mkdtempSync(join(tmpdir(), 'plip-reader-capabilities-'));
  t.after(() => rmSync(readerDirectory, { recursive: true }));
  writeFileSync(join(readerDirectory, 'index.html'), '<title>Plip</title>');
  const request = await start(t, { readerDirectory });

  const localeChecks = [
    { lang: 'zh-CN', capHeading: /功能一览/, rowTitle: /格式与书库/ },
    { lang: 'zh-TW', capHeading: /功能一覽/, rowTitle: /格式與書庫/ },
    { lang: 'en', capHeading: /Capabilities/, rowTitle: /Formats &amp; Library/ },
    { lang: 'ja', capHeading: /機能一覧/, rowTitle: /形式と本棚/ },
  ];

  for (const check of localeChecks) {
    const html = await (await request(`/?lang=${check.lang}`)).text();
    assert.match(html, new RegExp(`<html lang="${check.lang}">`));
    assert.equal((html.match(/<figure>/g) ?? []).length, 6, `${check.lang} preview count`);
    assert.equal((html.match(/class="site-spec-row"/g) ?? []).length, 6, `${check.lang} capability count`);
    assert.equal((html.match(/class="site-faq-item"/g) ?? []).length, 6, `${check.lang} faq count`);
    assert.equal((html.match(/class="site-plugin-card"/g) ?? []).length, 4, `${check.lang} featured plugin cards`);
    assert.match(html, /href="\/plugins\/docs\/"/, `${check.lang} in-site plugin docs link`);
    assert.match(html, /href="\/plugins\/#source-official"/, `${check.lang} official plugin source link`);
    assert.match(html, /href="\/plugins\/#source-community"/, `${check.lang} community plugin source link`);
    assert.match(html, /href="\/plugins\/#plip\.youtube"/, `${check.lang} youtube plugin link`);
    assert.match(html, /href="\/plugins\/#plip\.zlib"/, `${check.lang} zlib plugin link`);
    assert.match(html, check.capHeading, `${check.lang} capability heading`);
    assert.match(html, check.rowTitle, `${check.lang} capability row`);
    assert.match(html, /href="\/privacy"/, `${check.lang} privacy link`);
    assert.match(html, /href="\/llms\.txt"/, `${check.lang} llms.txt link`);
    assert.match(html, /href="\/llms-full\.txt"/, `${check.lang} llms-full.txt link`);
    assert.doesNotMatch(html, /心智图|心智圖|mind maps|マインドマップ/i, `${check.lang} no stale mind-map mentions`);
    assert.doesNotMatch(html, /<footer\b/, `${check.lang} no footer`);
    assert.doesNotMatch(html, /docs\/plugin-development\/README\.md/, `${check.lang} no plugin docs link`);
  }
});

function extractJsonLdBlocks(html) {
  const blocks = [];
  const regex = /<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(regex)) {
    blocks.push(JSON.parse(match[1]));
  }
  return blocks;
}

test('serves /robots.txt, /sitemap.xml, /llms.txt, and /llms-full.txt with dynamic release metadata', async t => {
  const request = await start(t);

  // /robots.txt (GET + HEAD)
  const robotsHead = await request('/robots.txt', { method: 'HEAD' });
  assert.equal(robotsHead.status, 200);
  assert.equal(robotsHead.headers.get('content-type'), 'text/plain; charset=utf-8');
  const robots = await (await request('/robots.txt')).text();
  assert.match(robots, /^User-agent: \*/m);
  for (const bot of [
    'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User',
    'Claude-Web', 'anthropic-ai', 'PerplexityBot', 'Perplexity-User', 'Googlebot', 'Google-Extended',
    'Applebot', 'Applebot-Extended', 'Bingbot', 'DuckAssistBot', 'YouBot', 'MistralAI-User',
    'Meta-ExternalAgent', 'Amazonbot',
  ]) {
    assert.match(robots, new RegExp(`^User-agent: ${bot}$`, 'm'), `robots.txt allows ${bot}`);
  }
  assert.match(robots, /^Allow: \/$/m);
  assert.match(robots, /^Disallow: \/admin$/m);
  assert.match(robots, /^Disallow: \/api\/$/m);
  assert.match(robots, /^Disallow: \/yt-embed$/m);
  assert.match(robots, /^Disallow: \/healthz$/m);
  assert.match(robots, new RegExp(`^Sitemap: ${origin.replace('.', '\\.')}/sitemap\\.xml$`, 'm'));
  assert.match(robots, new RegExp(`${origin.replace('.', '\\.')}/llms\\.txt`));

  // /sitemap.xml
  const sitemapRes = await request('/sitemap.xml');
  assert.equal(sitemapRes.status, 200);
  assert.equal(sitemapRes.headers.get('content-type'), 'application/xml; charset=utf-8');
  const sitemap = await sitemapRes.text();
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(sitemap, /xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"/);
  assert.match(sitemap, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
  assert.match(sitemap, /xmlns:image="http:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1"/);
  assert.ok(sitemap.includes(`<image:loc>${origin}/plip-library.webp</image:loc>`));
  assert.ok(sitemap.includes(`<image:loc>${origin}/plip-library-en.webp</image:loc>`));
  assert.ok(sitemap.includes(`<image:loc>${origin}/plip-plugins.webp</image:loc>`));
  for (const path of [
    '/', '/?lang=zh-CN', '/?lang=zh-TW', '/?lang=en', '/?lang=ja', '/app/',
    '/plugins/', '/plugins/docs/', '/plugins/docs/manifest-and-security/',
    '/plugins/docs/source-plugins/', '/plugins/docs/testing-and-publishing/',
    '/privacy', '/llms.txt', '/llms-full.txt',
  ]) {
    assert.ok(sitemap.includes(`<loc>${origin}${path}</loc>`), `sitemap includes ${path}`);
  }
  for (const hreflang of ['zh-Hans', 'zh-Hant', 'en', 'ja', 'x-default']) {
    assert.match(sitemap, new RegExp(`hreflang="${hreflang}"`), `sitemap includes hreflang=${hreflang}`);
  }

  // /llms.txt (llmstxt.org spec)
  const llmsRes = await request('/llms.txt');
  assert.equal(llmsRes.status, 200);
  assert.equal(llmsRes.headers.get('content-type'), 'text/plain; charset=utf-8');
  const llms = await llmsRes.text();
  assert.match(llms, /^# Plip\n\n> /);
  for (const target of [
    `${origin}/`,
    `${origin}/app/`,
    `${origin}/plugins/`,
    `${origin}/plugins/docs/`,
    `${origin}/plugins/docs/manifest-and-security/`,
    `${origin}/plugins/docs/source-plugins/`,
    `${origin}/plugins/docs/testing-and-publishing/`,
    `${origin}/privacy`,
    `${origin}/llms-full.txt`,
    'https://x.com/ycheungc',
    'https://github.com/pskishere/plip',
    'https://github.com/pskishere/plip/blob/main/README.md',
    'https://github.com/pskishere/plip/blob/main/README.zh-CN.md',
    'https://github.com/pskishere/plip/blob/main/docs/faq.md',
    'https://github.com/pskishere/plip/blob/main/docs/plugin-development/README.md',
  ]) {
    assert.ok(llms.includes(target), `llms.txt links to ${target}`);
  }

  // /llms-full.txt default version fallback before any release is published
  const llmsFullRes = await request('/llms-full.txt');
  assert.equal(llmsFullRes.status, 200);
  assert.equal(llmsFullRes.headers.get('content-type'), 'text/plain; charset=utf-8');
  const llmsFullBefore = await llmsFullRes.text();
  assert.match(llmsFullBefore, /v1\.0\.2/);
  assert.match(llmsFullBefore, /Bergamot/);
  assert.match(llmsFullBefore, /llama\.cpp/);
  assert.match(llmsFullBefore, /sherpa-onnx/);
  assert.match(llmsFullBefore, /Ollama/);
  assert.match(llmsFullBefore, /FTS5/);
  assert.match(llmsFullBefore, /Private Shelf/);
  assert.match(llmsFullBefore, /WebDAV/);
  assert.match(llmsFullBefore, /Ed25519/);
  assert.match(llmsFullBefore, /plip-backup-v1/);
  assert.match(llmsFullBefore, /Android E-Ink/);
  assert.match(llmsFullBefore, /English phonics/i);
  assert.match(llmsFullBefore, /Chrome Extension/);
  assert.match(llmsFullBefore, /## Quick Facts/);
  assert.match(llmsFullBefore, /Compared to Apple Books/);
  assert.match(llmsFullBefore, /Compared to Calibre/);
  assert.match(llmsFullBefore, /Compared to KOReader/);
  assert.match(llmsFullBefore, /Compared to Readwise Reader/);
  assert.match(llmsFullBefore, /https:\/\/x\.com\/ycheungc/);

  // Publish a release and verify sitemap.xml, llms.txt, and llms-full.txt reflect it dynamically.
  const publishRes = await request('/admin/release', {
    method: 'POST',
    headers: { origin, authorization: adminAuth },
    redirect: 'manual',
    body: new URLSearchParams({
      manifest: JSON.stringify({
        version: '1.2.3',
        pub_date: '2026-12-29T08:00:00Z',
        notes: 'Improved OCR and WebDAV sync.',
        downloads: { macos: 'https://github.com/pskishere/plip/releases/download/v1.2.3/Plip-1.2.3-mac-arm64.dmg' },
      }),
    }),
  });
  assert.equal(publishRes.status, 303);

  const sitemapAfter = await (await request('/sitemap.xml')).text();
  assert.ok(sitemapAfter.includes('<lastmod>2026-12-29</lastmod>'));
  const llmsAfter = await (await request('/llms.txt')).text();
  assert.match(llmsAfter, /v1\.2\.3 \(2026-12-29\)/);
  const llmsFullAfter = await (await request('/llms-full.txt')).text();
  assert.match(llmsFullAfter, /v1\.2\.3 \(published 2026-12-29\)/);
  assert.match(llmsFullAfter, /Plip-1\.2\.3-mac-arm64\.dmg/);
  assert.match(llmsFullAfter, /Improved OCR and WebDAV sync\./);
});

test('landing page and /privacy emit valid canonical, Open Graph, Twitter, JSON-LD, and matching FAQ', async t => {
  const request = await start(t);

  // Publish a release so SoftwareApplication.softwareVersion & downloadUrl reflect live metadata.
  await request('/admin/release', {
    method: 'POST',
    headers: { origin, authorization: adminAuth },
    redirect: 'manual',
    body: new URLSearchParams({
      manifest: JSON.stringify({
        version: '1.1.0',
        pub_date: '2026-12-29T00:00:00Z',
        downloads: { macos: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-mac-arm64.dmg' },
      }),
    }),
  });

  // Default / canonicalizes to `${origin}/` even with Accept-Language or tracking params.
  const defaultRes = await request('/?utm_source=search', { headers: { 'accept-language': 'en-US,en;q=0.9' } });
  assert.equal(defaultRes.headers.get('content-language'), 'en');
  assert.match(defaultRes.headers.get('cache-control') ?? '', /public, max-age=60/);
  assert.match(defaultRes.headers.get('link') ?? '', new RegExp(`<${origin.replace('.', '\\.')}/llms\\.txt>; rel="alternate"; type="text/plain"`));
  assert.match(defaultRes.headers.get('link') ?? '', new RegExp(`<${origin.replace('.', '\\.')}/llms-full\\.txt>; rel="alternate"; type="text/plain"`));
  const defaultHtml = await defaultRes.text();
  assert.ok(defaultHtml.includes('<meta name="viewport" content="width=device-width,initial-scale=1">'));
  assert.ok(defaultHtml.includes(`<link rel="canonical" href="${origin}/">`));
  assert.ok(defaultHtml.includes('<link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt">'));
  assert.ok(defaultHtml.includes('<link rel="alternate" type="text/plain" href="/llms-full.txt" title="LLMs-Full.txt">'));
  assert.ok(defaultHtml.includes(`<meta property="og:url" content="${origin}/">`));
  assert.ok(defaultHtml.includes('<meta property="og:locale" content="en_US">'));
  assert.ok(defaultHtml.includes(`<meta property="og:image" content="${origin}/plip-library-en.webp">`));
  assert.ok(defaultHtml.includes('<meta property="og:image:type" content="image/webp">'));
  assert.ok(defaultHtml.includes('<meta name="twitter:card" content="summary_large_image">'));
  assert.ok(defaultHtml.includes('<meta name="twitter:site" content="@ycheungc">'));
  assert.ok(defaultHtml.includes('<meta name="twitter:creator" content="@ycheungc">'));
  assert.ok(defaultHtml.includes(`<meta name="twitter:image" content="${origin}/plip-library-en.webp">`));

  // HEAD / returns 200 with headers and empty body.
  const headLanding = await request('/', { method: 'HEAD', headers: { 'accept-language': 'en' } });
  assert.equal(headLanding.status, 200);
  assert.equal(headLanding.headers.get('content-language'), 'en');
  assert.equal(await headLanding.text(), '');

  // Explicit ?lang=en-US normalizes canonical to `${origin}/?lang=en` and keeps Set-Cookie response uncached.
  const normalizedLangRes = await request('/?lang=en-US');
  assert.equal(normalizedLangRes.headers.get('cache-control'), 'private, no-store');
  const normalizedLangHtml = await normalizedLangRes.text();
  assert.ok(normalizedLangHtml.includes(`<link rel="canonical" href="${origin}/?lang=en">`));

  // Verify all 4 locales emit valid JSON-LD (@graph: WebSite, SoftwareApplication, FAQPage) matching visible FAQ
  // and that every referenced local image/screenshot/logo URL resolves to HTTP 200.
  for (const [lang, expectedOgLocale, expectedImg] of [
    ['zh-CN', 'zh_CN', '/plip-library.webp'],
    ['zh-TW', 'zh_TW', '/plip-library.webp'],
    ['en', 'en_US', '/plip-library-en.webp'],
    ['ja', 'ja_JP', '/plip-library-en.webp'],
  ]) {
    const html = await (await request(`/?lang=${lang}`)).text();
    assert.ok(html.includes(`<link rel="canonical" href="${origin}/?lang=${lang}">`), `${lang} canonical`);
    assert.ok(html.includes(`<meta property="og:locale" content="${expectedOgLocale}">`), `${lang} og:locale`);
    assert.ok(html.includes(`<meta property="og:image" content="${origin}${expectedImg}">`), `${lang} og:image`);

    const blocks = extractJsonLdBlocks(html);
    assert.equal(blocks.length, 1, `${lang} JSON-LD block count`);
    const doc = blocks[0];
    assert.equal(doc['@context'], 'https://schema.org');
    assert.ok(Array.isArray(doc['@graph']));
    const organization = doc['@graph'].find(node => node['@type'] === 'Organization');
    const website = doc['@graph'].find(node => node['@type'] === 'WebSite');
    const webpage = doc['@graph'].find(node => node['@type'] === 'WebPage');
    const software = doc['@graph'].find(node => node['@type'] === 'SoftwareApplication');
    const faq = doc['@graph'].find(node => node['@type'] === 'FAQPage');
    assert.ok(organization && website && webpage && software && faq, `${lang} graph entities`);
    assert.ok(organization.sameAs.includes('https://x.com/ycheungc'), `${lang} organization sameAs X`);
    assert.equal(webpage.speakable['@type'], 'SpeakableSpecification');
    assert.equal(webpage.breadcrumb['@type'], 'BreadcrumbList');
    assert.equal(website.url, `${origin}/`);
    assert.equal(software.name, 'Plip');
    assert.match(software.operatingSystem, /Android E-Ink/);
    assert.ok(typeof software.keywords === 'string' && software.keywords.length > 0, `${lang} software keywords`);
    assert.equal(software.softwareVersion, '1.1.0');
    assert.equal(software.offers.price, '0');
    assert.equal(software.installUrl, `${origin}/app/`);
    assert.equal(software.downloadUrl, 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-mac-arm64.dmg');
    assert.equal(software.softwareHelp.url, `${origin}/llms-full.txt`);
    assert.ok(software.sameAs.includes('https://github.com/pskishere/plip'));
    assert.ok(software.sameAs.includes('https://x.com/ycheungc'));
    assert.equal(software.featureList.length, 6);
    assert.equal(faq.mainEntity.length, 6);

    // Every visible FAQ question & answer must appear in the HTML and match FAQPage JSON-LD.
    for (const qa of faq.mainEntity) {
      assert.equal(qa['@type'], 'Question');
      assert.equal(qa.acceptedAnswer['@type'], 'Answer');
      assert.ok(html.includes(qa.name), `${lang} visible FAQ question`);
      assert.ok(html.includes(qa.acceptedAnswer.text), `${lang} visible FAQ answer`);
    }

    // Every referenced local image URL resolves to HTTP 200.
    const assetUrls = [software.image, software.publisher.logo, ...software.screenshot];
    for (const fullUrl of assetUrls) {
      const pathname = new URL(fullUrl).pathname;
      const assetRes = await request(pathname, { method: 'HEAD' });
      assert.equal(assetRes.status, 200, `${lang} asset ${pathname}`);
    }
  }

  // Verify JSON-LD escaping prevents </script> injection while staying valid JSON.
  const escaped = serializeJsonLd({ text: '</script><script>alert(1)</script>' });
  assert.doesNotMatch(escaped, /<\/script>/i);
  assert.equal(JSON.parse(escaped).text, '</script><script>alert(1)</script>');

  // Verify /privacy SEO metadata, HTTP headers, & WebPage JSON-LD.
  const privacyRes = await request('/privacy');
  assert.equal(privacyRes.headers.get('content-language'), 'zh-CN, en');
  assert.match(privacyRes.headers.get('cache-control') ?? '', /public, max-age=300/);
  assert.match(privacyRes.headers.get('link') ?? '', new RegExp(`<${origin.replace('.', '\\.')}/llms\\.txt>; rel="alternate"; type="text/plain"`));
  const privacyHtml = await privacyRes.text();
  assert.ok(privacyHtml.includes(`<link rel="canonical" href="${origin}/privacy">`));
  assert.ok(privacyHtml.includes('<meta name="description"'));
  assert.ok(privacyHtml.includes('<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">'));
  assert.ok(privacyHtml.includes(`<meta property="og:url" content="${origin}/privacy">`));
  assert.ok(privacyHtml.includes('<meta property="og:image:type" content="image/webp">'));
  assert.ok(privacyHtml.includes('<meta name="twitter:creator" content="@ycheungc">'));
  assert.ok(privacyHtml.includes('<link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt">'));
  assert.ok(privacyHtml.includes('<link rel="alternate" type="text/plain" href="/llms-full.txt" title="LLMs-Full.txt">'));
  assert.ok(privacyHtml.includes('<article lang="en">'));
  const privacyJsonLd = extractJsonLdBlocks(privacyHtml);
  assert.equal(privacyJsonLd.length, 1);
  assert.equal(privacyJsonLd[0]['@context'], 'https://schema.org');
  assert.equal(privacyJsonLd[0]['@type'], 'WebPage');
  assert.equal(privacyJsonLd[0].url, `${origin}/privacy`);
  assert.equal(privacyJsonLd[0].breadcrumb['@type'], 'BreadcrumbList');
  assert.equal(privacyJsonLd[0].breadcrumb.itemListElement.length, 2);
});

test('emits X-Robots-Tag: noindex, nofollow on /admin and /api/* and syncs plip-seo.mjs in deploy script', async t => {
  const readerDirectory = mkdtempSync(join(tmpdir(), 'plip-reader-robots-'));
  t.after(() => rmSync(readerDirectory, { recursive: true }));
  writeFileSync(join(readerDirectory, 'index.html'), '<title>Plip</title>');
  const request = await start(t, { readerDirectory });

  const checks = [
    await request('/admin'),
    await request('/admin', { headers: { authorization: adminAuth } }),
    await request('/api/releases/latest'),
    await request('/api/auth/providers'),
    await request('/api/updates/darwin/aarch64/1.0.0'),
    await request('/app/api/webdav', { method: 'POST', headers: { origin: 'https://evil.example' } }),
    await request('/yt-embed?v=dQw4w9WgXcQ'),
    await request('/healthz'),
  ];
  for (const res of checks) {
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // Public crawlable pages must not emit X-Robots-Tag: noindex.
  for (const path of ['/', '/privacy', '/robots.txt', '/sitemap.xml', '/llms.txt', '/llms-full.txt']) {
    const res = await request(path);
    assert.equal(res.headers.get('x-robots-tag'), null, `${path} should remain indexable`);
  }

  // Deploy script must sync server/plip-seo.mjs in both tar and remote files list.
  const deployScript = readFileSync(new URL('../scripts/deploy-plip-web.sh', import.meta.url), 'utf8');
  assert.match(deployScript, /server\/plip-seo\.mjs/);
  assert.match(deployScript, /\bplip-seo\.mjs\b/);
});
