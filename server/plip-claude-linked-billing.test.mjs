import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeLinkedBilling } from './plip-claude-linked-billing.mjs';

const PREFIX = '/api/claude-linked';
const PUBLIC_ORIGIN = 'https://plip.example';
const CLIENT_ID = 'clid_01PublicClient';
const CUSTOMER_TOKEN = 'synthetic-claude-customer-token';
const MODEL_NAME = 'claude-test';
const ISSUER = 'https://identity.anthropic.com/users';
const AUDIENCE = 'https://auth.claude.com';
const hash = value => createHash('sha256').update(value).digest('base64url');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const headersFor = value => ({ authorization: `Bearer ${value}` });

async function listen(t, broker) {
  const server = createServer((req, res) => broker.handle(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    broker.close();
  });
  return (path, options) => fetch(root + PREFIX + path, { redirect: 'manual', ...options });
}

test('Claude Linked Billing routes stay disabled without a trusted configuration', async t => {
  const broker = createClaudeLinkedBilling();
  const request = await listen(t, broker);
  assert.equal(broker.configured, false);
  assert.deepEqual(await (await request('/configured')).json(), { configured: false });
  const response = await request('/start', { method: 'POST' });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'claudeLinkedBillingUnconfigured' });
});

test('Claude Linked Billing proves browser ownership before exchange and scopes model calls to a linked installation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plip-claude-linked-test-'));
  const file = join(dir, 'assertion');
  const now = Math.floor(Date.now() / 1000);
  const assertion = `${encode({ alg: 'RS256', kid: 'test' })}.${encode({ aud: AUDIENCE, iss: 'https://idp.example',
    sub: 'workload:plip', iat: now, exp: now + 600 })}.signature`;
  await writeFile(file, assertion, { mode: 0o600 });
  const install = randomBytes(32).toString('base64url');
  const stranger = randomBytes(32).toString('base64url');
  const profiles = new Map([[hash(install), 'uprof_01Example']]);
  const assigned = [];
  let par;
  let exchanged = 0;
  let revoked = 0;
  const calls = [];
  const message = { id: 'msg_test', model: MODEL_NAME, content: [{ type: 'text', text: 'Test reply' }], stop_reason: 'end_turn' };
  const upstream = async (value, options) => {
    const url = new URL(value);
    calls.push(url.pathname);
    assert.equal(options.redirect, 'error');
    if (url.origin === AUDIENCE) {
      const body = JSON.parse(options.body);
      assert.equal(body.client_assertion, assertion);
      assert.equal(body.client_id, CLIENT_ID);
      if (url.pathname === '/v1/oauth/par') {
        par = body;
        assert.equal(body.user_profile_id, 'uprof_01Example');
        assert.equal(body.scope, 'billing:attribution');
        assert.equal(body.redirect_uri, PUBLIC_ORIGIN + PREFIX + '/callback');
        assert.equal(body.code_challenge_method, 'S256');
        return Response.json({ request_uri: 'urn:example:par', expires_in: 600 }, { status: 201 });
      }
      if (url.pathname === '/v1/oauth/token') {
        exchanged++;
        assert.equal(body.code, 'authorization-code-test');
        assert.equal(body.grant_type, 'authorization_code');
        assert.equal(body.redirect_uri, par.redirect_uri);
        assert.equal(hash(body.code_verifier), par.code_challenge);
        return Response.json({ access_token: CUSTOMER_TOKEN, token_type: 'Bearer', connection_id: 'ocon_01Example',
          expires_in: 3600, scope: 'workspace:inference' });
      }
      if (url.pathname === '/v1/oauth/revoke') {
        revoked++;
        assert.equal(body.connection_id, 'ocon_01Example');
        return Response.json({ revoked_connection_ids: ['ocon_01Example'] });
      }
      assert.fail('Unexpected Claude OAuth endpoint');
    }
    assert.equal(url.origin, 'https://api.anthropic.com');
    assert.equal(options.headers.authorization, `Bearer ${CUSTOMER_TOKEN}`);
    assert.equal(options.headers['x-api-key'], undefined);
    if (url.pathname === '/v1/models') return Response.json({ data: [{ id: MODEL_NAME, object: 'model' }] });
    assert.equal(url.pathname, '/v1/messages');
    const body = JSON.parse(options.body);
    assert.equal(body.billing_policy, undefined);
    assert.equal(body.model, MODEL_NAME);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'hello' }]);
    return Response.json(message);
  };
  const broker = createClaudeLinkedBilling({ origin: PUBLIC_ORIGIN, directory: dir, storageKey: 'test-only-secret-'.repeat(3),
    clientId: CLIENT_ID, clientAssertionFile: file, clientAudience: AUDIENCE,
    resolveProfile: identity => { assigned.push(identity); return profiles.get(identity); }, fetchClaude: upstream });
  const request = await listen(t, broker);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const post = (path, key, body) => request(path, { method: 'POST', headers: { ...headersFor(key),
    ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });

  assert.deepEqual(await (await request('/configured')).json(), { configured: true });
  const notEnrolled = await post('/start', stranger);
  assert.equal(notEnrolled.status, 403);
  assert.deepEqual(await notEnrolled.json(), { error: 'enrollmentRequired' });
  assert.deepEqual(calls, []);
  assert.equal(assigned[0], hash(stranger));

  const { authorizationUrl, pollToken } = await (await post('/start', install)).json();
  assert.equal(assigned[1], hash(install));
  assert.equal(pollToken.length, 43);
  assert.deepEqual(await (await post('/status', pollToken)).json(), { status: 'pending' });
  assert.equal((await post('/status', install)).status, 404);
  assert.deepEqual(await (await post('/session', install)).json(), { connected: false });
  const launch = new URL(authorizationUrl);
  assert.equal(launch.origin, PUBLIC_ORIGIN);
  assert.equal(launch.pathname, PREFIX + '/authorize');
  const browser = await request('/authorize' + launch.search);
  assert.equal(browser.status, 303);
  const external = new URL(browser.headers.get('location'));
  assert.equal(external.origin, AUDIENCE);
  assert.equal(external.searchParams.get('request_uri'), 'urn:example:par');
  const setCookie = browser.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Lax/);
  const cookie = setCookie.split(';')[0];
  assert.equal((await request('/authorize' + launch.search)).status, 400);
  const callback = issuer => `/callback?${new URLSearchParams({ state: par.state, code: 'authorization-code-test', iss: issuer })}`;
  assert.equal((await request(callback(ISSUER))).status, 400);
  assert.equal((await request(callback('https://wrong.example'), { headers: { cookie } })).status, 400);
  assert.equal(exchanged, 0);
  assert.equal((await request(callback(ISSUER), { headers: { cookie } })).status, 200);
  assert.equal((await request(callback(ISSUER), { headers: { cookie } })).status, 400);
  assert.equal(exchanged, 1);
  assert.deepEqual(await (await post('/status', pollToken)).json(), { status: 'linked' });
  assert.equal((await readFile(join(dir, 'claude-linked.db'))).includes(CUSTOMER_TOKEN), false);

  const { connected, token, expiresIn } = await (await post('/session', install)).json();
  assert.equal(connected, true);
  assert.equal(token.length, 43);
  assert.ok(expiresIn > 0 && expiresIn <= 600);
  assert.notEqual(token, CUSTOMER_TOKEN);
  assert.equal((await post('/models', install)).status, 401);
  assert.equal((await post('/models', pollToken)).status, 401);
  assert.deepEqual(await (await post('/models', token)).json(), { data: [{ id: MODEL_NAME }] });
  assert.deepEqual(await (await post('/chat', token, { model: MODEL_NAME, billing_policy: { bill_to: 'self' },
    messages: [{ role: 'user', content: 'hello' }] })).json(), message);

  profiles.delete(hash(install));
  assert.equal((await post('/models', token)).status, 401);
  assert.deepEqual(await (await post('/disconnect', install)).json(), { ok: true, connected: false });
  assert.equal(revoked, 1);
  assert.equal((await post('/models', token)).status, 401);
  assert.deepEqual(await (await post('/session', install)).json(), { connected: false });
});
