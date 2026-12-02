// Server-side relay of the desktop/mobile OAuth model providers for the web reader.
// Each provider mirrors its Rust implementation (src-tauri/src/*.rs): same endpoints,
// same headers, same refresh flow. Tokens stay server-side; the browser only holds an
// opaque HttpOnly cookie that addresses an encrypted record in StateDirectory.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  cookieName, dropAccount, loadAccount, newToken, parseModelCookies,
  saveAccount, sessionFlags, updateAccount, validToken,
} from './model-accounts.mjs';

const jsonHeaders = { accept: 'application/json' };

class ApiError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.status = status;
  }
}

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
    apiHosts: ['https://api.minimax.io', 'https://api.minimaxi.com'],
    api: 'https://api.minimax.io',
    chat: 'minimax',
    chatPath: '/anthropic/v1/messages',
    modelsPath: null,
    headers() { return { 'user-agent': 'mmx-cli/1.0.29' }; },
    refresh: {
      grant: 'refresh_token',
      form: extras => ({
        client_id: '659cf4c1-615c-45f6-a5f6-4bf15eb476e5',
        code_challenge: extras.code_challenge, code_challenge_method: 'S256',
        ...extras,
      }),
    },
  },
};

export const providerIds = Object.keys(PROVIDERS);

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
const sha256b64url = value => b64url(createHash('sha256').update(value).digest());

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

async function tokenRequest(provider, url, form) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(20000),
  });
  const body = await readJson(response).catch(error => { throw error; });
  if (!response.ok) {
    const message = String(body.error_description ?? body.error ?? body.message ?? '');
    if (response.status === 429) throw new ApiError('limit', 429);
    if (/expired|invalid|revoked|denied/i.test(message)) throw new ApiError('login_required', 401);
    throw new ApiError('unavailable');
  }
  return body;
}

async function refreshToken(provider, kind, account) {
  const spec = PROVIDERS[kind];
  if (!spec.refresh || !account.refresh_token) throw new ApiError('login_required', 401);
  const url = kind === 'claude'
    ? `${spec.api}/v1/oauth/token`
    : kind === 'minimax'
      ? `${account.oauth_host}/oauth2/token`
      : `${spec.oauthHost}/api/oauth/token`;
  const body = await tokenRequest(spec, url, spec.refresh.form({
    grant_type: 'refresh_token',
    refresh_token: account.refresh_token,
  }));
  if (!body.access_token) throw new ApiError('login_required', 401);
  account.access_token = body.access_token;
  if (body.refresh_token) account.refresh_token = body.refresh_token;
  account.expires_at = Math.floor(Date.now() / 1000) + Math.max(60, Number(body.expires_in) || 3600);
  await updateAccount(kind, account.id, account.token, account);
  return account;
}

async function credentials(kind, cookies, force = false) {
  const ref = cookies[kind];
  if (!ref) throw new ApiError('login_required', 401);
  const account = await loadAccount(kind, ref.id, ref.token);
  if (!account?.access_token) throw new ApiError('login_required', 401);
  account.id = ref.id;
  account.token = ref.token;
  const threshold = kind === 'kimi' ? 300 : 120;
  if (force || Math.floor(Date.now() / 1000) + threshold >= account.expires_at) {
    return refreshToken(PROVIDERS[kind], kind, account);
  }
  return account;
}

/* ==================== Chat relay (SSE / JSON passthrough) ==================== */

function sseResponse(upstream, onError) {
  const decoder = new TextDecoder();
  let body = upstream.body;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  });
}

async function chat(kind, cookies, body) {
  const spec = PROVIDERS[kind];
  const account = await credentials(kind, cookies);
  const target = `${spec.api}${spec.chatPath}`;
  const headers = {
    'content-type': 'application/json',
    accept: spec.chat === 'sse' ? 'text/event-stream' : 'application/json',
    ...spec.headers(account.device_id),
  };
  if (kind === 'minimax') headers['x-api-key'] = account.access_token;
  else headers.authorization = `Bearer ${account.access_token}`;

  let response = await fetch(target, {
    method: 'POST', headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(300000),
  });
  if (response.status === 401) {
    const fresh = await credentials(kind, cookies, true);
    const retryHeaders = { ...headers };
    if (kind === 'minimax') retryHeaders['x-api-key'] = fresh.access_token;
    else retryHeaders.authorization = `Bearer ${fresh.access_token}`;
    response = await fetch(target, {
      method: 'POST', headers: retryHeaders, body: JSON.stringify(body),
      signal: AbortSignal.timeout(300000),
    });
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    mapStatus(response.status, payload);
  }
  if (spec.chat === 'sse') return sseResponse(response);
  const limit = 8 * 1024 * 1024;
  const text = await response.text();
  if (text.length > limit) throw new ApiError('unavailable');
  if (kind === 'minimax') {
    const code = JSON.parse(text)?.base_resp?.status_code;
    if (code !== undefined && code !== 0) {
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
    // MiniMax CLI has no models endpoint; its Rust command ships a fixed catalogue.
    return kind === 'minimax' ? ['MiniMax-M3.1-Flash', 'MiniMax-M2.1', 'MiniMax-Text-01'] : [];
  }
  const account = await credentials(kind, cookies);
  const response = await fetch(`${spec.api}${spec.modelsPath}`, {
    headers: {
      accept: 'application/json',
      ...spec.headers(account.device_id),
      ...(kind === 'minimax' ? { 'x-api-key': account.access_token } : { authorization: `Bearer ${account.access_token}` }),
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) mapStatus(response.status, await response.json().catch(() => null));
  const payload = await response.json();
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
  return list
    .map(item => item?.id ?? item?.slug)
    .filter(id => typeof id === 'string' && id.length > 0 && id.length <= 200);
}

/* ==================== Sign-in flows ==================== */

const pendingSignIns = new Map(); // state -> { kind, verifier, expires, deviceCode?, oauthHost? }

function rememberPending(state, value) {
  pendingSignIns.set(state, { ...value, expires: Date.now() + 10 * 60 * 1000 });
  for (const [key, entry] of pendingSignIns) {
    if (entry.expires <= Date.now()) pendingSignIns.delete(key);
  }
}

function startDeviceFlow(kind, spec, origin, region) {
  if (kind === 'kimi') {
    return {
      url: `${spec.oauthHost}${spec.devicePath}`,
      form: { client_id: spec.clientId },
      headers: spec.deviceHeaders(),
    };
  }
  if (kind === 'minimax') {
    const oauthHost = region === 'cn' ? spec.oauthHosts[1] : spec.oauthHosts[0];
    return {
      url: `${oauthHost}/oauth2/device/code`,
      form: { client_id: spec.clientId, scope: spec.scope, code_challenge: sha256b64url(randomBytes(32)), code_challenge_method: 'S256' },
      headers: {},
      oauthHost,
    };
  }
  const url = `${spec.oauthHost}/api/oauth/device/code`;
  const form = spec.scope ? { client_id: spec.clientId, scope: spec.scope } : { client_id: spec.clientId };
  return { url, form, headers: {} };
}

async function beginSignIn(kind, region) {
  const spec = PROVIDERS[kind];
  const state = b64url(randomBytes(24));
  if (spec.auth === 'device' || spec.auth === 'device-pkce') {
    const { url, form, headers, oauthHost } = startDeviceFlow(kind, spec, undefined, region);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...headers },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(20000),
    });
    const device = await readJson(response);
    if (!device.verification_uri_complete && !device.verification_uri) throw new ApiError('unavailable');
    const sessionId = b64url(randomBytes(24));
    rememberPending(sessionId, {
      kind,
      deviceCode: device.device_code,
      interval: Math.min(15000, Math.max(1000, Number(device.interval ?? 3) * 1000)),
      kimiHeaders: headers,
      oauthHost,
    });
    return {
      mode: 'device',
      verifyUrl: device.verification_uri_complete ?? device.verification_uri,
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
      signal: AbortSignal.timeout(20000),
    });
    const process = await readJson(response);
    if (!process.poll_url || !process.process_id || !process.sign_in_url) throw new ApiError('unavailable');
    const sessionId = b64url(randomBytes(24));
    rememberPending(sessionId, {
      kind,
      pollUrl: process.poll_url,
      processId: process.process_id,
      verifier,
    });
    return {
      mode: 'mistral',
      verifyUrl: process.sign_in_url,
      state: sessionId,
    };
  }
  // pkce: server holds verifier; browser completes authorize in a popup and posts the code back.
  const verifier = b64url(randomBytes(48));
  rememberPending(state, { kind, verifier });
  return { mode: 'pkce', state, verifier };
}

async function mistralPollAndExchange(spec, entry) {
  const poll = await fetch(entry.pollUrl, { headers: jsonHeaders, signal: AbortSignal.timeout(15000) });
  if (!poll.ok) throw new ApiError('unavailable');
  const payload = await poll.json();
  if (payload.exchange_token) {
    const exchange = await fetch(`${spec.consoleApi}/vibe/sign-in/${entry.processId}/exchange`, {
      method: 'POST', headers: { ...jsonHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ exchange_token: payload.exchange_token, code_verifier: entry.verifier }),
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

async function completeSignIn(kind, state, codeOrNothing) {
  const entry = pendingSignIns.get(state);
  if (!entry || entry.kind !== kind) throw new ApiError('invalid_state', 400);
  const spec = PROVIDERS[kind];

  let token;
  if (entry.deviceCode) {
    // Device flow polling: the browser repeats this call until approved.
    const pollUrl = kind === 'minimax'
      ? `${entry.oauthHost ?? spec.oauthHosts[0]}/oauth2/token`
      : `${spec.oauthHost}/api/oauth/token`;
    const form = { client_id: spec.clientId, device_code: entry.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' };
    const response = await fetch(pollUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...(entry.kimiHeaders ?? {}) },
      body: new URLSearchParams(form),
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
        redirect_uri: codeRedirectUri,
        resource: spec.api,
      }
      : {
        grant_type: 'authorization_code',
        code: codeOrNothing,
        code_verifier: entry.verifier,
        client_id: spec.clientId,
        redirect_uri: codeRedirectUri,
        state,
      };
    const tokenUrl = kind === 'chatgpt'
      ? (await (await fetch(`${spec.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15000) })).json()).token_endpoint
      : `${spec.api}/v1/oauth/token`;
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
    expires_at: Math.floor(Date.now() / 1000) + Math.max(60, Number(token.expires_in) || 3600),
    device_id: randomUUID(),
    oauth_host: entry.oauthHost ?? (kind === 'minimax' ? spec.oauthHosts[0] : undefined),
  };
  await saveAccount(kind, id, browserToken, account);
  return { status: 'ok', id, token: browserToken };
}

let codeRedirectUri = '';

/* ==================== HTTP wiring ==================== */

export function modelRelay(req, res, next, { basePath = '/app', origin, redirectUri } = {}) {
  const route = req.url?.slice(basePath.length).match(/^\/api\/model\/(chatgpt|claude|kimi|qwen|mistral|minimax)\/(status|models|chat|start|poll|complete|logout)$/);
  if (!route) return next();
  if (codeRedirectUri && redirectUri && codeRedirectUri !== redirectUri) return next();
  if (redirectUri) codeRedirectUri = redirectUri;
  const [, kind, action] = route;
  const spec = PROVIDERS[kind];
  res.setHeader('cache-control', 'no-store');
  (async () => {
    const originUrl = new URL(req.headers.origin || 'about:blank');
    if (originUrl.host !== req.headers.host) throw new ApiError('invalid_request', 403);
    if (originUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(originUrl.hostname)) {
      throw new ApiError('https_required', 403);
    }
    const cookies = parseModelCookies(req.headers.cookie);
    const flags = sessionFlags(originUrl.protocol, basePath);

    if (action === 'status') {
      const ref = cookies[kind];
      const account = ref ? await loadAccount(kind, ref.id, ref.token) : null;
      res.setHeader('set-cookie', ref && !account ? `${cookieName(kind, ref.id)}=; Max-Age=0${flags}` : '');
      return jsonValue(res, { connected: Boolean(account?.access_token), provider: kind });
    }
    if (action === 'models') return jsonValue(res, await models(kind, cookies));
    if (action === 'chat') {
      if (req.method !== 'POST') throw new ApiError('invalid_request', 405);
      const body = JSON.parse(await readBody(req, 8 * 1024 * 1024));
      const response = await chat(kind, cookies, body);
      res.writeHead(200, Object.fromEntries(response.headers.entries()));
      response.body?.pipe(res);
      return undefined;
    }
    if (action === 'start') {
      if (!spec.api) return jsonValue(res, { mode: 'unsupported', provider: kind });
      const requestedRegion = req.method === 'POST'
        ? await readBody(req, 1024).then(text => {
          try { return JSON.parse(text)?.region; } catch { return undefined; }
        }).catch(() => undefined)
        : undefined;
      const region = requestedRegion === 'cn' ? 'cn' : 'global';
      const signIn = await beginSignIn(kind, region);
      if (signIn.mode === 'pkce' && kind === 'claude') {
        const authorize = new URL(`${spec.consoleUrl}/oauth/authorize`);
        if (!codeRedirectUri) throw new ApiError('invalid_request', 500);
        authorize.searchParams.set('client_id', spec.clientId);
        authorize.searchParams.set('redirect_uri', codeRedirectUri);
        authorize.searchParams.set('response_type', 'code');
        authorize.searchParams.set('scope', spec.scope);
        authorize.searchParams.set('state', signIn.state);
        authorize.searchParams.set('code_challenge', sha256b64url(signIn.verifier));
        authorize.searchParams.set('code_challenge_method', 'S256');
        signIn.authorizeUrl = authorize.toString();
      }
      delete signIn.verifier; // never leak the PKCE verifier to the browser
      // chatgpt: the browser resolves /.well-known/openid-configuration itself and
      // opens authorization_endpoint with the returned state; the code comes back
      // through /complete. minimax: PKCE+state device flow already covers it, but
      // its hosted variant needs the browser, so mark unsupported on web for now.
      return jsonValue(res, signIn);
    }
    if (action === 'poll') {
      if (req.method !== 'POST') throw new ApiError('invalid_request', 405);
      const body = JSON.parse(await readBody(req, 4096));
      const result = await completeSignIn(kind, String(body.state ?? '').slice(0, 64));
      if (result.status === 'pending') return jsonValue(res, { status: 'pending' });
      res.setHeader('set-cookie', `${cookieName(kind, result.id)}=${result.token}; Max-Age=${90 * 24 * 3600}${flags}`);
      return jsonValue(res, { status: 'ok' });
    }
    if (action === 'complete') {
      if (req.method !== 'POST') throw new ApiError('invalid_request', 405);
      const body = JSON.parse(await readBody(req, 8192));
      const result = await completeSignIn(kind, String(body.state ?? '').slice(0, 64), String(body.code ?? ''));
      if (result.status === 'pending') return jsonValue(res, { status: 'pending' });
      res.setHeader('set-cookie', `${cookieName(kind, result.id)}=${result.token}; Max-Age=${90 * 24 * 3600}${flags}`);
      return jsonValue(res, { status: 'ok' });
    }
    if (action === 'logout') {
      const ref = cookies[kind];
      if (ref) {
        await dropAccount(kind, ref.id);
        res.setHeader('set-cookie', `${cookieName(kind, ref.id)}=; Max-Age=0${flags}`);
      }
      return jsonValue(res, null);
    }
    throw new ApiError('invalid_request', 404);
  })().catch(error => {
    if (res.headersSent) return res.destroy();
    const code = error instanceof ApiError ? error.message : error.name === 'TimeoutError' ? 'timeout' : 'network';
    console.error(`[model-relay] ${kind}/${action} failed:`, code, error?.message ?? '', error?.cause?.message ?? '');
    jsonValue(res, { error: code }, error.status ?? 502);
  });
}

function jsonValue(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError('invalid_request', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export { validToken };
