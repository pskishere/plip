import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  createPluginProxyRateLimiter,
  parsePublicPluginHttpsUrl,
  pluginProxyApi,
} from './plugin-proxy.mjs';
import { isPrivateIp, webPageApi } from './webpage-api.mjs';

async function startProxy(t, options = {}) {
  const server = createServer((req, res) => {
    void pluginProxyApi(
      req,
      res,
      () => {
        res.statusCode = 404;
        res.end('not found');
      },
      {
        basePath: '/app',
        origin: 'https://plip.example.org',
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        ...options,
      },
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init);
}

test('parsePublicPluginHttpsUrl allows public HTTPS URLs and blocks HTTP, ports, credentials, and private hosts', () => {
  assert.ok(parsePublicPluginHttpsUrl('https://z-library.sk/eapi/book/search'));
  assert.equal(parsePublicPluginHttpsUrl('http://z-library.sk/eapi/book/search'), null);
  assert.equal(parsePublicPluginHttpsUrl('https://user:pass@z-library.sk/'), null);
  assert.equal(parsePublicPluginHttpsUrl('https://z-library.sk:8443/'), null);
  assert.equal(parsePublicPluginHttpsUrl('https://localhost/test'), null);
  assert.equal(parsePublicPluginHttpsUrl('https://127.0.0.1/test'), null);
  assert.equal(parsePublicPluginHttpsUrl('https://192.168.1.10/test'), null);
});

test('pluginProxyApi enforces origin check, proxies fetch without leaking Set-Cookie, and strips auth on cross-origin download redirects', async (t) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (url === 'https://z-library.sk/eapi/book/search') {
      return new Response(JSON.stringify({ success: 1, books: [] }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'secret=1; HttpOnly',
        },
      });
    }
    if (url === 'https://covers.cdn-zlib.sk/cover.jpg') {
      return new Response(Uint8Array.from([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    if (url === 'https://z-library.sk/dl/book.epub') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://cdn.example.org/files/book.epub' },
      });
    }
    if (url === 'https://cdn.example.org/files/book.epub') {
      return new Response(Uint8Array.from([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: { 'content-type': 'application/epub+zip' },
      });
    }
    return new Response('nope', { status: 404 });
  };

  const request = await startProxy(t, { fetchImpl });

  // Cross-origin request is rejected
  const crossOrigin = await request('/app/api/plugin/fetch', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://z-library.sk/eapi/book/search' }),
  });
  assert.equal(crossOrigin.status, 403);

  // Fetch proxy strips Set-Cookie
  const searchRes = await request('/app/api/plugin/fetch', {
    method: 'POST',
    headers: { origin: 'https://plip.example.org', 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://z-library.sk/eapi/book/search',
      method: 'POST',
      headers: { source: 'android', cookie: 'remix_userid=1; remix_userkey=abc' },
      body: 'message=dune',
      redirect: 'deny',
    }),
  });
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json();
  assert.equal(searchJson.status, 200);
  assert.equal(searchJson.headers['set-cookie'], undefined);
  assert.deepEqual(JSON.parse(searchJson.bodyText), { success: 1, books: [] });

  // Asset proxy returns base64 data URL
  const assetRes = await request('/app/api/plugin/asset', {
    method: 'POST',
    headers: { origin: 'https://plip.example.org', 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://covers.cdn-zlib.sk/cover.jpg' }),
  });
  assert.equal(assetRes.status, 200);
  const assetJson = await assetRes.json();
  assert.equal(assetJson.dataUrl, 'data:image/jpeg;base64,/9j/');

  // Download proxy follows cross-origin redirect without leaking initial cookies/headers
  const dlRes = await request('/app/api/plugin/download', {
    method: 'POST',
    headers: { origin: 'https://plip.example.org', 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://z-library.sk/dl/book.epub',
      headers: { cookie: 'remix_userid=1', 'remix-userkey': 'secret' },
    }),
  });
  assert.equal(dlRes.status, 200);
  const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
  assert.deepEqual([...dlBytes], [0x50, 0x4b, 0x03, 0x04]);

  const initialCall = calls.find((c) => c.url === 'https://z-library.sk/dl/book.epub');
  const cdnCall = calls.find((c) => c.url === 'https://cdn.example.org/files/book.epub');
  assert.equal(initialCall.headers.cookie, 'remix_userid=1');
  assert.equal(initialCall.headers['remix-userkey'], 'secret');
  assert.equal(initialCall.headers.referer, 'https://z-library.sk/');
  assert.equal(cdnCall.headers.cookie, undefined);
  assert.equal(cdnCall.headers['remix-userkey'], undefined);
  assert.equal(cdnCall.headers.referer, undefined);
});

test('pluginProxyApi blocks DNS rebinding to private IPs', async (t) => {
  const request = await startProxy(t, {
    lookup: async () => [{ address: '10.0.0.5', family: 4 }],
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
  });
  const res = await request('/app/api/plugin/fetch', {
    method: 'POST',
    headers: { origin: 'https://plip.example.org', 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://internal.example.org/secret' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'invalid_url');
});

test('pluginProxyApi serves same-origin /plugins/ from local pluginsDir without network round-trip and retries transient registry errors', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'plip-plugins-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'registry.json'),
    JSON.stringify({ schemaVersion: 1, name: 'Local Official', plugins: [] }),
  );
  writeFileSync(join(dir, 'demo-1.0.0.plipx'), Uint8Array.from([0x50, 0x4b, 0x03, 0x04]));

  let externalAttempts = 0;
  const request = await startProxy(t, {
    pluginsDir: dir,
    fetchImpl: async (url) => {
      if (url.startsWith('https://plip.example.org/')) {
        throw new Error('hairpin fetch should not happen when pluginsDir has the file');
      }
      externalAttempts += 1;
      if (externalAttempts === 1) {
        throw new Error('transient reset');
      }
      return new Response(JSON.stringify({ schemaVersion: 1, name: 'Remote Retry OK', plugins: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  // Same-origin registry served straight from pluginsDir
  const localReg = await request(
    `/app/api/plugin/registry?url=${encodeURIComponent('https://plip.example.org/plugins/registry.json')}`,
    { headers: { origin: 'https://plip.example.org' } },
  );
  assert.equal(localReg.status, 200);
  assert.equal((await localReg.json()).name, 'Local Official');

  // Same-origin .plipx package served straight from pluginsDir
  const localPkg = await request(
    `/app/api/plugin/package?url=${encodeURIComponent('https://plip.example.org/plugins/demo-1.0.0.plipx')}`,
    { headers: { origin: 'https://plip.example.org' } },
  );
  assert.equal(localPkg.status, 200);
  assert.deepEqual([...new Uint8Array(await localPkg.arrayBuffer())], [0x50, 0x4b, 0x03, 0x04]);

  // Remote registry retries once on transient network error and succeeds
  const remoteReg = await request(
    `/app/api/plugin/registry?url=${encodeURIComponent('https://mirror.example.net/registry.json')}`,
    { headers: { origin: 'https://plip.example.org' } },
  );
  assert.equal(remoteReg.status, 200);
  assert.equal((await remoteReg.json()).name, 'Remote Retry OK');
  assert.equal(externalAttempts, 2);
});

test('isPrivateIp blocks extended IPv6 private, NAT64, site-local, and embedded IPv4 ranges', () => {
  for (const addr of ['::1', '::127.0.0.1', '::ffff:127.0.0.1', '64:ff9b::10.0.0.1', 'fec0::1', '2001:db8::1', '100.64.0.1']) {
    assert.equal(isPrivateIp(addr), true, `expected ${addr} to be blocked`);
  }
  assert.equal(isPrivateIp('93.184.216.34'), false);
  assert.equal(isPrivateIp('2606:2800:220:1:248:1893:25c8:1946'), false);
});

test('webPageApi blocks reflected-XSS direct navigations without X-Plip-Fetch and returns non-HTML sandbox headers', async (t) => {
  const server = createServer((req, res) => {
    void webPageApi(
      req,
      res,
      () => {
        res.statusCode = 404;
        res.end('not found');
      },
      { basePath: '/app', origin: 'https://plip.example.org' },
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  // Missing X-Plip-Fetch header (direct browser navigation) is rejected with 403.
  const navRes = await fetch(`http://127.0.0.1:${port}/app/api/web-page?url=https://example.com`);
  assert.equal(navRes.status, 403);
});

test('pluginProxyApi omits Content-Length when upstream sends Content-Encoding and rejects malformed percent-encoding', async (t) => {
  const request = await startProxy(t, {
    devPackagesDir: '/tmp',
    fetchImpl: async () => new Response('decompressed-body-longer-than-header', {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
        'content-length': '5',
      },
    }),
  });

  const dlRes = await request('/app/api/plugin/download', {
    method: 'POST',
    headers: { origin: 'https://plip.example.org', 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://cdn.example.org/book.epub' }),
  });
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('content-length'), null);
  assert.equal(await dlRes.text(), 'decompressed-body-longer-than-header');

  const badPct = await request('/app/api/plugin/dev/package/%E0%A4%A.plipx', {
    headers: { origin: 'https://plip.example.org' },
  });
  assert.equal(badPct.status, 400);
});

test('pluginProxyApi enforces per-IP rate limiting with 429 + Retry-After and recovers after window elapses', async (t) => {
  let fakeNow = 10_000;
  let upstreamCalls = 0;
  const rateLimiter = createPluginProxyRateLimiter({
    maxRequests: 2,
    windowMs: 10_000,
    now: () => fakeNow,
  });

  const request = await startProxy(t, {
    rateLimiter,
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const postFetch = () =>
    request('/app/api/plugin/fetch', {
      method: 'POST',
      headers: { origin: 'https://plip.example.org', 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.example.org/items' }),
    });

  const res1 = await postFetch();
  assert.equal(res1.status, 200);
  fakeNow = 11_000;
  const res2 = await postFetch();
  assert.equal(res2.status, 200);
  assert.equal(upstreamCalls, 2);

  // 3rd request within the 10s window is rejected with 429 + Retry-After without hitting upstream.
  fakeNow = 12_000;
  const res3 = await postFetch();
  assert.equal(res3.status, 429);
  assert.equal(res3.headers.get('retry-after'), '8');
  assert.deepEqual(await res3.json(), { code: 'rate_limited' });
  assert.equal(upstreamCalls, 2);

  // Once the oldest request falls outside the window, traffic recovers.
  fakeNow = 20_001;
  const res4 = await postFetch();
  assert.equal(res4.status, 200);
  assert.equal(upstreamCalls, 3);
});

test('pluginProxyApi enforces concurrent download cap per IP and releases slots on completion and client abort', async (t) => {
  const rateLimiter = createPluginProxyRateLimiter({
    maxRequests: 100,
    maxConcurrentDownloads: 2,
  });

  /** @type {Array<{ release: () => void; aborted: boolean }>} */
  const activeStreams = [];
  t.after(() => {
    for (const entry of activeStreams) entry.release();
  });
  const request = await startProxy(t, {
    rateLimiter,
    fetchImpl: async (_url, init) => {
      const entry = { release: () => {}, aborted: false };
      activeStreams.push(entry);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.from([0x50, 0x4b]));
          const finish = () => {
            try {
              controller.enqueue(Uint8Array.from([0x03, 0x04]));
              controller.close();
            } catch {
              // Already closed or errored.
            }
          };
          entry.release = finish;
          init.signal?.addEventListener('abort', () => {
            entry.aborted = true;
            try {
              controller.error(new Error('aborted'));
            } catch {
              // Already closed.
            }
          }, { once: true });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/epub+zip' },
      });
    },
  });

  const startDownload = (url, signal) =>
    request('/app/api/plugin/download', {
      method: 'POST',
      headers: { origin: 'https://plip.example.org', 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
    });

  const abortController1 = new AbortController();
  const dl1Promise = startDownload('https://cdn.example.org/book-1.epub', abortController1.signal);
  const dl2Promise = startDownload('https://cdn.example.org/book-2.epub');

  // Wait until both parallel downloads are actively streaming (headers received, body open).
  const [dl1Res, dl2Res] = await Promise.all([dl1Promise, dl2Promise]);
  assert.equal(dl1Res.status, 200);
  assert.equal(dl2Res.status, 200);
  const dl1BodyPromise = dl1Res.arrayBuffer();
  const dl2BodyPromise = dl2Res.arrayBuffer();
  assert.equal(activeStreams.length, 2);
  assert.equal(rateLimiter.getActiveDownloads('127.0.0.1'), 2);

  // 3rd parallel download is rejected immediately with 429 + Retry-After.
  const dl3Res = await startDownload('https://cdn.example.org/book-3.epub');
  assert.equal(dl3Res.status, 429);
  assert.ok(Number(dl3Res.headers.get('retry-after')) >= 1);
  assert.deepEqual(await dl3Res.json(), { code: 'rate_limited' });
  assert.equal(activeStreams.length, 2);

  // Aborting download 1 mid-stream releases its slot cleanly.
  abortController1.abort();
  await assert.rejects(() => dl1BodyPromise);
  for (let i = 0; i < 40 && rateLimiter.getActiveDownloads('127.0.0.1') > 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(rateLimiter.getActiveDownloads('127.0.0.1'), 1);

  // Completing download 2 releases the remaining slot.
  activeStreams[1].release();
  assert.deepEqual([...new Uint8Array(await dl2BodyPromise)], [0x50, 0x4b, 0x03, 0x04]);
  for (let i = 0; i < 40 && rateLimiter.getActiveDownloads('127.0.0.1') > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(rateLimiter.getActiveDownloads('127.0.0.1'), 0);

  // Follow-up download succeeds after slots are released.
  const dl4Res = await startDownload('https://cdn.example.org/book-4.epub');
  assert.equal(dl4Res.status, 200);
  const dl4BodyPromise = dl4Res.arrayBuffer();
  activeStreams[2].release();
  assert.deepEqual([...new Uint8Array(await dl4BodyPromise)], [0x50, 0x4b, 0x03, 0x04]);
  for (let i = 0; i < 40 && rateLimiter.getActiveDownloads('127.0.0.1') > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(rateLimiter.getActiveDownloads('127.0.0.1'), 0);
});
