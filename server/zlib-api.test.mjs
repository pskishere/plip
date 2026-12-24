import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zlibApi } from './zlib-api.mjs';

test('sessions are isolated and account cookies stay on the mirror during a download', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'plip-api-test-'));
  const originalDir = process.env.PLIP_ZLIB_SESSION_DIR;
  process.env.PLIP_ZLIB_SESSION_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PLIP_ZLIB_SESSION_DIR;
    else process.env.PLIP_ZLIB_SESSION_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });
  const originalFetch = globalThis.fetch;
  const server = createServer((req, res) => zlibApi(req, res, () => res.end()));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (action, body = {}, cookie = '', site) => {
    const headers = { origin, cookie, 'content-type': 'application/json' };
    if (site) headers['x-zlib-site'] = site;
    return originalFetch(origin + '/api/zlib/' + action, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
  };

  const requested = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    requested.push(url.href);
    switch (url.href) {
      case 'https://z-lib.gl/eapi/user/login':
        return Response.json({ success: 1, user: { id: 21, remix_user_key: 'second-session' } });
      case 'https://z-lib.gl/eapi/book/42/abc/file':
        assert.equal(init.headers['remix-userkey'], 'second-session');
        return Response.json({ success: 1, file: { downloadLink: '/edition' } });
      case 'https://z-lib.gl/edition':
        assert.match(init.headers.cookie, /remix_userid=21/);
        return new Response('second edition');
      case 'https://z-lib.by/eapi/user/login':
        assert.equal(init.body.get('email'), 'reader@example.invalid');
        return Response.json({ success: 1, user: { id: 17, remix_user_key: 'test-session' } });
      case 'https://z-lib.by/eapi/book/42/abc/file':
        assert.equal(init.headers['remix-userkey'], 'test-session');
        return Response.json({ success: 1, file: { downloadLink: '/dl/42' } });
      case 'https://z-lib.by/dl/42':
        assert.match(init.headers.cookie, /remix_userid=17/);
        assert.equal(init.redirect, 'manual');
        return Response.redirect('https://files.example.invalid/file', 302);
      case 'https://files.example.invalid/file':
        assert.equal(init.headers.cookie, undefined);
        assert.equal(init.headers['remix-userkey'], undefined);
        return new Response('book contents');
      default:
        throw new Error('Unexpected upstream request');
    }
  });

  const loggedIn = await request('login', { email: 'reader@example.invalid', password: 'test-only' });
  assert.equal(await loggedIn.json(), 'reader@example.invalid');
  const header = loggedIn.headers.get('set-cookie');
  assert.match(header, /HttpOnly/i);
  assert.match(header, /Max-Age=2592000/);
  const [record] = await readdir(dir);
  const contents = await readFile(join(dir, record));
  assert.ok(!contents.includes('test-session'));
  assert.ok(!contents.includes('reader@example.invalid'));
  const cookie = header.split(';')[0];
  assert.match(cookie, /^plip_zlib_session=/);
  assert.ok(!cookie.includes('test-session'));
  const ref = { id: '42', hash: 'abc' };
  assert.equal((await request('download', ref)).status, 401);
  assert.equal(await (await request('download', ref, cookie)).text(), 'book contents');
  assert.equal(requested.length, 4);
  const secondSite = 'z-lib.gl';
  assert.equal((await request('account', {}, cookie, 'unknown.invalid')).status, 400);
  assert.equal(await (await request('account', {}, cookie, secondSite)).json(), null);
  assert.equal((await request('download', ref, cookie, secondSite)).status, 401);
  assert.equal(requested.length, 4);
  const secondLogin = await request('login', { email: 'second@example.invalid', password: 'example' }, cookie, secondSite);
  assert.equal(await secondLogin.json(), 'second@example.invalid');
  const secondCookie = secondLogin.headers.get('set-cookie').split(';')[0];
  const both = cookie + '; ' + secondCookie;
  assert.equal(await (await request('account', {}, both, secondSite)).json(), 'second@example.invalid');
  assert.equal(await (await request('account', {}, both)).json(), 'reader@example.invalid');
  assert.equal(await (await request('download', ref, both, secondSite)).text(), 'second edition');
  assert.equal((await request('logout', {}, both, secondSite)).status, 200);
  assert.equal(await (await request('account', {}, both)).json(), 'reader@example.invalid');
  assert.equal(await (await request('account', {}, both, secondSite)).json(), null);
  assert.equal((await request('logout', {}, cookie)).status, 200);
  assert.deepEqual(await readdir(dir), []);
  assert.equal(await (await request('account', {}, cookie)).json(), null);
  assert.equal((await request('download', ref, cookie)).status, 401);
});

test('offline cover import fetches only bounded cover images without credentials', async (t) => {
  const originalFetch = globalThis.fetch;
  const server = createServer((req, res) => zlibApi(req, res, () => res.end()));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const api = `http://127.0.0.1:${server.address().port}/api/zlib/cover`;
  const cover = path => originalFetch(api, { method: 'POST', body: 'https://thumb.cdn-zlib.sk/' + path });
  const requests = t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers, undefined);
    if (input.pathname === '/missing') return new Response('<html>', { headers: { 'content-type': 'text/html' } });
    if (input.pathname === '/large') return new Response(Buffer.alloc(2 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/png' } });
    return new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
  });
  assert.equal((await originalFetch(api, { method: 'POST', body: 'https://example.invalid/cover.jpg' })).status, 400);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal((await cover('missing')).status, 404);
  assert.equal((await cover('large')).status, 413);
  const image = await cover('image.png');
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([1, 2, 3]));
});
