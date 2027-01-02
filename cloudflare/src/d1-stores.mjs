// D1-backed stores for Cloudflare Workers:
// - Releases manifest (`releases`)
// - Pseudonymous Apple Sign-In identities (`identities`)
// - Distributed OAuth broker attempts (`oauth_attempts`)
// - Encrypted web-reader model accounts (`model_accounts`) & pending sign-ins (`model_pending_signins`)

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import { normalizeRelease } from '../../server/plip-releases.mjs';
import { jsonResponse, readFormWeb, reply } from './http.mjs';

const APPLE = 'https://appleid.apple.com';
const OAUTH_ATTEMPT_LIFETIME_MS = 5 * 60 * 1000;
const MODEL_SESSION_LIFETIME_MS = 90 * 24 * 3600 * 1000;
const MODEL_ALLOWED_KINDS = new Set(['chatgpt', 'claude', 'kimi', 'qwen', 'mistral', 'minimax']);
const HEX64_RE = /^[a-f0-9]{64}$/;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const jwksCache = new Map();

const seconds = () => Math.floor(Date.now() / 1000);
const randomToken = () => randomBytes(32).toString('base64url');
const jwtPart = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/* ==================== Releases Store (D1) ==================== */

export function createD1ReleaseStore(db, { extraDownloadHosts } = {}) {
  const latest = async () => {
    if (!db) return null;
    const row = await db.prepare('SELECT manifest_json FROM releases WHERE id = 1').first();
    if (!row?.manifest_json) return null;
    return JSON.parse(row.manifest_json);
  };

  const publish = async (input) => {
    if (!db) throw new Error('D1 binding DB is not configured');
    const next = normalizeRelease(input, extraDownloadHosts);
    const previous = (!Object.hasOwn(input, 'android') || !Object.hasOwn(input, 'android_eink'))
      ? await latest()
      : null;
    if (!Object.hasOwn(input, 'android')) {
      if (
        previous?.android &&
        previous.version === next.version &&
        previous.downloads?.android === next.downloads.android
      ) {
        next.android = previous.android;
      }
    }
    if (!Object.hasOwn(input, 'android_eink')) {
      if (
        previous?.android_eink &&
        previous.version === next.version &&
        previous.downloads?.android_eink === next.downloads.android_eink
      ) {
        next.android_eink = previous.android_eink;
      }
    }
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO releases (id, version, manifest_json, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           manifest_json = excluded.manifest_json,
           updated_at = excluded.updated_at`,
      )
      .bind(next.version, JSON.stringify(next), now)
      .run();
    return next;
  };

  return { latest, publish };
}

/* ==================== Account Identity Store (D1) ==================== */

export function createD1AccountStore(db, secret) {
  return {
    async signIn(provider, subject) {
      const id = createHmac('sha256', secret)
        .update(`${provider}\0${subject}`)
        .digest('base64url');
      if (db) {
        const now = new Date().toISOString();
        await db
          .prepare(
            `INSERT INTO identities (id, provider, first_seen, last_seen)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen`,
          )
          .bind(id, provider, now, now)
          .run();
      }
      return id;
    },
    async counts() {
      if (!db) return {};
      const { results } = await db
        .prepare('SELECT provider, COUNT(*) AS total FROM identities GROUP BY provider')
        .all();
      return Object.fromEntries((results ?? []).map(({ provider, total }) => [provider, Number(total)]));
    },
  };
}

/* ==================== Apple Sign-In Broker (D1-backed) ==================== */

async function loadJwksKeys(keysUrl, fetchImpl, forceRefresh = false) {
  const cached = !forceRefresh && jwksCache.get(keysUrl);
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  const response = await fetchImpl(keysUrl, { redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error('Unable to load provider signing keys');
  const { keys } = await response.json();
  if (!Array.isArray(keys)) throw new Error('Invalid provider signing keys');
  if (fetchImpl === fetch) {
    jwksCache.set(keysUrl, { keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS });
  }
  return keys;
}

async function verifyAppleIdToken({ token, clientId, nonce, fetchImpl }) {
  const parts = typeof token === 'string' && token.length <= 16384 ? token.split('.') : [];
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
    throw new Error('Invalid identity token');
  }
  const [header, payload, signature] = parts;
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  if (alg !== 'RS256' || typeof kid !== 'string' || !kid) {
    throw new Error('Invalid token algorithm');
  }
  const { iss, aud, sub, nonce: actualNonce, exp } = JSON.parse(
    Buffer.from(payload, 'base64url').toString('utf8'),
  );
  if (
    iss !== APPLE ||
    aud !== clientId ||
    typeof sub !== 'string' ||
    !sub ||
    sub.length > 255 ||
    actualNonce !== nonce ||
    !Number.isSafeInteger(exp) ||
    exp <= seconds()
  ) {
    throw new Error('Invalid identity token claims');
  }
  const keysUrl = `${APPLE}/auth/keys`;
  const matchKey = (keys) =>
    keys.find(
      (key) =>
        key.kid === kid &&
        key.kty === 'RSA' &&
        (!key.alg || key.alg === 'RS256') &&
        (!key.use || key.use === 'sig'),
    );
  let selected = matchKey(await loadJwksKeys(keysUrl, fetchImpl, false));
  if (!selected && fetchImpl === fetch) {
    selected = matchKey(await loadJwksKeys(keysUrl, fetchImpl, true));
  }
  if (
    !selected ||
    !verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      createPublicKey({ key: selected, format: 'jwk' }),
      Buffer.from(signature, 'base64url'),
    )
  ) {
    throw new Error('Invalid identity token signature');
  }
  return sub;
}

export function createD1AppleSignIn({
  db,
  clientId,
  teamId,
  keyId,
  privateKey,
  callbackUrl,
  onSignIn,
  fetchImpl = fetch,
}) {
  const callback = new URL(callbackUrl);
  if (
    callback.protocol !== 'https:' ||
    callback.pathname !== '/api/apple/callback' ||
    callback.username ||
    callback.password ||
    callback.search ||
    callback.hash
  ) {
    throw new Error('Invalid OAuth callback URL');
  }
  const key = createPrivateKey(privateKey);
  if (
    !clientId ||
    !teamId ||
    !keyId ||
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails.namedCurve !== 'prime256v1'
  ) {
    throw new Error('Invalid Sign in with Apple configuration');
  }

  async function authenticate(code, nonce) {
    const issuedAt = seconds();
    const claims = jwtPart({ iss: teamId, sub: clientId, aud: APPLE, iat: issuedAt, exp: issuedAt + 300 });
    const unsigned = `${jwtPart({ alg: 'ES256', kid: keyId })}.${claims}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
    const tokenResult = await fetchImpl(`${APPLE}/auth/token`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: `${unsigned}.${signature.toString('base64url')}`,
        grant_type: 'authorization_code',
        code,
        redirect_uri: callback.href,
      }),
    });
    if (!tokenResult.ok) throw new Error('Apple rejected the authorization code');
    const { id_token: idToken } = await tokenResult.json();
    return verifyAppleIdToken({ token: idToken, clientId, nonce, fetchImpl });
  }

  return async function handleAppleOAuth(request, url) {
    if (!db) return reply(503, 'Sign-in storage unavailable');
    const now = Date.now();
    await db.prepare('DELETE FROM oauth_attempts WHERE expires_at <= ?').bind(now).run();

    if (request.method === 'POST' && url.pathname === '/api/apple/start') {
      const countRow = await db.prepare('SELECT COUNT(*) AS total FROM oauth_attempts').first();
      if (Number(countRow?.total ?? 0) >= 256) return reply(503, 'Try again later');

      const pollToken = randomToken();
      const state = randomToken();
      const nonce = randomToken();
      const verifier = randomToken();
      await db
        .prepare(
          `INSERT INTO oauth_attempts (poll_token, provider, state, nonce, verifier, result_json, expires_at)
           VALUES (?, 'apple', ?, ?, ?, NULL, ?)`,
        )
        .bind(pollToken, state, nonce, verifier, now + OAUTH_ATTEMPT_LIFETIME_MS)
        .run();

      const authUrl = new URL(`${APPLE}/auth/authorize`);
      authUrl.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callback.href,
        response_type: 'code',
        response_mode: 'form_post',
        state,
        nonce,
      }).toString();
      return jsonResponse(200, { authorizationUrl: authUrl.href, pollToken });
    }

    if (request.method === 'POST' && url.pathname === '/api/apple/status') {
      const auth = request.headers.get('authorization') ?? '';
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(auth)?.[1];
      if (!token) return jsonResponse(404, { status: 'pending' });
      const row = await db
        .prepare('SELECT poll_token, result_json, expires_at FROM oauth_attempts WHERE poll_token = ? AND provider = \'apple\'')
        .bind(token)
        .first();
      if (!row || Number(row.expires_at) <= now) {
        return jsonResponse(404, { status: 'pending' });
      }
      if (row.result_json) {
        await db.prepare('DELETE FROM oauth_attempts WHERE poll_token = ?').bind(token).run();
        return jsonResponse(200, JSON.parse(row.result_json));
      }
      return jsonResponse(200, { status: 'pending' });
    }

    if (url.pathname !== callback.pathname || request.method !== 'POST') {
      return reply(404, 'Not found');
    }
    const input = await readFormWeb(request, 8192);
    if (!input || ['state', 'code', 'error'].some((k) => input.getAll(k).length > 1)) {
      return reply(400, 'Invalid sign-in response.');
    }
    const state = input.get('state');
    if (!state) return reply(400, 'This Plip sign-in has expired or was already used.');

    const row = await db
      .prepare(
        `SELECT poll_token, nonce, result_json, expires_at
         FROM oauth_attempts
         WHERE state = ? AND provider = 'apple'`,
      )
      .bind(state)
      .first();
    if (!row || Number(row.expires_at) <= now || row.result_json !== null) {
      return reply(400, 'This Plip sign-in has expired or was already used.');
    }

    const code = input.get('code');
    const error = input.get('error');
    if (error || !code) {
      const result = {
        status: ['user_cancelled_authorize', 'access_denied'].includes(error) ? 'cancelled' : 'failed',
      };
      await db
        .prepare('UPDATE oauth_attempts SET result_json = ? WHERE poll_token = ? AND result_json IS NULL')
        .bind(JSON.stringify(result), row.poll_token)
        .run();
      return reply(200, 'Return to Plip to try again.');
    }

    try {
      const subject = await authenticate(code, row.nonce);
      const accountId = await onSignIn?.('apple', subject);
      const result = { status: 'complete', subject, ...(accountId ? { accountId } : {}) };
      await db
        .prepare('UPDATE oauth_attempts SET result_json = ? WHERE poll_token = ? AND result_json IS NULL')
        .bind(JSON.stringify(result), row.poll_token)
        .run();
      return reply(200, 'You can close this window and return to Plip.');
    } catch {
      await db
        .prepare('UPDATE oauth_attempts SET result_json = ? WHERE poll_token = ? AND result_json IS NULL')
        .bind(JSON.stringify({ status: 'failed' }), row.poll_token)
        .run();
      return reply(401, 'Sign-in failed. Return to Plip to try again.');
    }
  };
}

/* ==================== Model Account & Pending Sign-In Store (D1) ==================== */

export function validHexToken(value) {
  return typeof value === 'string' && HEX64_RE.test(value);
}

export function newHexToken() {
  return randomBytes(32).toString('hex');
}

export function modelCookieName(kind, id) {
  return `plip_model_${kind}_${id}`;
}

export function parseModelCookiesWeb(cookieHeader = '') {
  const out = Object.create(null);
  for (const part of String(cookieHeader || '').split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('plip_model_')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const name = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1);
    const rest = name.slice('plip_model_'.length);
    const underscore = rest.lastIndexOf('_');
    if (underscore <= 0) continue;
    const kind = rest.slice(0, underscore);
    const id = rest.slice(underscore + 1);
    if (MODEL_ALLOWED_KINDS.has(kind) && validHexToken(id) && validHexToken(value)) {
      out[kind] = { id, token: value };
    }
  }
  return out;
}

export function modelSessionFlags(originProtocol, basePath) {
  return `; Path=${basePath}/api/model/; HttpOnly; SameSite=Strict${originProtocol === 'https:' ? '; Secure' : ''}`;
}

function sealAccount(tokenHex, payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(tokenHex, 'hex'), iv);
  const expires = Date.now() + MODEL_SESSION_LIFETIME_MS;
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify({ ...payload, expires })),
    cipher.final(),
  ]);
  return {
    sealedB64: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64'),
    expires,
  };
}

function unsealAccount(tokenHex, sealedB64) {
  const buf = Buffer.from(sealedB64, 'base64');
  if (buf.length < 29) return null;
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(tokenHex, 'hex'), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  try {
    const parsed = JSON.parse(
      Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'),
    );
    return parsed && typeof parsed === 'object' && Number.isSafeInteger(parsed.expires) ? parsed : null;
  } catch {
    return null;
  }
}

export function createD1ModelStore(db) {
  return {
    async saveAccount(kind, id, token, account) {
      if (!MODEL_ALLOWED_KINDS.has(kind) || !validHexToken(id) || !validHexToken(token)) {
        throw new Error('Invalid model account credentials');
      }
      if (!db) throw new Error('D1 binding DB is not configured');
      const { sealedB64, expires } = sealAccount(token, account);
      await db
        .prepare(
          `INSERT INTO model_accounts (kind, id, sealed_b64, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(kind, id, sealedB64, expires, Date.now())
        .run();
    },

    async updateAccount(kind, id, token, account) {
      if (!MODEL_ALLOWED_KINDS.has(kind) || !validHexToken(id) || !validHexToken(token)) {
        throw new Error('Invalid model account credentials');
      }
      if (!db) throw new Error('D1 binding DB is not configured');
      const { sealedB64, expires } = sealAccount(token, account);
      await db
        .prepare(
          `INSERT INTO model_accounts (kind, id, sealed_b64, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(kind, id) DO UPDATE SET
             sealed_b64 = excluded.sealed_b64,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`,
        )
        .bind(kind, id, sealedB64, expires, Date.now())
        .run();
    },

    async loadAccount(kind, id, token) {
      if (!MODEL_ALLOWED_KINDS.has(kind) || !validHexToken(id) || !validHexToken(token) || !db) {
        return null;
      }
      const row = await db
        .prepare('SELECT sealed_b64, expires_at FROM model_accounts WHERE kind = ? AND id = ?')
        .bind(kind, id)
        .first();
      if (!row?.sealed_b64) return null;
      const payload = unsealAccount(token, row.sealed_b64);
      if (!payload) return null;
      const { expires, ...account } = payload;
      if (expires <= Date.now()) {
        await db.prepare('DELETE FROM model_accounts WHERE kind = ? AND id = ?').bind(kind, id).run();
        return null;
      }
      return account;
    },

    async dropAccount(kind, id) {
      if (!MODEL_ALLOWED_KINDS.has(kind) || !validHexToken(id) || !db) return;
      await db.prepare('DELETE FROM model_accounts WHERE kind = ? AND id = ?').bind(kind, id).run();
    },

    async putPending(state, kind, payload, expiresAt = Date.now() + 10 * 60 * 1000) {
      if (!db) throw new Error('D1 binding DB is not configured');
      const now = Date.now();
      await db.prepare('DELETE FROM model_pending_signins WHERE expires_at <= ?').bind(now).run();
      await db
        .prepare(
          `INSERT OR REPLACE INTO model_pending_signins (state, kind, payload_json, expires_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(state, kind, JSON.stringify({ ...payload, kind, expires: expiresAt }), expiresAt)
        .run();
    },

    async getPending(state, kind) {
      if (!db || !state) return null;
      const row = await db
        .prepare('SELECT payload_json, expires_at FROM model_pending_signins WHERE state = ? AND kind = ?')
        .bind(state, kind)
        .first();
      if (!row?.payload_json) return null;
      if (Number(row.expires_at) <= Date.now()) {
        await db.prepare('DELETE FROM model_pending_signins WHERE state = ?').bind(state).run();
        return null;
      }
      return JSON.parse(row.payload_json);
    },

    async updatePending(state, kind, payload) {
      if (!db || !state) return;
      await db
        .prepare('UPDATE model_pending_signins SET payload_json = ? WHERE state = ? AND kind = ?')
        .bind(JSON.stringify(payload), state, kind)
        .run();
    },

    async deletePending(state) {
      if (!db || !state) return;
      await db.prepare('DELETE FROM model_pending_signins WHERE state = ?').bind(state).run();
    },
  };
}
