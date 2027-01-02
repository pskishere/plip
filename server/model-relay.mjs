// Server-side relay of the desktop/mobile OAuth model providers for the web reader.
// Each provider mirrors its Rust implementation (src-tauri/src/*.rs): same endpoints,
// same headers, same refresh flow. Tokens stay server-side; the browser only holds an
// opaque HttpOnly cookie that addresses an encrypted record in StateDirectory.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  cookieName, dropAccount, loadAccount, newToken, parseModelCookies,
  saveAccount, sessionFlags, updateAccount, validToken,
} from './model-accounts.mjs';
import {
  ApiError,
  assertSameOrigin,
  createRequestAbort,
  readJsonBody,
  readLimitedBody,
  sendJson,
} from './http-guard.mjs';

const jsonHeaders = { accept: 'application/json' };
const MINIMAX_VERIFY_HOSTS = ['platform.minimax.io', 'platform.minimaxi.com', 'account.minimax.io', 'account.minimaxi.com'];
const MINIMAX_API_HOSTS = ['api.minimax.io', 'api.minimax.cn', 'api.minimaxi.com'];
const MINIMAX_DEFAULT_MODELS = ['MiniMax-M3.1-Flash', 'MiniMax-M3'];

/* ==================== Per-provider endpoint map (mirrors Rust) ==================== */

const PROVIDERS = {
  // src-tauri/src/kimi_cli.rs — OAuth device flow, SSE chat completions.
  kimi: {
    auth: 'device',
    oauthHost: 'https://auth.kimi.com',
    devicePath: '/api/oauth/device_authorization',
    deviceHeaders() {
      return {
        'user-agent': 'KimiCLI/1.52.0',
        'x-msh-platform': 'kimi_cli',
        'x-msh-version': '1.52.0',
        'x-msh-device-name': 'Plip',
        'x-msh-device-model': 'macOS arm64',
        'x-msh-os-version': 'macos',
        'x-msh-device-id': randomUUID(),
      };
    },
    clientId: '17e5f671-d194-4dfb-9706-5516cb48c098',
    scope: undefined,
    api: 'https://api.kimi.com/coding/v1',
    chat: 'sse',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    headers(deviceId) {
      return {
        'user-agent': 'KimiCLI/1.52.0',
        'x-msh-platform': 'kimi_cli',
        'x-msh-version': '1.52.0',
        'x-msh-device-name': 'Plip',
        'x-msh-device-model': 'macOS arm64',
        'x-msh-os-version': 'macos',
        'x-msh-device-id': deviceId,
      };
    },
    refresh: { grant: 'refresh_token', form: extras => ({ client_id: '17e5f671-d194-4dfb-9706-5516cb48c098', ...extras }) },
  },
  // src-tauri/src/qwen_cli.rs — OAuth device flow (PKCE-less form), SSE chat.
  qwen: {
    auth: 'device',
    oauthHost: 'https://auth.qwen.ai',
    clientId: 'qwen-code-cli',
    scope: 'model:invoke profile:read',
    api: 'https://api.qwen.ai/compatible-mode/v1',
    chat: 'sse',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    headers() { return { 'user-agent': 'QwenCLI/1.0' }; },
    refresh: { grant: 'refresh_token', form: extras => ({ client_id: 'qwen-code-cli', ...extras }) },
  },
  // src-tauri/src/mistral_cli.rs — console sign-in handshake (poll + exchange), SSE chat.
  mistral: {
    auth: 'mistral',
    consoleApi: 'https://console.mistral.ai/api',
    consoleUrl: 'https://console.mistral.ai/codestral/cli/authenticate',
    api: 'https://api.mistral.ai/v1',
    chat: 'sse',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    headers() { return {}; },
  },
  // src-tauri/src/chatgpt.rs — OpenAI OAuth (PKCE loopback emulated via server callback), SSE /responses.
  chatgpt: {
    auth: 'pkce',
    issuer: 'https://auth.openai.com',
    api: 'https://api.openai.com/v1',
    chat: 'sse',
    chatPath: '/responses',
    modelsPath: '/models',
    scopes: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    headers() { return {}; },
  },
  // src-tauri/src/claude.rs — platform.claude.com OAuth (PKCE), anthropic messages JSON.
  claude: {
    auth: 'pkce',
    consoleUrl: 'https://platform.claude.com',
    api: 'https://api.anthropic.com',
    clientId: '41077d10-94b8-4194-be48-d251e9eb21b4',
    scope: 'user:profile user:inference user:developer',
    chat: 'anthropic',
    chatPath: '/v1/messages',
    modelsPath: '/v1/models?limit=100',
    headers() {
      return { 'anthropic-version': '2026-10-21', 'anthropic-beta': 'oauth-2025-04-20' };
    },
    refresh: { grant: 'refresh_token', form: extras => ({ client_id: '41077d10-94b8-4194-be48-d251e9eb21b4', ...extras }) },
  },
  // src-tauri/src/minimax.rs — MiniMax OAuth device flow (PKCE + state), anthropic-style messages.
  minimax: {
    auth: 'device-pkce',
    oauthHosts: ['https://account.minimax.io', 'https://account.minimaxi.com'],
    clientId: '659cf4c1-615c-45f6-a5f6-4bf15eb476e5',
    scope: 'openid profile coding_plan',
    api: 'https://api.minimax.io',
    chat: 'minimax',
    chatPath: '/anthropic/v1/messages',
    modelsPath: '/anthropic/v1/models?limit=100',
    headers() { return { 'user-agent': 'mmx-cli/1.0.29' }; },
    refresh: { grant: 'refresh_token', form: extras => ({ client_id: '659cf4c1-615c-45f6-a5f6-4bf15eb476e5', ...extras }) },
  },
};

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
const sha256b64url = value => b64url(createHash('sha256').update(value).digest());

function allowedHttpsUrl(raw, hosts) {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  const url = URL.parse(raw);
  if (url?.protocol !== 'https:' || url.port || url.username || url.password || !hosts.includes(url.hostname)) return null;
  return url;
}

function miniMaxExpiry(raw, fallbackMs = 3_600_000) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return Date.now() + fallbackMs;
  if (value >= 1_000_000_000_000) return value;
  return (value >= 1_000_000_000 ? 0 : Date.now()) + value * 1000;
}

function miniMaxApi(account) {
  const url = allowedHttpsUrl(account.resource_url, MINIMAX_API_HOSTS);
  if (url && !url.search && !url.hash) return url.href.replace(/\/+$/, '');
  return account.oauth_host === PROVIDERS.minimax.oauthHosts[1] ? 'https://api.minimax.cn' : PROVIDERS.minimax.api;
}

async function readJson(response, fallbackError = 'unavailable') {
  try {
    return await response.json();
  } catch {
    throw new ApiError(fallbackError);
  }
}

function mapStatus(status, body) {
  if (status === 429) throw new ApiError('limit', 429);
  if (status === 401 || status === 403) throw new ApiError('login_required', 401);
  const message = String(body?.error?.message ?? body?.error ?? '');
  if (/quota|billing|credit/i.test(message)) throw new ApiError('limit', 403);
  if (status >= 400 && status < 500) throw new ApiError('invalid_request', 400);
  throw new ApiError('unavailable');
}

/* ==================== Credential resolution with refresh ==================== */

function assertSafeHttpsUrl(raw, allowedOrigin) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? ''));
  } catch {
    throw new ApiError('unavailable');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new ApiError('unavailable');
  }
  if (allowedOrigin && parsed.origin !== allowedOrigin) {
    throw new ApiError('unavailable');
  }
  return parsed.toString();
}

const inFlightRefreshes = new Map();

async function tokenRequest(provider, url, form) {
  const miniMax = provider === PROVIDERS.minimax;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...(miniMax && provider.headers()) },
    body: new URLSearchParams(form),
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  const body = await readJson(response);
  if (!response.ok) {
    const message = String(body.error_description ?? body.error ?? body.message ?? '');
    if (response.status === 429) throw new ApiError('limit', 429);
    if (/expired|invalid|revoked|denied/i.test(message)) throw new ApiError('login_required', 401);
    throw new ApiError('unavailable');
  }
  return body;
}

async function refreshToken(provider, kind, ref, account) {
  const refreshKey = `${kind}:${ref.id}`;
  const pending = inFlightRefreshes.get(refreshKey);
  if (pending) return pending;
  const run = (async () => {
    const spec = PROVIDERS[kind];
    if (!spec.refresh || !account.refresh_token) throw new ApiError('login_required', 401);
    const url = kind === 'claude'
      ? `${spec.api}/v1/oauth/token`
      : kind === 'minimax'
        ? `${spec.oauthHosts.includes(account.oauth_host) ? account.oauth_host : spec.oauthHosts[0]}/oauth2/token`
        : `${spec.oauthHost}/api/oauth/token`;
    const body = await tokenRequest(spec, url, spec.refresh.form({
      grant_type: 'refresh_token',
      refresh_token: account.refresh_token,
    }));
    if (!body.access_token || (kind === 'minimax' && body.status !== 'success')) throw new ApiError('login_required', 401);
    const updated = {
      ...account,
      access_token: body.access_token,
      ...(body.refresh_token ? { refresh_token: body.refresh_token } : {}),
      expires_at: kind === 'minimax'
        ? Math.floor(miniMaxExpiry(body.expired_in) / 1000)
        : Math.floor(Date.now() / 1000) + Math.max(60, Number(body.expires_in) || 3600),
      ...(kind === 'minimax' && body.resource_url ? { resource_url: body.resource_url } : {}),
    };
    await updateAccount(kind, ref.id, ref.token, updated);
    return updated;
  })();
  inFlightRefreshes.set(refreshKey, run);
  try {
    return await run;
  } finally {
    if (inFlightRefreshes.get(refreshKey) === run) {
      inFlightRefreshes.delete(refreshKey);
    }
  }
}

async function credentials(kind, cookies, force = false) {
  const ref = cookies[kind];
  if (!ref) throw new ApiError('login_required', 401);
  const account = await loadAccount(kind, ref.id, ref.token);
  if (!account?.access_token) throw new ApiError('login_required', 401);
  const threshold = kind === 'kimi' ? 300 : 120;
  if (force || Math.floor(Date.now() / 1000) + threshold >= account.expires_at) {
    return refreshToken(PROVIDERS[kind], kind, ref, account);
  }
  return account;
}

/* ==================== Chat relay (SSE / JSON passthrough) ==================== */

function sseResponse(upstream) {
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  });
}

async function chat(kind, cookies, body, clientSignal) {
  const spec = PROVIDERS[kind];
  const account = await credentials(kind, cookies);
  const target = creds => `${kind === 'minimax' ? miniMaxApi(creds) : spec.api}${spec.chatPath}`;
  const headers = {
    'content-type': 'application/json',
    accept: spec.chat === 'sse' ? 'text/event-stream' : 'application/json',
    ...spec.headers(account.device_id),
  };
  if (kind === 'minimax') headers['x-api-key'] = account.access_token;
  else headers.authorization = `Bearer ${account.access_token}`;

  const makeSignal = () => {
    const timeout = AbortSignal.timeout(300000);
    return clientSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([timeout, clientSignal])
      : timeout;
  };
  const send = (creds, reqHeaders) => fetch(target(creds), {
    method: 'POST', headers: reqHeaders, body: JSON.stringify(body),
    redirect: 'error',
    signal: makeSignal(),
  });
  let response = await send(account, headers);
  if (response.status === 401 || (kind === 'minimax' && response.status === 403)) {
    const fresh = await credentials(kind, cookies, true);
    const retryHeaders = { ...headers };
    if (kind === 'minimax') retryHeaders['x-api-key'] = fresh.access_token;
    else retryHeaders.authorization = `Bearer ${fresh.access_token}`;
    response = await send(fresh, retryHeaders);
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    if (kind === 'minimax') {
      console.error('[model-relay] minimax upstream HTTP error:', response.status, payload?.error?.type ?? '', payload?.error?.message ?? payload?.base_resp?.status_msg ?? '');
      if (response.status === 402) throw new ApiError('limit', 403);
    }
    mapStatus(response.status, payload);
  }
  if (spec.chat === 'sse') return sseResponse(response);
  const limit = 8 * 1024 * 1024;
  const text = await response.text();
  if (text.length > limit) throw new ApiError('unavailable');
  if (kind === 'minimax') {
    const parsed = JSON.parse(text);
    const code = parsed?.base_resp?.status_code;
    if (code !== undefined && code !== 0) {
      console.error('[model-relay] minimax upstream base_resp error:', code, parsed?.base_resp?.status_msg ?? '');
      if ([1004, 2049].includes(code)) throw new ApiError('login_required', 401);
      if ([1008, 1028, 1030, 2061].includes(code)) throw new ApiError('limit', 403);
      throw new ApiError('unavailable');
    }
  }
  return new Response(text, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

async function models(kind, cookies) {
  const spec = PROVIDERS[kind];
  if (!spec.modelsPath) {
    return kind === 'minimax' ? [...MINIMAX_DEFAULT_MODELS] : [];
  }
  const sendModels = (account) => {
    const apiBase = kind === 'minimax' ? miniMaxApi(account) : spec.api;
    return fetch(`${apiBase}${spec.modelsPath}`, {
      headers: {
        accept: 'application/json',
        ...spec.headers(account.device_id),
        ...(kind === 'minimax' ? { 'x-api-key': account.access_token } : { authorization: `Bearer ${account.access_token}` }),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
  };
  let response = await sendModels(await credentials(kind, cookies));
  if (response.status === 401 || (kind === 'minimax' && response.status === 403)) {
    response = await sendModels(await credentials(kind, cookies, true));
  }
  if (!response.ok) {
    if (kind === 'minimax' && [404, 405, 501].includes(response.status)) {
      return [...MINIMAX_DEFAULT_MODELS];
    }
    const payload = await response.json().catch(() => null);
    if (kind === 'minimax' && response.status === 402) throw new ApiError('limit', 403);
    mapStatus(response.status, payload);
  }
  const payload = await response.json();
  if (kind === 'minimax') {
    const code = payload?.base_resp?.status_code;
    if (code !== undefined && code !== 0) {
      if ([1004, 2049].includes(code)) throw new ApiError('login_required', 401);
      if ([1008, 1028, 1030, 2061].includes(code)) throw new ApiError('limit', 403);
      throw new ApiError('unavailable');
    }
  }
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
  const ids = [...new Set(
    list
      .map(item => item?.id ?? item?.slug)
      .filter(id => typeof id === 'string' && id.length > 0 && id.length <= 200),
  )];
  if (!ids.length && kind === 'minimax') return [...MINIMAX_DEFAULT_MODELS];
  return ids;
}

/* ==================== Sign-in flows ==================== */

const MAX_PENDING_SIGNINS = 1000;
const pendingSignIns = new Map(); // state -> { kind, verifier, expires, deviceCode?, oauthHost? }

function rememberPending(state, value) {
  const now = Date.now();
  for (const [key, entry] of pendingSignIns) {
    if (entry.expires <= now) pendingSignIns.delete(key);
  }
  while (pendingSignIns.size >= MAX_PENDING_SIGNINS) {
    const oldest = pendingSignIns.keys().next().value;
    if (oldest === undefined) break;
    pendingSignIns.delete(oldest);
  }
  pendingSignIns.set(state, { expires: now + 10 * 60 * 1000, ...value });
}

function startDeviceFlow(kind, spec) {
  if (kind === 'kimi') {
    return {
      url: `${spec.oauthHost}${spec.devicePath}`,
      form: { client_id: spec.clientId },
      headers: spec.deviceHeaders(),
    };
  }
  const url = `${spec.oauthHost}/api/oauth/device/code`;
  const form = spec.scope ? { client_id: spec.clientId, scope: spec.scope } : { client_id: spec.clientId };
  return { url, form, headers: {} };
}

async function beginMiniMaxSignIn(spec, region, state) {
  const oauthHost = spec.oauthHosts[region === 'cn' ? 1 : 0];
  const verifier = b64url(randomBytes(32));
  const response = await fetch(`${oauthHost}/oauth2/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...spec.headers() },
    body: new URLSearchParams({
      client_id: spec.clientId, scope: spec.scope, state,
      code_challenge: sha256b64url(verifier), code_challenge_method: 'S256',
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 429) throw new ApiError('limit', 429);
  if (!response.ok) throw new ApiError('unavailable');
  const device = await readJson(response);
  const verifyUrl = allowedHttpsUrl(device?.verification_uri, MINIMAX_VERIFY_HOSTS);
  const userCode = typeof device?.user_code === 'string' ? device.user_code.trim() : '';
  if (device?.state !== state || !verifyUrl || !/^[A-Za-z0-9-]{4,32}$/.test(userCode)) {
    throw new ApiError('unavailable');
  }
  const now = Date.now();
  const intervalMs = Math.min(15_000, Math.max(1000, Number(device.interval) || 3000));
  const expiresAt = Math.min(now + 300_000, miniMaxExpiry(device.expired_in, 300_000));
  if (expiresAt <= now) throw new ApiError('invalid_state', 400);
  rememberPending(state, {
    kind: 'minimax', verifier, oauthHost, userCode, intervalMs,
    nextPollAt: now + intervalMs, expires: expiresAt,
  });
  return { mode: 'device', verifyUrl: verifyUrl.href, userCode, state, intervalMs, expiresAt };
}

async function beginSignIn(kind, region) {
  const spec = PROVIDERS[kind];
  const state = b64url(randomBytes(24));
  if (kind === 'minimax') return beginMiniMaxSignIn(spec, region, state);
  if (spec.auth === 'device') {
    const { url, form, headers } = startDeviceFlow(kind, spec);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...headers },
      body: new URLSearchParams(form),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    const device = await readJson(response);
    const verifyUrl = assertSafeHttpsUrl(device.verification_uri_complete ?? device.verification_uri);
    const sessionId = b64url(randomBytes(24));
    rememberPending(sessionId, {
      kind,
      deviceCode: device.device_code,
      interval: Math.min(15000, Math.max(1000, Number(device.interval ?? 3) * 1000)),
      kimiHeaders: headers,
    });
    return {
      mode: 'device',
      verifyUrl,
      userCode: device.user_code,
      state: sessionId,
    };
  }
  if (spec.auth === 'mistral') {
    const verifier = b64url(randomBytes(32));
    const challenge = sha256b64url(verifier);
    const response = await fetch(`${spec.consoleApi}/vibe/sign-in`, {
      method: 'POST',
      headers: { ...jsonHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ code_challenge: challenge, code_challenge_method: 'S256' }),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    const process = await readJson(response);
    if (!process.poll_url || !process.process_id || !process.sign_in_url) throw new ApiError('unavailable');
    const consoleOrigin = new URL(spec.consoleApi).origin;
    const pollUrl = assertSafeHttpsUrl(process.poll_url, consoleOrigin);
    const verifyUrl = assertSafeHttpsUrl(process.sign_in_url);
    const sessionId = b64url(randomBytes(24));
    rememberPending(sessionId, {
      kind,
      pollUrl,
      processId: process.process_id,
      verifier,
    });
    return {
      mode: 'mistral',
      verifyUrl,
      state: sessionId,
    };
  }
  // pkce: server holds verifier; browser completes authorize in a popup and posts the code back.
  const verifier = b64url(randomBytes(48));
  rememberPending(state, { kind, verifier });
  return { mode: 'pkce', state, verifier };
}

async function mistralPollAndExchange(spec, entry) {
  const poll = await fetch(entry.pollUrl, { headers: jsonHeaders, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!poll.ok) throw new ApiError('unavailable');
  const payload = await poll.json();
  if (payload.exchange_token) {
    const exchange = await fetch(`${spec.consoleApi}/vibe/sign-in/${encodeURIComponent(entry.processId)}/exchange`, {
      method: 'POST', headers: { ...jsonHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ exchange_token: payload.exchange_token, code_verifier: entry.verifier }),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    const tokens = await readJson(exchange);
    if (!tokens.api_key) throw new ApiError('login_required', 401);
    return {
      access_token: tokens.api_key,
      refresh_token: '',
      expires_at: Math.floor(Date.now() / 1000) + Math.max(3600, Number(tokens.expires_in ?? 31536000)),
    };
  }
  return null;
}

async function pollMiniMax(spec, entry) {
  const now = Date.now();
  if (entry.polling || now < entry.nextPollAt) return null;
  entry.polling = true;
  entry.nextPollAt = now + entry.intervalMs;
  try {
    const response = await fetch(`${entry.oauthHost}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...spec.headers() },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: spec.clientId,
        user_code: entry.userCode, code_verifier: entry.verifier,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    if (response.status === 429) {
      entry.nextPollAt = Date.now() + Math.max(entry.intervalMs, 5000);
      return null;
    }
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) throw new ApiError('invalid_state', 400);
      throw new ApiError('unavailable');
    }
    const token = await readJson(response);
    if (token?.status === 'pending') return null;
    if (token?.status === 'success' && typeof token.access_token === 'string' && token.access_token) return token;
    if (['expired', 'denied', 'cancelled'].includes(token?.status)) throw new ApiError('invalid_state', 400);
    throw new ApiError('unavailable');
  } finally {
    entry.polling = false;
  }
}

async function completeSignIn(kind, state, codeOrNothing, redirectUri) {
  const entry = pendingSignIns.get(state);
  if (!entry || entry.kind !== kind) throw new ApiError('invalid_state', 400);
  if (entry.expires <= Date.now()) {
    pendingSignIns.delete(state);
    throw new ApiError('invalid_state', 400);
  }
  const spec = PROVIDERS[kind];

  let token;
  if (kind === 'minimax') {
    try {
      token = await pollMiniMax(spec, entry);
    } catch (error) {
      if (error.message === 'invalid_state') pendingSignIns.delete(state);
      throw error;
    }
    if (!token) return { status: 'pending' };
    pendingSignIns.delete(state);
  } else if (entry.deviceCode) {
    // Device flow polling: the browser repeats this call until approved.
    const pollUrl = `${spec.oauthHost}/api/oauth/token`;
    const form = { client_id: spec.clientId, device_code: entry.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' };
    const response = await fetch(pollUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...(entry.kimiHeaders ?? {}) },
      body: new URLSearchParams(form),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    const body = await response.json().catch(() => { throw new ApiError('unavailable'); });
    if (body.access_token) {
      token = body;
      pendingSignIns.delete(state);
    } else if (['authorization_pending', 'slow_down'].includes(String(body.error)) || response.status === 200) {
      return { status: 'pending' };
    } else {
      pendingSignIns.delete(state);
      throw new ApiError('login_required', 401);
    }
  } else if (entry.pollUrl) {
    token = await mistralPollAndExchange(spec, entry);
    if (!token) return { status: 'pending' };
    pendingSignIns.delete(state);
  } else if (entry.verifier && typeof codeOrNothing === 'string' && codeOrNothing) {
    // PKCE authorization-code exchange (chatgpt via OpenAI discovery, claude direct).
    const form = kind === 'chatgpt'
      ? {
        grant_type: 'authorization_code',
        client_id: 'dynamic_agent_client',
        code: codeOrNothing,
        code_verifier: entry.verifier,
        redirect_uri: redirectUri,
        resource: spec.api,
      }
      : {
        grant_type: 'authorization_code',
        code: codeOrNothing,
        code_verifier: entry.verifier,
        client_id: spec.clientId,
        redirect_uri: redirectUri,
        state,
      };
    let tokenUrl;
    if (kind === 'chatgpt') {
      const discoveryRes = await fetch(`${spec.issuer}/.well-known/openid-configuration`, {
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!discoveryRes.ok) throw new ApiError('unavailable');
      const discovery = await readJson(discoveryRes);
      tokenUrl = assertSafeHttpsUrl(discovery.token_endpoint, new URL(spec.issuer).origin);
    } else {
      tokenUrl = `${spec.api}/v1/oauth/token`;
    }
    token = await tokenRequest(spec, tokenUrl, form);
    pendingSignIns.delete(state);
  } else {
    return { status: 'pending' };
  }

  if (!token.access_token) throw new ApiError('login_required', 401);
  const id = newToken();
  const browserToken = newToken();
  const account = {
    access_token: token.access_token,
    refresh_token: token.refresh_token ?? '',
    expires_at: kind === 'minimax'
      ? Math.floor(miniMaxExpiry(token.expired_in) / 1000)
      : Math.floor(Date.now() / 1000) + Math.max(60, Number(token.expires_in) || 3600),
    device_id: randomUUID(),
    ...(kind === 'minimax' && { oauth_host: entry.oauthHost, resource_url: token.resource_url }),
  };
  await saveAccount(kind, id, browserToken, account);
  return { status: 'ok', id, token: browserToken };
}

/* ==================== HTTP wiring ==================== */

export function modelRelay(req, res, next, { basePath = '/app', origin, redirectUri } = {}) {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (basePath && !pathname.startsWith(basePath)) return next();
  const route = pathname.slice(basePath.length).match(/^\/api\/model\/(chatgpt|claude|kimi|qwen|mistral|minimax)\/(status|models|chat|start|poll|complete|logout)$/);
  if (!route) return next();
  const [, kind, action] = route;
  const spec = PROVIDERS[kind];
  res.setHeader('cache-control', 'no-store');
  (async () => {
    const originUrl = new URL(origin);
    const read = action === 'status' || action === 'models';
    if (req.method !== (read ? 'GET' : 'POST')) throw new ApiError('invalid_request', 405);
    assertSameOrigin(req, {
      origin,
      allowMissingOrigin: read,
      checkHost: true,
      errorCode: 'invalid_request',
    });
    if (originUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(originUrl.hostname)) {
      throw new ApiError('https_required', 403);
    }
    const cookies = parseModelCookies(req.headers.cookie);
    const flags = sessionFlags(originUrl.protocol, basePath);

    if (action === 'status') {
      const ref = cookies[kind];
      const account = ref ? await loadAccount(kind, ref.id, ref.token) : null;
      if (ref && !account) res.setHeader('set-cookie', `${cookieName(kind, ref.id)}=; Max-Age=0${flags}`);
      return sendJson(res, 200, { connected: Boolean(account?.access_token), provider: kind });
    }
    if (action === 'models') return sendJson(res, 200, await models(kind, cookies));
    if (action === 'chat') {
      const body = await readJsonBody(req, 8 * 1024 * 1024, {
        tooLargeCode: 'invalid_request',
        invalidJsonCode: 'invalid_request',
      });
      const { signal, cleanup } = createRequestAbort(res);
      try {
        const response = await chat(kind, cookies, body, signal);
        res.writeHead(200, Object.fromEntries(response.headers.entries()));
        return response.body ? await pipeline(Readable.fromWeb(response.body), res) : res.end();
      } finally {
        cleanup();
      }
    }
    if (action === 'start') {
      if (!spec.api) return sendJson(res, 200, { mode: 'unsupported', provider: kind });
      const requestedRegion = await readLimitedBody(req, 1024, { tooLargeCode: 'invalid_request' }).then(text => {
        try { return JSON.parse(text)?.region; } catch { return undefined; }
      });
      const region = requestedRegion === 'cn' ? 'cn' : 'global';
      const signIn = await beginSignIn(kind, region);
      if (signIn.mode === 'pkce' && kind === 'claude') {
        const authorize = new URL(`${spec.consoleUrl}/oauth/authorize`);
        if (!redirectUri) throw new ApiError('invalid_request', 500);
        authorize.searchParams.set('client_id', spec.clientId);
        authorize.searchParams.set('redirect_uri', redirectUri);
        authorize.searchParams.set('response_type', 'code');
        authorize.searchParams.set('scope', spec.scope);
        authorize.searchParams.set('state', signIn.state);
        authorize.searchParams.set('code_challenge', sha256b64url(signIn.verifier));
        authorize.searchParams.set('code_challenge_method', 'S256');
        signIn.authorizeUrl = authorize.toString();
      }
      delete signIn.verifier; // never leak the PKCE verifier to the browser
      return sendJson(res, 200, signIn);
    }
    if (action === 'poll') {
      const body = await readJsonBody(req, 4096, {
        tooLargeCode: 'invalid_request',
        invalidJsonCode: 'invalid_request',
      });
      const result = await completeSignIn(kind, String(body.state ?? '').slice(0, 64));
      if (result.status === 'pending') return sendJson(res, 200, { status: 'pending' });
      res.setHeader('set-cookie', `${cookieName(kind, result.id)}=${result.token}; Max-Age=${90 * 24 * 3600}${flags}`);
      return sendJson(res, 200, { status: 'ok' });
    }
    if (action === 'complete') {
      const body = await readJsonBody(req, 8192, {
        tooLargeCode: 'invalid_request',
        invalidJsonCode: 'invalid_request',
      });
      const result = await completeSignIn(kind, String(body.state ?? '').slice(0, 64), String(body.code ?? ''), redirectUri);
      if (result.status === 'pending') return sendJson(res, 200, { status: 'pending' });
      res.setHeader('set-cookie', `${cookieName(kind, result.id)}=${result.token}; Max-Age=${90 * 24 * 3600}${flags}`);
      return sendJson(res, 200, { status: 'ok' });
    }
    if (action === 'logout') {
      const ref = cookies[kind];
      if (ref) {
        if (await loadAccount(kind, ref.id, ref.token)) await dropAccount(kind, ref.id);
        res.setHeader('set-cookie', `${cookieName(kind, ref.id)}=; Max-Age=0${flags}`);
      }
      return sendJson(res, 200, null);
    }
    throw new ApiError('invalid_request', 404);
  })().catch(error => {
    if (res.headersSent || res.destroyed) return res.destroy();
    const code = error instanceof ApiError ? error.message : error.name === 'TimeoutError' ? 'timeout' : 'network';
    console.error(`[model-relay] ${kind}/${action} failed:`, code, error?.message ?? '', error?.cause?.message ?? '');
    sendJson(res, error.status ?? 502, { error: code });
  });
}
