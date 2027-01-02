import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  clearWebDavProxyCaches,
  parseWebDavTargetUrl,
  webdavProxyApi,
} from './webdav-proxy.mjs';

async function startProxyServer(t, options = {}) {
  const server = createServer((req, res) => {
    void webdavProxyApi(
      req,
      res,
      () => {
        res.statusCode = 404;
        res.end('not found');
      },
      {
        basePath: '/app',
        origin: 'https://plip.example.org',
        ...options,
      },
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init);
}

async function startMockWebDavServer(t, handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      handler(req, res, Buffer.concat(chunks));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return `http://127.0.0.1:${port}`;
}

test('parseWebDavTargetUrl allows public HTTP/HTTPS custom ports and rejects private hosts, credentials, and blocked ports', () => {
  const ok = parseWebDavTargetUrl('https://dav.example.com:5006/home/Plip/');
  assert.equal(ok.error, undefined);
  assert.equal(ok.port, 5006);

  const okHttp = parseWebDavTargetUrl('http://dav.example.com:5244/dav');
  assert.equal(okHttp.error, undefined);
  assert.equal(okHttp.port, 5244);

  assert.equal(parseWebDavTargetUrl('ftp://dav.example.com/').error, 'invalid_url');
  assert.equal(parseWebDavTargetUrl('https://user:pass@dav.example.com/').error, 'invalid_url');
  assert.equal(parseWebDavTargetUrl('https://dav.example.com:22/').error, 'invalid_url');
  assert.equal(parseWebDavTargetUrl('https://dav.example.com:25/').error, 'invalid_url');
  assert.equal(parseWebDavTargetUrl('http://127.0.0.1:5006/').error, 'webdav_private_host');
  assert.equal(parseWebDavTargetUrl('http://192.168.1.10:5244/').error, 'webdav_private_host');
  assert.equal(parseWebDavTargetUrl('https://localhost:5006/').error, 'webdav_private_host');
  assert.equal(parseWebDavTargetUrl('https://nas.local:5006/').error, 'webdav_private_host');

  const devAllowed = parseWebDavTargetUrl('http://192.168.1.10:5244/', { allowPrivateHosts: true });
  assert.equal(devAllowed.error, undefined);
});

test('webdavProxyApi enforces same-origin, custom header, method allowlist, and SSRF protection', async (t) => {
  clearWebDavProxyCaches();
  const request = await startProxyServer(t, {
    lookup: async (hostname) => {
      if (hostname === 'rebind.example') return [{ address: '10.0.0.5', family: 4 }];
      if (hostname === 'metadata.example') return [{ address: '169.254.169.254', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });

  // Wrong HTTP method (GET instead of POST)
  const wrongVerb = await request('/app/api/webdav', { method: 'GET' });
  assert.equal(wrongVerb.status, 405);

  // Missing custom header
  const noHeader = await request('/app/api/webdav', {
    method: 'POST',
    headers: { origin: 'https://plip.example.org' },
  });
  assert.equal(noHeader.status, 403);

  // Cross-origin rejected
  const crossOrigin = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PROPFIND',
      'x-plip-webdav-url': 'https://dav.example.com:5006/home/Plip/',
    },
  });
  assert.equal(crossOrigin.status, 403);

  // Unsupported WebDAV method rejected
  const badMethod = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'TRACE',
      'x-plip-webdav-url': 'https://dav.example.com:5006/home/Plip/',
    },
  });
  assert.equal(badMethod.status, 400);
  assert.equal(badMethod.headers.get('x-plip-webdav-error'), 'invalid_method');

  // Direct private IP rejected
  const privateIp = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PROPFIND',
      'x-plip-webdav-url': 'http://192.168.1.20:5244/dav',
    },
  });
  assert.equal(privateIp.status, 400);
  assert.equal(privateIp.headers.get('x-plip-webdav-error'), 'webdav_private_host');

  // DNS resolving to private IP rejected (SSRF / DNS rebinding)
  const rebind = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'GET',
      'x-plip-webdav-url': 'http://rebind.example:5005/home/Plip/test.json',
    },
  });
  assert.equal(rebind.status, 400);
  assert.equal(rebind.headers.get('x-plip-webdav-error'), 'webdav_private_host');

  // Cloud metadata IP via DNS rejected
  const metadata = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'GET',
      'x-plip-webdav-url': 'http://metadata.example/latest/meta-data/',
    },
  });
  assert.equal(metadata.status, 400);
  assert.equal(metadata.headers.get('x-plip-webdav-error'), 'webdav_private_host');

  // Cross-origin MOVE Destination rejected
  const badMove = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'MOVE',
      'x-plip-webdav-url': 'https://dav.example.com:5006/home/Plip/a.json',
      destination: 'https://other.example.com:5006/home/Plip/b.json',
      overwrite: 'T',
    },
  });
  assert.equal(badMove.status, 400);
  assert.equal(badMove.headers.get('x-plip-webdav-error'), 'invalid_header');
});

test('webdavProxyApi streams PROPFIND/PUT/GET/MOVE/DELETE, preserves ETag, strips WWW-Authenticate & Set-Cookie, and blocks redirects & oversize payloads', async (t) => {
  clearWebDavProxyCaches();
  const received = [];
  const davOrigin = await startMockWebDavServer(t, (req, res, body) => {
    received.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      depth: req.headers.depth,
      destination: req.headers.destination,
      overwrite: req.headers.overwrite,
      ifMatch: req.headers['if-match'],
      ifNoneMatch: req.headers['if-none-match'],
      body: body.toString('utf8'),
    });

    if (req.url === '/home/Plip/' && req.method === 'PROPFIND') {
      if (req.headers.authorization !== 'Basic dXNlcjpwYXNz') {
        res.writeHead(401, {
          'Content-Type': 'text/html; charset=utf-8',
          'WWW-Authenticate': 'Basic realm="SYNO_WebDAV Storage"',
          'Set-Cookie': 'sid=secret; HttpOnly',
        });
        res.end('<html><body>Unauthorized</body></html>');
        return;
      }
      res.writeHead(207, {
        'Content-Type': 'application/xml; charset=utf-8',
        ETag: '"dir-rev-1"',
      });
      res.end('<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"></D:multistatus>');
      return;
    }

    if (req.url === '/home/Plip/book.json' && req.method === 'PUT') {
      res.writeHead(201, { ETag: '"book-rev-2"' });
      res.end();
      return;
    }

    if (req.url === '/home/Plip/book.json' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        ETag: '"book-rev-2"',
      });
      res.end('{"hello":"world"}');
      return;
    }

    if (req.url === '/home/Plip/old.json' && req.method === 'MOVE') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.url === '/home/Plip/redirect' && req.method === 'GET') {
      res.writeHead(302, { Location: `${davOrigin}/home/Plip/book.json` });
      res.end();
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const request = await startProxyServer(t, {
    allowPrivateHosts: true,
    maxBodyBytes: 256,
  });

  // 1. Unauthorized PROPFIND returns 401 with X-Plip-Webdav-Proxy: 1, strips WWW-Authenticate & Set-Cookie, neutralizes text/html
  const unauth = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PROPFIND',
      'x-plip-webdav-url': `${davOrigin}/home/Plip/`,
      'x-plip-webdav-authorization': 'Basic d3Jvbmc6cGFzcw==',
      depth: '0',
      'content-type': 'application/xml; charset=utf-8',
    },
    body: '<D:propfind xmlns:D="DAV:"/>',
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('x-plip-webdav-proxy'), '1');
  assert.equal(unauth.headers.get('www-authenticate'), null);
  assert.equal(unauth.headers.get('set-cookie'), null);
  assert.equal(unauth.headers.get('content-type'), 'application/octet-stream');

  // 2. Authorized PROPFIND returns 207 Multi-Status + XML body + ETag
  const propfind = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PROPFIND',
      'x-plip-webdav-url': `${davOrigin}/home/Plip/`,
      'x-plip-webdav-authorization': 'Basic dXNlcjpwYXNz',
      depth: '0',
      'content-type': 'application/xml; charset=utf-8',
    },
    body: '<D:propfind xmlns:D="DAV:"/>',
  });
  assert.equal(propfind.status, 207);
  assert.equal(propfind.headers.get('x-plip-webdav-proxy'), '1');
  assert.equal(propfind.headers.get('etag'), '"dir-rev-1"');
  assert.match(await propfind.text(), /multistatus/);

  // 3. PUT forwards body + If-None-Match and returns ETag
  const put = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PUT',
      'x-plip-webdav-url': `${davOrigin}/home/Plip/book.json`,
      'x-plip-webdav-authorization': 'Basic dXNlcjpwYXNz',
      'if-none-match': '*',
      'content-type': 'application/octet-stream',
    },
    body: '{"hello":"world"}',
  });
  assert.equal(put.status, 201);
  assert.equal(put.headers.get('etag'), '"book-rev-2"');

  // 4. GET streams body + ETag
  const get = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'GET',
      'x-plip-webdav-url': `${davOrigin}/home/Plip/book.json`,
      'x-plip-webdav-authorization': 'Basic dXNlcjpwYXNz',
    },
  });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('etag'), '"book-rev-2"');
  assert.equal(await get.text(), '{"hello":"world"}');

  // 5. MOVE forwards same-origin Destination and Overwrite and handles 204 cleanly
  const move = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'MOVE',
      'x-plip-webdav-url': `${davOrigin}/home/Plip/old.json`,
      'x-plip-webdav-authorization': 'Basic dXNlcjpwYXNz',
      destination: `${davOrigin}/home/Plip/new.json`,
      overwrite: 'F',
    },
  });
  assert.equal(move.status, 204);
  assert.equal(move.headers.get('x-plip-webdav-proxy'), '1');

  // 6. Upstream 302 redirect is never followed and returns upstream_redirect
  const redirect = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'GET',
      'x-plip-webdav-url': `${davOrigin}/home/Plip/redirect`,
    },
  });
  assert.equal(redirect.status, 502);
  assert.equal(redirect.headers.get('x-plip-webdav-error'), 'upstream_redirect');

  // 7. Oversize upload is rejected with 413 payload_too_large
  const tooLarge = await request('/app/api/webdav', {
    method: 'POST',
    headers: {
      origin: 'https://plip.example.org',
      'x-plip-webdav': '1',
      'x-plip-webdav-method': 'PUT',
      'x-plip-webdav-url': `${davOrigin}/home/Plip/book.json`,
      'content-type': 'application/octet-stream',
    },
    body: 'x'.repeat(512),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.headers.get('x-plip-webdav-error'), 'payload_too_large');

  // Verify upstream received exact WebDAV methods & headers
  assert.equal(received[1].method, 'PROPFIND');
  assert.equal(received[1].depth, '0');
  assert.equal(received[2].method, 'PUT');
  assert.equal(received[2].ifNoneMatch, '*');
  assert.equal(received[2].body, '{"hello":"world"}');
  assert.equal(received[4].method, 'MOVE');
  assert.equal(received[4].destination, `${davOrigin}/home/Plip/new.json`);
  assert.equal(received[4].overwrite, 'F');
});
