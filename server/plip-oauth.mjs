import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

const ATTEMPT_LIFETIME = 5 * 60 * 1000;
const MAX_ATTEMPTS = 256;
export const seconds = () => Math.floor(Date.now() / 1000);
const randomToken = () => randomBytes(32).toString('base64url');

export function reply(res, status, body, type = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

export function json(res, status, value, extraHeaders = {}) {
  reply(res, status, JSON.stringify(value), 'application/json; charset=utf-8', extraHeaders);
}

export async function form(req, limit) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export function callbackUrl(value, provider) {
  const callback = new URL(value);
  if (callback.protocol !== 'https:' || callback.pathname !== `/api/${provider}/callback`
    || callback.username || callback.password || callback.search || callback.hash) {
    throw new Error('Invalid OAuth callback URL');
  }
  return callback;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const jwksCache = new Map(); // keysUrl -> { keys, expiresAt }

async function loadJwksKeys(keysUrl, request, forceRefresh = false) {
  const cached = !forceRefresh && jwksCache.get(keysUrl);
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  const response = await request(keysUrl, { redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error('Unable to load provider signing keys');
  const { keys } = await response.json();
  if (!Array.isArray(keys)) throw new Error('Invalid provider signing keys');
  // Only cache when using the default global fetch (tests pass custom mock `request`).
  if (request === fetch) {
    jwksCache.set(keysUrl, { keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS });
  }
  return keys;
}

export async function identitySubject({ token, keysUrl, issuers, clientId, nonce, request }) {
  const parts = typeof token === 'string' && token.length <= 16384 ? token.split('.') : [];
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) {
    throw new Error('Invalid identity token');
  }
  const [header, payload, signature] = parts;
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url'));
  if (alg !== 'RS256' || typeof kid !== 'string' || !kid) throw new Error('Invalid token algorithm');
  const { iss, aud, sub, nonce: actualNonce, exp } = JSON.parse(Buffer.from(payload, 'base64url'));
  if (!issuers.includes(iss) || aud !== clientId || typeof sub !== 'string' || !sub || sub.length > 255
    || actualNonce !== nonce || !Number.isSafeInteger(exp) || exp <= seconds()) {
    throw new Error('Invalid identity token claims');
  }
  const matchKey = (keys) => keys.find(key => key.kid === kid && key.kty === 'RSA'
    && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
  let selected = matchKey(await loadJwksKeys(keysUrl, request, false));
  if (!selected && request === fetch) {
    // Handle provider key rotation cleanly with one cache-bypassing refetch.
    selected = matchKey(await loadJwksKeys(keysUrl, request, true));
  }
  if (!selected || !verify('RSA-SHA256', Buffer.from(header + '.' + payload),
    createPublicKey({ key: selected, format: 'jwk' }), Buffer.from(signature, 'base64url'))) {
    throw new Error('Invalid identity token signature');
  }
  return sub;
}

export function createOAuthBroker({ provider, clientId, callback, authorize, authenticate, onSignIn }) {
  const attempts = new Map();
  const states = new Map();
  const prefix = `/api/${provider}`;

  return async (req, res) => {
    for (const [token, attempt] of attempts) {
      if (attempt.expires > Date.now()) continue;
      attempts.delete(token);
      states.delete(attempt.state);
    }
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && url.pathname === prefix + '/start') {
      if (attempts.size >= MAX_ATTEMPTS) return reply(res, 503, 'Try again later');
      const pollToken = randomToken();
      const state = randomToken();
      const nonce = randomToken();
      const verifier = randomToken();
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      attempts.set(pollToken, { state, nonce, verifier, expires: Date.now() + ATTEMPT_LIFETIME });
      states.set(state, pollToken);
      const authorizationUrl = authorize({ clientId, redirect: callback.href, state, nonce, challenge });
      return json(res, 200, { authorizationUrl, pollToken });
    }
    if (req.method === 'POST' && url.pathname === prefix + '/status') {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
      const attempt = attempts.get(token);
      if (attempt?.result) {
        // Consume terminal result once read so attempts cannot be replayed or hold capacity.
        attempts.delete(token);
        states.delete(attempt.state);
      }
      return json(res, attempt ? 200 : 404, attempt?.result ?? { status: 'pending' });
    }
    const method = provider === 'apple' ? 'POST' : 'GET';
    if (url.pathname !== callback.pathname || req.method !== method) return reply(res, 404, 'Not found');
    const input = provider === 'apple' ? await form(req, 8192).catch(() => null) : url.searchParams;
    if (!input || ['state', 'code', 'error'].some(key => input.getAll(key).length > 1)) {
      return reply(res, 400, 'Invalid sign-in response.');
    }
    const state = input.get('state');
    const attempt = attempts.get(states.get(state));
    if (!attempt) return reply(res, 400, 'This Plip sign-in has expired or was already used.');
    states.delete(state);
    const code = input.get('code');
    const error = input.get('error');
    if (error || !code) {
      attempt.result = { status: ['user_cancelled_authorize', 'access_denied'].includes(error) ? 'cancelled' : 'failed' };
      return reply(res, 200, 'Return to Plip to try again.');
    }
    try {
      const subject = await authenticate(code, attempt);
      const accountId = await onSignIn?.(provider, subject);
      attempt.result = { status: 'complete', subject, ...(accountId ? { accountId } : {}) };
      return reply(res, 200, 'You can close this window and return to Plip.');
    } catch {
      attempt.result = { status: 'failed' };
      return reply(res, 401, 'Sign-in failed. Return to Plip to try again.');
    }
  };
}
