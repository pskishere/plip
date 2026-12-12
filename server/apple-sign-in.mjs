import { createPrivateKey, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

import { callbackUrl as validateCallback, createOAuthBroker, identitySubject, reply, seconds } from './plip-oauth.mjs';

const APPLE = 'https://appleid.apple.com';
const jwtPart = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function createAppleSignIn({ clientId, callbackUrl, teamId, keyId, privateKey, onSignIn, fetchApple = fetch }) {
  const callback = validateCallback(callbackUrl, 'apple');
  const key = createPrivateKey(privateKey);
  if (!clientId || !teamId || !keyId || key.asymmetricKeyType !== 'ec'
    || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') {
    throw new Error('Invalid Sign in with Apple configuration');
  }

  async function authenticate(code, { nonce }) {
    const issuedAt = seconds();
    const claims = jwtPart({ iss: teamId, sub: clientId, aud: APPLE, iat: issuedAt, exp: issuedAt + 300 });
    const unsigned = jwtPart({ alg: 'ES256', kid: keyId }) + '.' + claims;
    const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
    const tokenResult = await fetchApple(APPLE + '/auth/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: unsigned + '.' + signature.toString('base64url'),
        grant_type: 'authorization_code',
        code,
        redirect_uri: callback.href,
      }),
    });
    if (!tokenResult.ok) throw new Error('Apple rejected the authorization code');
    const { id_token: idToken } = await tokenResult.json();
    return identitySubject({
      token: idToken, keysUrl: APPLE + '/auth/keys', issuers: [APPLE], clientId, nonce, request: fetchApple,
    });
  }

  return createOAuthBroker({
    provider: 'apple', clientId, callback, onSignIn, authenticate,
    authorize: ({ redirect, state, nonce }) => {
      const url = new URL(APPLE + '/auth/authorize');
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirect, response_type: 'code',
        response_mode: 'form_post', state, nonce,
      });
      return url.href;
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handler = createAppleSignIn({
    clientId: process.env.APPLE_CLIENT_ID,
    callbackUrl: process.env.APPLE_CALLBACK_URL,
    teamId: process.env.APPLE_TEAM_ID,
    keyId: process.env.APPLE_KEY_ID,
    privateKey: process.env.APPLE_PRIVATE_KEY,
  });
  createServer((req, res) => handler(req, res).catch(() => reply(res, 500, 'Sign-in unavailable')))
    .listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? '127.0.0.1');
}
