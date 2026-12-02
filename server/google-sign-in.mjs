import { callbackUrl as validateCallback, createOAuthBroker, identitySubject } from './plip-oauth.mjs';

const GOOGLE = 'https://accounts.google.com';

export function createGoogleSignIn({ clientId, clientSecret, callbackUrl, onSignIn, fetchGoogle = fetch }) {
  const callback = validateCallback(callbackUrl, 'google');
  if (!clientId?.endsWith('.apps.googleusercontent.com') || !clientSecret) {
    throw new Error('Invalid Google OAuth web client configuration');
  }
  return createOAuthBroker({
    provider: 'google', clientId, callback, onSignIn,
    authorize: ({ redirect, state, nonce, challenge }) => {
      const url = new URL(GOOGLE + '/o/oauth2/v2/auth');
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: 'openid profile',
        state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
      });
      return url.href;
    },
    authenticate: async (code, { nonce, verifier }) => {
      const response = await fetchGoogle('https://oauth2.googleapis.com/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
        body: new URLSearchParams({
          client_id: clientId, client_secret: clientSecret, redirect_uri: callback.href,
          code, code_verifier: verifier, grant_type: 'authorization_code',
        }),
      });
      if (!response.ok) throw new Error('Google rejected the authorization code');
      const { id_token: token } = await response.json();
      return identitySubject({
        token, keysUrl: 'https://www.googleapis.com/oauth2/v3/certs',
        issuers: [GOOGLE, 'accounts.google.com'], clientId, nonce, request: fetchGoogle,
      });
    },
  });
}
