import { callbackUrl as validateCallback, createOAuthBroker } from './plip-oauth.mjs';

export function createDropboxSignIn({ clientId, clientSecret, callbackUrl, onSignIn, fetchDropbox = fetch }) {
  const callback = validateCallback(callbackUrl, 'dropbox');
  if (!clientId || typeof clientId !== 'string') {
    throw new Error('Invalid Dropbox OAuth client configuration');
  }
  return createOAuthBroker({
    provider: 'dropbox', clientId, callback, onSignIn,
    authorize: ({ redirect, state, challenge }) => {
      const url = new URL('https://www.dropbox.com/oauth2/authorize');
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirect,
        response_type: 'code',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'files.metadata.read files.content.read files.content.write',
        token_access_type: 'online',
      });
      return url.href;
    },
    authenticate: async (code, { verifier }) => {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callback.href,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
      });
      if (clientSecret) params.set('client_secret', clientSecret);
      const response = await fetchDropbox('https://api.dropboxapi.com/oauth2/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
        body: params,
      });
      if (!response.ok) throw new Error('Dropbox rejected the authorization code');
      const { account_id: accountId } = await response.json();
      if (typeof accountId !== 'string' || !accountId || accountId.length > 255) {
        throw new Error('Dropbox returned an invalid account identifier');
      }
      return accountId;
    },
  });
}
