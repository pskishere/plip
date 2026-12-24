import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createAppleSignIn } from './apple-sign-in.mjs';

const { privateKey: clientKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const { privateKey: appleKey, publicKey: applePublicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const clientId = 'com.example.plip.test';
const issuer = 'https://appleid.apple.com';
const callbackPath = '/api/apple/callback';

for (const valid of [true, false]) {
  test(valid ? 'Apple callback completes only the authorized desktop attempt' : 'Apple callback rejects a signed token from another attempt', async (t) => {
    let nonce;
    const fetchApple = async (url, options) => {
      if (url === issuer + '/auth/keys') {
        return Response.json({ keys: [{ ...applePublicKey.export({ format: 'jwk' }), kid: 'apple-key', alg: 'RS256' }] });
      }
      assert.equal(url, issuer + '/auth/token');
      assert.equal(options.body.get('code'), 'one-time-code');
      const payload = {
        iss: issuer, aud: clientId, sub: 'example-test-user',
        exp: Math.floor(Date.now() / 1000) + 60, nonce: valid ? nonce : 'different-nonce',
      };
      const unsigned = [{ alg: 'RS256', kid: 'apple-key' }, payload]
        .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
      const signature = sign('RSA-SHA256', Buffer.from(unsigned), appleKey).toString('base64url');
      return Response.json({ id_token: unsigned + '.' + signature });
    };
    const handler = createAppleSignIn({
      clientId, teamId: 'TEAM', keyId: 'client-key',
      callbackUrl: 'https://example.com' + callbackPath,
      privateKey: clientKey.export({ format: 'pem', type: 'pkcs8' }),
      fetchApple,
    });
    const server = createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const start = await fetch(origin + '/api/apple/start', { method: 'POST' });
    const { authorizationUrl, pollToken } = await start.json();
    const authorization = new URL(authorizationUrl);
    assert.equal(authorization.origin, issuer);
    const state = authorization.searchParams.get('state');
    nonce = authorization.searchParams.get('nonce');
    const status = () => fetch(origin + '/api/apple/status', {
      method: 'POST', headers: { Authorization: 'Bearer ' + pollToken },
    });
    const callback = (state) => fetch(origin + callbackPath, {
      method: 'POST', body: new URLSearchParams({ state, code: 'one-time-code' }),
    });
    assert.deepEqual(await (await status()).json(), { status: 'pending' });
    assert.equal((await callback('unexpected-state')).status, 400);
    assert.equal((await callback(state)).status, valid ? 200 : 401);
    assert.equal((await callback(state)).status, 400);
    assert.equal((await fetch(origin + '/api/apple/status', { method: 'POST' })).status, 404);
    assert.deepEqual(await (await status()).json(), valid
      ? { status: 'complete', subject: 'example-test-user' }
      : { status: 'failed' });
  });
}
