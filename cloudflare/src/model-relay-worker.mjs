// Web-standard Model Relay for Cloudflare Workers, backed by D1ModelStore.
// Mirrors server/model-relay.mjs across all 6 OAuth providers (chatgpt, claude, kimi, qwen, mistral, minimax).

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  modelCookieName,
  modelSessionFlags,
  newHexToken,
  parseModelCookiesWeb,
} from './d1-stores.mjs';
import {
  assertSameOriginWeb,
  readJsonBodyWeb,
  readLimitedTextWeb,
  sendApiJson,
  WorkerApiError,
} from './http.mjs';

const jsonHeaders = { accept: 'application/json' };
const MINIMAX_VERIFY_HOSTS = ['platform.minimax.io', 'platform.minimaxi.com', 'account.minimax.io', 'account.minimaxi.com'];
const MINIMAX_API_HOSTS = ['api.minimax.io', 'api.minimax.cn', 'api.minimaxi.com'];
const MINIMAX_DEFAULT_MODELS = ['MiniMax-M3.1-Flash', 'MiniMax-M3'];

const PROVIDERS = {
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
    refresh: { grant: 'refresh_token', form: (extras) => ({ client_id: '17e5f671-d194-4dfb-9706-5516cb48c098', ...extras }) },
  },
  qwen: {
    auth: 'device',
    oauthHost: 'https://auth.qwen.ai',
    clientId: 'qwen-code-cli',
    scope: 'model:invoke profile:read',
    api: 'https://api.qwen.ai/compatible-mode/v1',
    chat: 'sse',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    headers() {
      return { 'user-agent': 'QwenCLI/1.0' };
    },
    refresh: { grant: 'refresh_token', form: (extras) => ({ client_id: 'qwen-code-cli', ...extras }) },
  },
  mistral: {
    auth: 'mistral',
    consoleApi: 'https://console.mistral.ai/api',
    consoleUrl: 'https://console.mistral.ai/codestral/cli/authenticate',
    api: 'https://api.mistral.ai/v1',
    chat: 'sse',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    headers() {
      return {};
    },
  },
  chatgpt: {
    auth: 'pkce',
    issuer: 'https://auth.openai.com',
    api: 'https://api.openai.com/v1',
    chat: 'sse',
    chatPath: '/responses',
    modelsPath: '/models',
    scopes: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    headers() {
      return {};
    },
  },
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
    refresh: { grant: 'refresh_token', form: (extras) => ({ client_id: '41077d10-94b8-4194-be48-d251e9eb21b4', ...extras }) },
  },
  minimax: {
    auth: 'device-pkce',
    oauthHosts: ['https://account.minimax.io', 'https://account.minimaxi.com'],
    clientId: '659cf4c1-615c-45f6-a5f6-4bf15eb476e5',
    scope: 'openid profile coding_plan',
    api: 'https://api.minimax.io',
    chat: 'minimax',
    chatPath: '/anthropic/v1/messages',
    modelsPath: '/anthropic/v1/models?limit=100',
    headers() {
      return { 'user-agent': 'mmx-cli/1.0.29' };
    },
    refresh: { grant: 'refresh_token', form: (extras) => ({ client_id: '659cf4c1-615c-45f6-a5f6-4bf15eb476e5', ...extras }) },
  },
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256b64url = (value) => b64url(createHash('sha256').update(value).digest());

function allowedHttpsUrl(raw, hosts) {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !hosts.includes(url.hostname)) {
    return null;
  }
  return url;
}

function assertSafeHttpsUrl(raw, allowedOrigin) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? ''));
  } catch {
    throw new WorkerApiError('unavailable');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new WorkerApiError('unavailable');
  }
  if (allowedOrigin && parsed.origin !== allowedOrigin) {
    throw new WorkerApiError('unavailable');
  }
  return parsed.toString();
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
    throw new WorkerApiError(fallbackError);
  }
}

function mapStatus(status, body) {
  if (status === 429) throw new WorkerApiError('limit', 429);
  if (status === 401 || status === 403) throw new WorkerApiError('login_required', 401);
  const message = String(body?.error?.message ?? body?.error ?? '');
  if (/quota|billing|credit/i.test(message)) throw new WorkerApiError('limit', 403);
  if (status >= 400 && status < 500) throw new WorkerApiError('invalid_request', 400);
  throw new WorkerApiError('unavailable');
}

export async function handleModelRelay(
  request,
  url,
  { basePath = '/app', origin, allowedHosts = [], redirectUri, store, fetchImpl = fetch } = {},
) {
  if (basePath && !url.pathname.startsWith(basePath)) return null;
  const route = url.pathname
    .slice(basePath.length)
    .match(/^\/api\/model\/(chatgpt|claude|kimi|qwen|mistral|minimax)\/(status|models|chat|start|poll|complete|logout)$/);
  if (!route) return null;

  const [, kind, action] = route;
  const spec = PROVIDERS[kind];

  async function tokenRequest(provider, targetUrl, form) {
    const miniMax = provider === PROVIDERS.minimax;
    const response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...jsonHeaders,
        ...(miniMax && provider.headers()),
      },
      body: new URLSearchParams(form),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    const body = await readJson(response);
    if (!response.ok) {
      const message = String(body.error_description ?? body.error ?? body.message ?? '');
      if (response.status === 429) throw new WorkerApiError('limit', 429);
      if (/expired|invalid|revoked|denied/i.test(message)) throw new WorkerApiError('login_required', 401);
      throw new WorkerApiError('unavailable');
    }
    return body;
  }

  async function refreshToken(ref, account) {
    if (!spec.refresh || !account.refresh_token) throw new WorkerApiError('login_required', 401);
    const targetUrl =
      kind === 'claude'
        ? `${spec.api}/v1/oauth/token`
        : kind === 'minimax'
          ? `${spec.oauthHosts.includes(account.oauth_host) ? account.oauth_host : spec.oauthHosts[0]}/oauth2/token`
          : `${spec.oauthHost}/api/oauth/token`;
    const body = await tokenRequest(
      spec,
      targetUrl,
      spec.refresh.form({ grant_type: 'refresh_token', refresh_token: account.refresh_token }),
    );
    if (!body.access_token || (kind === 'minimax' && body.status !== 'success')) {
      throw new WorkerApiError('login_required', 401);
    }
    const updated = {
      ...account,
      access_token: body.access_token,
      ...(body.refresh_token ? { refresh_token: body.refresh_token } : {}),
      expires_at:
        kind === 'minimax'
          ? Math.floor(miniMaxExpiry(body.expired_in) / 1000)
          : Math.floor(Date.now() / 1000) + Math.max(60, Number(body.expires_in) || 3600),
      ...(kind === 'minimax' && body.resource_url ? { resource_url: body.resource_url } : {}),
    };
    await store.updateAccount(kind, ref.id, ref.token, updated);
    return updated;
  }

  async function resolveCredentials(cookies, force = false) {
    const ref = cookies[kind];
    if (!ref) throw new WorkerApiError('login_required', 401);
    const account = await store.loadAccount(kind, ref.id, ref.token);
    if (!account?.access_token) throw new WorkerApiError('login_required', 401);
    const threshold = kind === 'kimi' ? 300 : 120;
    if (force || Math.floor(Date.now() / 1000) + threshold >= account.expires_at) {
      return refreshToken(ref, account);
    }
    return account;
  }

  try {
    const originUrl = new URL(origin);
    const read = action === 'status' || action === 'models';
    if (request.method !== (read ? 'GET' : 'POST')) throw new WorkerApiError('invalid_request', 405);
    assertSameOriginWeb(request, {
      origin,
      allowedHosts,
      allowMissingOrigin: read,
      checkHost: true,
      errorCode: 'invalid_request',
    });
    if (originUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(originUrl.hostname)) {
      throw new WorkerApiError('https_required', 403);
    }

    const cookies = parseModelCookiesWeb(request.headers.get('cookie') ?? '');
    const flags = modelSessionFlags(originUrl.protocol, basePath);

    if (action === 'status') {
      const ref = cookies[kind];
      const account = ref ? await store.loadAccount(kind, ref.id, ref.token) : null;
      const extraHeaders = {};
      if (ref && !account) extraHeaders['Set-Cookie'] = `${modelCookieName(kind, ref.id)}=; Max-Age=0${flags}`;
      return sendApiJson(200, { connected: Boolean(account?.access_token), provider: kind }, extraHeaders);
    }

    if (action === 'models') {
      if (!spec.modelsPath) {
        return sendApiJson(200, kind === 'minimax' ? [...MINIMAX_DEFAULT_MODELS] : []);
      }
      const sendModels = (account) => {
        const apiBase = kind === 'minimax' ? miniMaxApi(account) : spec.api;
        return fetchImpl(`${apiBase}${spec.modelsPath}`, {
          headers: {
            accept: 'application/json',
            ...spec.headers(account.device_id),
            ...(kind === 'minimax'
              ? { 'x-api-key': account.access_token }
              : { authorization: `Bearer ${account.access_token}` }),
          },
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
        });
      };
      let response = await sendModels(await resolveCredentials(cookies));
      if (response.status === 401 || (kind === 'minimax' && response.status === 403)) {
        response = await sendModels(await resolveCredentials(cookies, true));
      }
      if (!response.ok) {
        if (kind === 'minimax' && [404, 405, 501].includes(response.status)) {
          return sendApiJson(200, [...MINIMAX_DEFAULT_MODELS]);
        }
        const payload = await response.json().catch(() => null);
        if (kind === 'minimax' && response.status === 402) throw new WorkerApiError('limit', 403);
        mapStatus(response.status, payload);
      }
      const payload = await response.json();
      if (kind === 'minimax') {
        const code = payload?.base_resp?.status_code;
        if (code !== undefined && code !== 0) {
          if ([1004, 2049].includes(code)) throw new WorkerApiError('login_required', 401);
          if ([1008, 1028, 1030, 2061].includes(code)) throw new WorkerApiError('limit', 403);
          throw new WorkerApiError('unavailable');
        }
      }
      const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
      const ids = [
        ...new Set(
          list
            .map((item) => item?.id ?? item?.slug)
            .filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 200),
        ),
      ];
      return sendApiJson(200, !ids.length && kind === 'minimax' ? [...MINIMAX_DEFAULT_MODELS] : ids);
    }

    if (action === 'chat') {
      const body = await readJsonBodyWeb(request, 8 * 1024 * 1024, {
        tooLargeCode: 'invalid_request',
        invalidJsonCode: 'invalid_request',
      });
      const account = await resolveCredentials(cookies);
      const target = (creds) => `${kind === 'minimax' ? miniMaxApi(creds) : spec.api}${spec.chatPath}`;
      const headers = {
        'content-type': 'application/json',
        accept: spec.chat === 'sse' ? 'text/event-stream' : 'application/json',
        ...spec.headers(account.device_id),
      };
      if (kind === 'minimax') headers['x-api-key'] = account.access_token;
      else headers.authorization = `Bearer ${account.access_token}`;

      const send = (creds, reqHeaders) =>
        fetchImpl(target(creds), {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(body),
          redirect: 'error',
        });
      let response = await send(account, headers);
      if (response.status === 401 || (kind === 'minimax' && response.status === 403)) {
        const fresh = await resolveCredentials(cookies, true);
        const retryHeaders = { ...headers };
        if (kind === 'minimax') retryHeaders['x-api-key'] = fresh.access_token;
        else retryHeaders.authorization = `Bearer ${fresh.access_token}`;
        response = await send(fresh, retryHeaders);
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        if (kind === 'minimax' && response.status === 402) throw new WorkerApiError('limit', 403);
        mapStatus(response.status, payload);
      }
      if (spec.chat === 'sse') {
        return new Response(response.body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
          },
        });
      }
      const text = await response.text();
      if (text.length > 8 * 1024 * 1024) throw new WorkerApiError('unavailable');
      if (kind === 'minimax') {
        const parsed = JSON.parse(text);
        const code = parsed?.base_resp?.status_code;
        if (code !== undefined && code !== 0) {
          if ([1004, 2049].includes(code)) throw new WorkerApiError('login_required', 401);
          if ([1008, 1028, 1030, 2061].includes(code)) throw new WorkerApiError('limit', 403);
          throw new WorkerApiError('unavailable');
        }
      }
      return new Response(text, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    if (action === 'start') {
      if (!spec.api) return sendApiJson(200, { mode: 'unsupported', provider: kind });
      const rawText = await readLimitedTextWeb(request, 1024, 'invalid_request');
      let requestedRegion;
      try {
        requestedRegion = JSON.parse(rawText)?.region;
      } catch {
        requestedRegion = undefined;
      }
      const region = requestedRegion === 'cn' ? 'cn' : 'global';
      const state = b64url(randomBytes(24));

      if (kind === 'minimax') {
        const oauthHost = spec.oauthHosts[region === 'cn' ? 1 : 0];
        const verifier = b64url(randomBytes(32));
        const response = await fetchImpl(`${oauthHost}/oauth2/device/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...spec.headers() },
          body: new URLSearchParams({
            client_id: spec.clientId,
            scope: spec.scope,
            state,
            code_challenge: sha256b64url(verifier),
            code_challenge_method: 'S256',
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
        });
        if (response.status === 429) throw new WorkerApiError('limit', 429);
        if (!response.ok) throw new WorkerApiError('unavailable');
        const device = await readJson(response);
        const verifyUrl = allowedHttpsUrl(device?.verification_uri, MINIMAX_VERIFY_HOSTS);
        const userCode = typeof device?.user_code === 'string' ? device.user_code.trim() : '';
        if (device?.state !== state || !verifyUrl || !/^[A-Za-z0-9-]{4,32}$/.test(userCode)) {
          throw new WorkerApiError('unavailable');
        }
        const now = Date.now();
        const intervalMs = Math.min(15_000, Math.max(1000, Number(device.interval) || 3000));
        const expiresAt = Math.min(now + 300_000, miniMaxExpiry(device.expired_in, 300_000));
        if (expiresAt <= now) throw new WorkerApiError('invalid_state', 400);
        await store.putPending(
          state,
          'minimax',
          { verifier, oauthHost, userCode, intervalMs, nextPollAt: now + intervalMs },
          expiresAt,
        );
        return sendApiJson(200, { mode: 'device', verifyUrl: verifyUrl.href, userCode, state, intervalMs, expiresAt });
      }

      if (spec.auth === 'device') {
        const deviceUrl = kind === 'kimi' ? `${spec.oauthHost}${spec.devicePath}` : `${spec.oauthHost}/api/oauth/device/code`;
        const form = kind === 'kimi' || !spec.scope ? { client_id: spec.clientId } : { client_id: spec.clientId, scope: spec.scope };
        const devHeaders = kind === 'kimi' ? spec.deviceHeaders() : {};
        const response = await fetchImpl(deviceUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...devHeaders },
          body: new URLSearchParams(form),
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
        });
        const device = await readJson(response);
        const verifyUrl = assertSafeHttpsUrl(device.verification_uri_complete ?? device.verification_uri);
        const sessionId = b64url(randomBytes(24));
        await store.putPending(sessionId, kind, {
          deviceCode: device.device_code,
          interval: Math.min(15000, Math.max(1000, Number(device.interval ?? 3) * 1000)),
          kimiHeaders: devHeaders,
        });
        return sendApiJson(200, { mode: 'device', verifyUrl, userCode: device.user_code, state: sessionId });
      }

      if (spec.auth === 'mistral') {
        const verifier = b64url(randomBytes(32));
        const challenge = sha256b64url(verifier);
        const response = await fetchImpl(`${spec.consoleApi}/vibe/sign-in`, {
          method: 'POST',
          headers: { ...jsonHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ code_challenge: challenge, code_challenge_method: 'S256' }),
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
        });
        const proc = await readJson(response);
        if (!proc.poll_url || !proc.process_id || !proc.sign_in_url) throw new WorkerApiError('unavailable');
        const consoleOrigin = new URL(spec.consoleApi).origin;
        const pollUrl = assertSafeHttpsUrl(proc.poll_url, consoleOrigin);
        const verifyUrl = assertSafeHttpsUrl(proc.sign_in_url);
        const sessionId = b64url(randomBytes(24));
        await store.putPending(sessionId, kind, { pollUrl, processId: proc.process_id, verifier });
        return sendApiJson(200, { mode: 'mistral', verifyUrl, state: sessionId });
      }

      // PKCE flow (chatgpt / claude)
      const verifier = b64url(randomBytes(48));
      await store.putPending(state, kind, { verifier });
      const signIn = { mode: 'pkce', state };
      if (kind === 'claude') {
        if (!redirectUri) throw new WorkerApiError('invalid_request', 500);
        const authorize = new URL(`${spec.consoleUrl}/oauth/authorize`);
        authorize.searchParams.set('client_id', spec.clientId);
        authorize.searchParams.set('redirect_uri', redirectUri);
        authorize.searchParams.set('response_type', 'code');
        authorize.searchParams.set('scope', spec.scope);
        authorize.searchParams.set('state', state);
        authorize.searchParams.set('code_challenge', sha256b64url(verifier));
        authorize.searchParams.set('code_challenge_method', 'S256');
        signIn.authorizeUrl = authorize.toString();
      }
      return sendApiJson(200, signIn);
    }

    if (action === 'poll' || action === 'complete') {
      const body = await readJsonBodyWeb(request, action === 'poll' ? 4096 : 8192, {
        tooLargeCode: 'invalid_request',
        invalidJsonCode: 'invalid_request',
      });
      const state = String(body.state ?? '').slice(0, 64);
      const code = action === 'complete' ? String(body.code ?? '') : undefined;
      const entry = await store.getPending(state, kind);
      if (!entry) throw new WorkerApiError('invalid_state', 400);

      let token;
      if (kind === 'minimax') {
        const now = Date.now();
        if (now < (entry.nextPollAt ?? 0)) return sendApiJson(200, { status: 'pending' });
        await store.updatePending(state, kind, { ...entry, nextPollAt: now + entry.intervalMs });
        const response = await fetchImpl(`${entry.oauthHost}/oauth2/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...spec.headers() },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            client_id: spec.clientId,
            user_code: entry.userCode,
            code_verifier: entry.verifier,
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
        });
        if (response.status === 429) {
          await store.updatePending(state, kind, { ...entry, nextPollAt: Date.now() + Math.max(entry.intervalMs, 5000) });
          return sendApiJson(200, { status: 'pending' });
        }
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500) {
            await store.deletePending(state);
            throw new WorkerApiError('invalid_state', 400);
          }
          throw new WorkerApiError('unavailable');
        }
        const tok = await readJson(response);
        if (tok?.status === 'pending') return sendApiJson(200, { status: 'pending' });
        if (tok?.status === 'success' && typeof tok.access_token === 'string' && tok.access_token) {
          token = tok;
          await store.deletePending(state);
        } else if (['expired', 'denied', 'cancelled'].includes(tok?.status)) {
          await store.deletePending(state);
          throw new WorkerApiError('invalid_state', 400);
        } else {
          throw new WorkerApiError('unavailable');
        }
      } else if (entry.deviceCode) {
        const response = await fetchImpl(`${spec.oauthHost}/api/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...jsonHeaders, ...(entry.kimiHeaders ?? {}) },
          body: new URLSearchParams({
            client_id: spec.clientId,
            device_code: entry.deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
        });
        const tokBody = await response.json().catch(() => {
          throw new WorkerApiError('unavailable');
        });
        if (tokBody.access_token) {
          token = tokBody;
          await store.deletePending(state);
        } else if (['authorization_pending', 'slow_down'].includes(String(tokBody.error)) || response.status === 200) {
          return sendApiJson(200, { status: 'pending' });
        } else {
          await store.deletePending(state);
          throw new WorkerApiError('login_required', 401);
        }
      } else if (entry.pollUrl) {
        const pollRes = await fetchImpl(entry.pollUrl, { headers: jsonHeaders, redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (!pollRes.ok) throw new WorkerApiError('unavailable');
        const payload = await pollRes.json();
        if (!payload.exchange_token) return sendApiJson(200, { status: 'pending' });
        const exchange = await fetchImpl(
          `${spec.consoleApi}/vibe/sign-in/${encodeURIComponent(entry.processId)}/exchange`,
          {
            method: 'POST',
            headers: { ...jsonHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({ exchange_token: payload.exchange_token, code_verifier: entry.verifier }),
            redirect: 'error',
            signal: AbortSignal.timeout(20000),
          },
        );
        const tokens = await readJson(exchange);
        if (!tokens.api_key) throw new WorkerApiError('login_required', 401);
        token = {
          access_token: tokens.api_key,
          refresh_token: '',
          expires_in: Math.max(3600, Number(tokens.expires_in ?? 31536000)),
        };
        await store.deletePending(state);
      } else if (entry.verifier && code) {
        const form =
          kind === 'chatgpt'
            ? {
                grant_type: 'authorization_code',
                client_id: 'dynamic_agent_client',
                code,
                code_verifier: entry.verifier,
                redirect_uri: redirectUri,
                resource: spec.api,
              }
            : {
                grant_type: 'authorization_code',
                code,
                code_verifier: entry.verifier,
                client_id: spec.clientId,
                redirect_uri: redirectUri,
                state,
              };
        let tokenUrl;
        if (kind === 'chatgpt') {
          const discoveryRes = await fetchImpl(`${spec.issuer}/.well-known/openid-configuration`, {
            redirect: 'error',
            signal: AbortSignal.timeout(15000),
          });
          if (!discoveryRes.ok) throw new WorkerApiError('unavailable');
          const discovery = await readJson(discoveryRes);
          tokenUrl = assertSafeHttpsUrl(discovery.token_endpoint, new URL(spec.issuer).origin);
        } else {
          tokenUrl = `${spec.api}/v1/oauth/token`;
        }
        token = await tokenRequest(spec, tokenUrl, form);
        await store.deletePending(state);
      } else {
        return sendApiJson(200, { status: 'pending' });
      }

      if (!token.access_token) throw new WorkerApiError('login_required', 401);
      const id = newHexToken();
      const browserToken = newHexToken();
      const account = {
        access_token: token.access_token,
        refresh_token: token.refresh_token ?? '',
        expires_at:
          kind === 'minimax'
            ? Math.floor(miniMaxExpiry(token.expired_in) / 1000)
            : Math.floor(Date.now() / 1000) + Math.max(60, Number(token.expires_in) || 3600),
        device_id: randomUUID(),
        ...(kind === 'minimax' && { oauth_host: entry.oauthHost, resource_url: token.resource_url }),
      };
      await store.saveAccount(kind, id, browserToken, account);
      return sendApiJson(
        200,
        { status: 'ok' },
        { 'Set-Cookie': `${modelCookieName(kind, id)}=${browserToken}; Max-Age=${90 * 24 * 3600}${flags}` },
      );
    }

    if (action === 'logout') {
      const ref = cookies[kind];
      const extraHeaders = {};
      if (ref) {
        if (await store.loadAccount(kind, ref.id, ref.token)) {
          await store.dropAccount(kind, ref.id);
        }
        extraHeaders['Set-Cookie'] = `${modelCookieName(kind, ref.id)}=; Max-Age=0${flags}`;
      }
      return sendApiJson(200, null, extraHeaders);
    }

    throw new WorkerApiError('invalid_request', 404);
  } catch (error) {
    const code = error instanceof WorkerApiError ? error.message : error?.name === 'TimeoutError' ? 'timeout' : 'network';
    return sendApiJson(error?.status ?? 502, { error: code });
  }
}
