import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { callbackUrl, json, reply, seconds } from './plip-oauth.mjs';

const PROVIDER = 'claude-linked';
const PREFIX = `/api/${PROVIDER}`;
const CLAUDE_AUTH = 'https://auth.claude.com';
const CLAUDE_API = 'https://api.anthropic.com';
const CLAUDE_ISSUER = 'https://identity.anthropic.com/users';
const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_ATTEMPTS = 128;
const MAX_SESSIONS = 512;
const ATTEMPT_LIFETIME = 10 * 60;
const SESSION_LIFETIME = 10 * 60;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const PROFILE_ID = /^uprof_[A-Za-z0-9]{4,100}$/;
const CONNECTION_ID = /^ocon_[A-Za-z0-9]{4,100}$/;
const MODEL = /^claude-[A-Za-z0-9._-]{1,90}$/;
const JWT_ALGORITHMS = new Set(['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512']);
const random = (length = 32) => randomBytes(length).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const error = (res, status, reason) => json(res, status, { error: reason });

function httpsOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch { return false; }
}

async function readAssertion(filename, audience) {
  const file = await open(filename, 'r');
  try {
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead === buffer.length) throw new Error('Oversized client assertion');
    const assertion = buffer.subarray(0, bytesRead).toString('ascii').trim();
    const parts = assertion.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) {
      throw new Error('Invalid client assertion');
    }
    const { alg, kid } = JSON.parse(Buffer.from(parts[0], 'base64url'));
    const { aud, sub, iss, iat, exp } = JSON.parse(Buffer.from(parts[1], 'base64url'));
    if (!JWT_ALGORITHMS.has(alg) || !kid || typeof kid !== 'string' || !sub || typeof sub !== 'string'
      || typeof iss !== 'string' || !iss.startsWith('https://')
      || !(aud === audience || (Array.isArray(aud) && aud.length === 1 && aud[0] === audience))
      || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)
      || iat > seconds() + 30 || exp <= seconds() + 10 || exp <= iat || exp - iat > 3600) {
      throw new Error('Invalid client assertion claims');
    }
    // Anthropic verifies the assertion against the registered workload issuer and subject.
    return assertion;
  } finally {
    await file.close();
  }
}

function credentialStore(directory, secret) {
  const filename = join(directory, 'claude-linked.db');
  closeSync(openSync(filename, 'a', 0o600));
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE IF NOT EXISTS claude_links (
    installation TEXT PRIMARY KEY, profile TEXT NOT NULL UNIQUE, connection TEXT NOT NULL,
    expiry INTEGER NOT NULL, sealed TEXT NOT NULL
  )`);
  const encryptionKey = createHmac('sha256', secret).update(`${PROVIDER}:access-token:v1`).digest();
  const lookup = db.prepare('SELECT * FROM claude_links WHERE installation = ?');
  const profileLookup = db.prepare('SELECT installation FROM claude_links WHERE profile = ?');
  const write = db.prepare(`INSERT INTO claude_links VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(installation) DO UPDATE SET connection=excluded.connection, expiry=excluded.expiry, sealed=excluded.sealed
    WHERE claude_links.profile=excluded.profile`);
  const drop = db.prepare('DELETE FROM claude_links WHERE installation = ? AND connection = ?');
  const expire = db.prepare('UPDATE claude_links SET expiry = 0 WHERE installation = ? AND sealed = ?');
  const binding = values => Buffer.from(values.join('\0'));
  return {
    lookup: installation => lookup.get(installation),
    owner: profile => profileLookup.get(profile)?.installation,
    insert(installation, profile, connection, expiry, token) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
      cipher.setAAD(binding([installation, profile, connection, expiry]));
      const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      const sealed = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
      if (!write.run(installation, profile, connection, expiry, sealed).changes) throw new Error('Profile mapping changed');
    },
    token({ installation, profile, connection, expiry, sealed }) {
      const payload = Buffer.from(sealed, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, payload.subarray(0, 12));
      decipher.setAuthTag(payload.subarray(12, 28));
      decipher.setAAD(binding([installation, profile, connection, expiry]));
      return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString('utf8');
    },
    drop: row => drop.run(row.installation, row.connection),
    expire: row => expire.run(row.installation, row.sealed),
    close: () => db.close(),
  };
}

async function parseChat(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 512 * 1024) return null;
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks)); } catch { return null; }
  if (!input || typeof input.model !== 'string' || !MODEL.test(input.model) || !Array.isArray(input.messages)
    || !input.messages.length || input.messages.length > 200
    || input.messages.some(message => !message || !['user', 'assistant'].includes(message.role)
      || !(typeof message.content === 'string' || (Array.isArray(message.content)
        && message.content.every(block => ['text', 'tool_use', 'tool_result'].includes(block?.type)))))
    || (input.system !== undefined && typeof input.system !== 'string')
    || (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.length > 30
      || input.tools.some(tool => !tool || typeof tool.name !== 'string'
        || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || !tool.input_schema || typeof tool.input_schema !== 'object'
        || (tool.description !== undefined && typeof tool.description !== 'string'))))) return null;
  return {
    model: input.model,
    max_tokens: 4096,
    messages: input.messages.map(({ role, content }) => ({ role, content })),
    ...(input.system ? { system: input.system } : {}),
    ...(input.tools?.length ? { tools: input.tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })) } : {}),
  };
}

function callbackCookie(state, value, maxAge) {
  return `__Secure-plip-claude-${state.slice(0, 16)}=${value}; Path=${PREFIX}/callback; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function browserProofMatches(req, attempt) {
  const name = `__Secure-plip-claude-${attempt.state.slice(0, 16)}=`;
  const values = (req.headers.cookie ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(name));
  if (values.length !== 1) return false;
  const proof = values[0].slice(name.length);
  return OPAQUE.test(proof) && timingSafeEqual(Buffer.from(hash(proof)), Buffer.from(attempt.proof));
}

export function createClaudeLinkedBilling({ origin, directory, storageKey, clientId, clientAssertionFile,
  clientAudience, resolveProfile, fetchClaude = fetch } = {}) {
  const configured = httpsOrigin(origin) && typeof directory === 'string'
    && typeof storageKey === 'string' && Buffer.byteLength(storageKey) >= 32
    && typeof clientId === 'string' && /^clid_[A-Za-z0-9]{4,100}$/.test(clientId)
    && typeof clientAudience === 'string' && clientAudience.length > 0
    && typeof clientAssertionFile === 'string' && isAbsolute(clientAssertionFile)
    && typeof resolveProfile === 'function';
  const store = configured ? credentialStore(directory, storageKey) : null;
  const redirect = configured ? callbackUrl(origin + PREFIX + '/callback', PROVIDER).href : null;
  const attempts = new Map();
  const launches = new Map();
  const callbacks = new Map();
  const activeByProfile = new Map();
  const sessions = new Map();
  const sessionByInstall = new Map();
  const revocations = new Set();

  const installationId = hash;
  const bearer = req => BEARER.exec(req.headers.authorization ?? '')?.[1];
  const assertion = () => readAssertion(clientAssertionFile, clientAudience);

  async function authRequest(endpoint, body) {
    return fetchClaude(`${CLAUDE_AUTH}/v1/oauth/${endpoint}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, client_id: clientId, client_assertion_type: ASSERTION_TYPE, client_assertion: await assertion() }),
    });
  }

  function finish(attempt, result) {
    attempt.status = result;
    attempt.expires = Math.min(attempt.expires, seconds() + 60);
    launches.delete(attempt.launch);
    callbacks.delete(attempt.state);
    if (activeByProfile.get(attempt.profile) === attempt) activeByProfile.delete(attempt.profile);
  }

  function invalidateSession(installation) {
    const old = sessionByInstall.get(installation);
    if (old) sessions.delete(old);
    sessionByInstall.delete(installation);
  }

  function prune() {
    const now = seconds();
    for (const [key, attempt] of attempts) {
      if (attempt.expires > now || attempt.exchanging) continue;
      finish(attempt, 'failed');
      attempts.delete(key);
    }
    for (const session of sessions.values()) {
      if (session.expires <= now) invalidateSession(session.installation);
    }
  }

  async function start(req, res) {
    const proof = bearer(req);
    if (!proof) return error(res, 401, 'installationRequired');
    const installation = installationId(proof);
    const profile = await resolveProfile(installation);
    if (typeof profile !== 'string' || !PROFILE_ID.test(profile)) return error(res, 403, 'enrollmentRequired');
    const prior = store.lookup(installation);
    const owner = store.owner(profile);
    if ((prior && prior.profile !== profile) || (owner && owner !== installation)) return error(res, 409, 'profileAlreadyAssigned');
    if (prior?.expiry > seconds() + 10) return error(res, 409, 'alreadyConnected');
    if (revocations.has(installation) || activeByProfile.has(profile)) return error(res, 409, 'authorizationInProgress');
    if (attempts.size >= MAX_ATTEMPTS) return error(res, 503, 'tryAgainLater');

    const pollToken = random();
    const launchToken = random();
    const attempt = { installation, profile, state: random(), verifier: random(64), launch: hash(launchToken),
      status: 'pending', expires: seconds() + ATTEMPT_LIFETIME };
    attempts.set(hash(pollToken), attempt);
    activeByProfile.set(profile, attempt);
    try {
      const response = await authRequest('par', {
        response_type: 'code', redirect_uri: redirect, scope: 'billing:attribution',
        connection_type: 'organization_shared', connection_auth_target: 'platform', user_profile_id: profile,
        state: attempt.state, code_challenge: hash(attempt.verifier), code_challenge_method: 'S256',
      });
      if (!response.ok) throw new Error('Pushed authorization failed');
      const { request_uri: requestUri, expires_in: expiresIn } = await response.json();
      if (typeof requestUri !== 'string' || !requestUri || requestUri.length > 2048
        || !Number.isSafeInteger(expiresIn) || expiresIn < 1) throw new Error('Invalid pushed authorization response');
      if (attempt.status !== 'pending' || attempt.expires <= seconds()) return error(res, 409, 'authorizationCancelled');
      attempt.expires = Math.min(attempt.expires, seconds() + expiresIn);
      attempt.approvalUrl = `${CLAUDE_AUTH}/oauth/authorize?${new URLSearchParams({ client_id: clientId, request_uri: requestUri })}`;
      launches.set(attempt.launch, attempt);
      return json(res, 200, { authorizationUrl: `${origin}${PREFIX}/authorize?ticket=${launchToken}`, pollToken });
    } catch {
      finish(attempt, 'failed');
      attempts.delete(hash(pollToken));
      return error(res, 503, 'authorizationUnavailable');
    }
  }

  function openBrowser(res, query) {
    const ticket = query.get('ticket');
    const attempt = OPAQUE.test(ticket ?? '') && query.getAll('ticket').length === 1 ? launches.get(hash(ticket)) : null;
    if (!attempt) return reply(res, 400, 'This authorization request expired. Return to Plip and try again.');
    launches.delete(attempt.launch);
    const proof = random();
    attempt.proof = hash(proof);
    callbacks.set(attempt.state, attempt);
    res.setHeader('Set-Cookie', callbackCookie(attempt.state, proof, ATTEMPT_LIFETIME));
    res.setHeader('Location', attempt.approvalUrl);
    return reply(res, 303, 'Continue to Claude.');
  }

  async function receiveCallback(req, res, query) {
    if (['state', 'code', 'iss', 'error'].some(name => query.getAll(name).length > 1)) {
      return reply(res, 400, 'Invalid authorization response.');
    }
    const attempt = callbacks.get(query.get('state'));
    if (!attempt || query.get('iss') !== CLAUDE_ISSUER || !browserProofMatches(req, attempt)) {
      return reply(res, 400, 'Invalid or expired authorization response.');
    }
    callbacks.delete(attempt.state);
    res.setHeader('Set-Cookie', callbackCookie(attempt.state, '', 0));
    const code = query.get('code');
    if (query.has('error') || !code || code.length > 2048) {
      finish(attempt, 'failed');
      return reply(res, 400, 'Claude authorization was declined or unavailable. Return to Plip.');
    }
    attempt.exchanging = true;
    try {
      if (await resolveProfile(attempt.installation) !== attempt.profile) throw new Error('Enrollment changed');
      const started = seconds();
      const response = await authRequest('token', {
        grant_type: 'authorization_code', code, code_verifier: attempt.verifier, redirect_uri: redirect,
      });
      if (!response.ok) throw new Error('OAuth exchange failed');
      const { connection_id: connection, access_token: token, token_type: type, expires_in: expiresIn, scope } = await response.json();
      if (!CONNECTION_ID.test(connection) || typeof token !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(token)
        || typeof type !== 'string' || type.toLowerCase() !== 'bearer' || scope !== 'workspace:inference'
        || !Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > 3600) throw new Error('Invalid connection credential');
      store.insert(attempt.installation, attempt.profile, connection, started + expiresIn, token);
      invalidateSession(attempt.installation);
      finish(attempt, 'linked');
      return reply(res, 200, 'Claude organization linked. Return to Plip.');
    } catch {
      finish(attempt, 'failed');
      return reply(res, 502, 'Claude authorization could not be completed. Return to Plip and try again.');
    } finally {
      attempt.exchanging = false;
      attempt.expires = seconds() + 60;
    }
  }

  async function installationAction(req, res, action) {
    const proof = bearer(req);
    if (!proof) return error(res, 401, 'installationRequired');
    const installation = installationId(proof);
    const row = store.lookup(installation);
    if (action === 'session') {
      if (!row || row.expiry <= seconds() + 10 || revocations.has(installation)
        || await resolveProfile(installation) !== row.profile) return json(res, 200, { connected: false });
      invalidateSession(installation);
      if (sessions.size >= MAX_SESSIONS) return error(res, 503, 'tryAgainLater');
      const token = random();
      const key = hash(token);
      const expiresIn = Math.min(SESSION_LIFETIME, row.expiry - seconds());
      sessions.set(key, { installation, expires: seconds() + expiresIn });
      sessionByInstall.set(installation, key);
      return json(res, 200, { connected: true, token, expiresIn });
    }
    const attempt = [...activeByProfile.values()].find(item => item.installation === installation);
    if (attempt?.exchanging || revocations.has(installation)) return error(res, 409, 'authorizationInProgress');
    if (attempt) finish(attempt, 'failed');
    if (action === 'cancel' || !row) return json(res, 200, { ok: true, connected: Boolean(row?.expiry > seconds()) });
    revocations.add(installation);
    invalidateSession(installation);
    try {
      const response = await authRequest('revoke', { connection_id: row.connection });
      if (!response.ok) return error(res, 503, 'revocationUnavailable');
      store.drop(row);
      return json(res, 200, { ok: true, connected: false });
    } finally {
      revocations.delete(installation);
    }
  }

  async function claudeRequest(req, res, action) {
    const proof = bearer(req);
    const session = proof && sessions.get(hash(proof));
    const row = session && store.lookup(session.installation);
    if (!row || row.expiry <= seconds() || revocations.has(row.installation)
      || await resolveProfile(row.installation) !== row.profile) return error(res, 401, 'sessionRequired');
    const body = action === 'chat' ? await parseChat(req) : undefined;
    if (action === 'chat' && !body) return error(res, 400, 'invalidMessages');
    if (revocations.has(row.installation) || store.lookup(row.installation)?.sealed !== row.sealed) return error(res, 401, 'sessionRequired');
    const response = await fetchClaude(CLAUDE_API + (body ? '/v1/messages' : '/v1/models?limit=100'), {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(body ? 120_000 : 12_000),
      headers: { authorization: `Bearer ${store.token(row)}`, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 401) {
      store.expire(row);
      if (store.lookup(row.installation)?.sealed === row.sealed) invalidateSession(row.installation);
      return error(res, 401, 'reconnectRequired');
    }
    if ([402, 429].includes(response.status)) return error(res, response.status, 'claudeLimit');
    if (!response.ok) return error(res, 502, 'claudeRequestFailed');
    const result = await response.json();
    if (body) return json(res, 200, result);
    if (!Array.isArray(result.data)) return error(res, 502, 'claudeRequestFailed');
    return json(res, 200, { data: result.data.filter(model => typeof model?.id === 'string' && MODEL.test(model.id))
      .map(({ id }) => ({ id })) });
  }

  async function handle(req, res) {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const path = pathname.slice(PREFIX.length);
    if (!pathname.startsWith(PREFIX + '/')) return error(res, 404, 'notFound');
    if (path === '/configured' && req.method === 'GET') {
      const ready = configured && Boolean(await assertion().catch(() => null));
      return json(res, 200, { configured: ready });
    }
    if (!configured) return error(res, 503, 'claudeLinkedBillingUnconfigured');
    prune();
    try {
      if (req.method === 'GET' && path === '/authorize') return openBrowser(res, searchParams);
      if (req.method === 'GET' && path === '/callback') return await receiveCallback(req, res, searchParams);
      if (req.method === 'POST' && path === '/start') return await start(req, res);
      if (req.method === 'POST' && path === '/status') {
        const proof = bearer(req);
        const attempt = proof && attempts.get(hash(proof));
        return attempt ? json(res, 200, { status: attempt.status }) : error(res, 404, 'attemptExpired');
      }
      if (req.method === 'POST' && ['/session', '/cancel', '/disconnect'].includes(path)) return await installationAction(req, res, path.slice(1));
      if (req.method === 'POST' && ['/chat', '/models'].includes(path)) return await claudeRequest(req, res, path.slice(1));
      return error(res, 404, 'notFound');
    } catch {
      return error(res, 503, 'claudeLinkedBillingUnavailable');
    }
  }

  return { configured, handle, close: () => store?.close() };
}
