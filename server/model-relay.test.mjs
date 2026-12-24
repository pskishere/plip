import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { modelRelay } from './model-relay.mjs';

const browserFetch = globalThis.fetch;
const verifyUrl = 'https://platform.minimaxi.com/coding_plan/oauth';
const userCode = 'ABCD-EFGH';
const accessToken = 'fixture-provider-credential';
const message = { content: [{ type: 'text', text: '你好' }] };

async function startRelay(t) {
  const directory = await mkdtemp(join(tmpdir(), 'plip-model-relay-test-'));
  const previousDirectory = process.env.PLIP_MODEL_STATE_DIR;
  process.env.PLIP_MODEL_STATE_DIR = directory;
  const server = createServer((req, res) => modelRelay(req, res, () => {
    res.statusCode = 404;
    res.end();
  }, { origin }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  // The production reverse proxy terminates TLS before forwarding to this handler.
  const origin = `https://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    if (previousDirectory === undefined) delete process.env.PLIP_MODEL_STATE_DIR;
    else process.env.PLIP_MODEL_STATE_DIR = previousDirectory;
    await rm(directory, { recursive: true, force: true });
  });

  const request = (action, { body, headers = {} } = {}) => browserFetch(
    `http://127.0.0.1:${port}/app/api/model/minimax/${action}`,
    body === undefined
      ? { headers: { 'sec-fetch-site': 'same-origin', ...headers } }
      : {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      },
  );
  return { directory, request };
}

function mockMiniMax(t, { expiresIn = 300, resourceUrl, expectedApi } = {}) {
  let challenge;
  let clientId;
  let polls = 0;
  const upstream = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    assert.equal(init.method, 'POST');
    if (url.href === 'https://account.minimaxi.com/oauth2/device/code') {
      clientId = init.body.get('client_id');
      challenge = init.body.get('code_challenge');
      const state = init.body.get('state');
      assert.ok(clientId);
      assert.match(state, /^[A-Za-z0-9_-]{16,}$/);
      assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(init.body.get('code_challenge_method'), 'S256');
      assert.equal(init.body.get('scope'), 'openid profile coding_plan');
      return Response.json({
        base_resp: { status_code: 0 },
        state,
        user_code: userCode,
        verification_uri: verifyUrl,
        expired_in: expiresIn,
        interval: 1000,
      });
    }
    if (url.href === 'https://account.minimaxi.com/oauth2/token') {
      assert.equal(init.body.get('client_id'), clientId);
      assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
      assert.equal(init.body.get('user_code'), userCode);
      assert.equal(init.body.has('device_code'), false);
      const verifier = init.body.get('code_verifier');
      assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);
      if (++polls === 1) return Response.json({ status: 'pending' });
      return Response.json({
        status: 'success',
        access_token: accessToken,
        expired_in: 3600,
        resource_url: resourceUrl,
      });
    }
    assert.equal(url.href, `${expectedApi}/anthropic/v1/messages`);
    assert.equal(new Headers(init.headers).get('x-api-key'), accessToken);
    return Response.json(message);
  });
  return upstream.mock;
}

for (const [name, resourceUrl, expectedApi] of [
  ['verified resource host', 'https://api.minimaxi.com', 'https://api.minimaxi.com'],
  ['China fallback', 'https://api.minimax.cn.example.invalid', 'https://api.minimax.cn'],
]) {
  test(`web MiniMax authorizes with PKCE, survives reload and uses the ${name}`, async t => {
    const { directory, request } = await startRelay(t);
    const upstream = mockMiniMax(t, { resourceUrl, expectedApi });
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);

    const disconnected = await request('status');
    assert.equal(disconnected.status, 200);
    assert.deepEqual(await disconnected.json(), { connected: false, provider: 'minimax' });
    const start = await request('start', { body: { region: 'cn' } });
    assert.equal(start.status, 200);
    const authorization = await start.json();
    assert.equal(authorization.mode, 'device');
    assert.equal(authorization.userCode, userCode);
    assert.equal(authorization.verifyUrl, verifyUrl);
    assert.ok(authorization.state);
    assert.equal(authorization.verifier, undefined);

    const poll = () => request('poll', { body: { state: authorization.state } });
    assert.deepEqual(await (await poll()).json(), { status: 'pending' });
    assert.equal(upstream.callCount(), 1, 'Early polls wait locally');
    now += 1100;
    const pending = await poll();
    assert.equal(pending.status, 200);
    assert.deepEqual(await pending.json(), { status: 'pending' });
    assert.equal(pending.headers.get('set-cookie'), null);
    now += 1100;
    const connected = await poll();
    assert.equal(connected.status, 200);
    assert.deepEqual(await connected.json(), { status: 'ok' });

    const setCookie = connected.headers.get('set-cookie');
    assert.ok(setCookie);
    const [cookie, ...attributes] = setCookie.split(/;\s*/);
    const session = cookie.match(/^plip_model_minimax_([a-f0-9]{64})=[a-f0-9]{64}$/);
    assert.ok(session);
    for (const attribute of ['Path=/app/api/model/', 'HttpOnly', 'SameSite=Strict', 'Secure']) {
      assert.ok(attributes.includes(attribute));
    }
    const record = await readFile(join(directory, `minimax.${session[1]}.json`));
    assert.equal(record.includes(accessToken), false);

    const status = await request('status', { headers: { cookie } });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { connected: true, provider: 'minimax' });
    const chat = await request('chat', { headers: { cookie }, body: {
      model: 'MiniMax-M3.1-Flash',
      messages: [{ role: 'user', content: '打个招呼' }],
    } });
    assert.equal(chat.status, 200);
    assert.deepEqual(await chat.json(), message);
    assert.equal(upstream.callCount(), 4);
  });
}

test('web MiniMax rejects cross-origin requests and expires unused authorization', async t => {
  const { request } = await startRelay(t);
  const upstream = mockMiniMax(t, { expiresIn: 15 });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);

  const foreignStart = await request('start', { body: { region: 'cn' }, headers: {
    origin: 'https://unrelated.example.invalid',
    'sec-fetch-site': 'cross-site',
  } });
  assert.equal(foreignStart.status, 403);
  const foreignStatus = await request('status', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(foreignStatus.status, 403);
  assert.equal(upstream.callCount(), 0);

  const start = await request('start', { body: { region: 'cn' } });
  assert.equal(start.status, 200);
  const { state } = await start.json();
  now += 16_000;
  const expired = await request('poll', { body: { state } });
  assert.equal(expired.status, 400);
  assert.deepEqual(await expired.json(), { error: 'invalid_state' });
  assert.equal(upstream.callCount(), 1, 'Expired requests do not poll the provider');
});
