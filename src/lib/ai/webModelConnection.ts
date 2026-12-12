// Web platform bridge for OAuth model accounts: talks to the server-side relay
// (/app/api/model/*) instead of Tauri commands. Mirrors the native account API so
// the settings UI works unchanged in the browser.

export type WebModelProvider = 'chatgpt' | 'claude' | 'kimi' | 'qwen' | 'mistral' | 'minimax';

export interface WebSignInStart {
  mode: 'device' | 'mistral' | 'pkce' | 'unsupported';
  verifyUrl?: string;
  userCode?: string;
  authorizeUrl?: string;
  intervalMs?: number;
  expiresAt?: number;
  state: string;
}

async function relay<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/app/api/model/${path}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
  });
  const body = await response.json().catch(() => ({ error: 'network' }));
  if (!response.ok) throw body?.error ?? 'network';
  return body as T;
}

export function webModelStatus(provider: WebModelProvider): Promise<{ connected: boolean; provider: string }> {
  return relay(`${provider}/status`);
}

export function webModelStart(provider: WebModelProvider, region?: 'global' | 'cn', signal?: AbortSignal): Promise<WebSignInStart> {
  return relay(`${provider}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(region && region !== 'global' ? { region } : {}),
    signal,
  });
}

/** Poll a device/mistral flow; resolves 'ok' once the server sets the session cookie. */
export function webModelPoll(provider: WebModelProvider, state: string, signal?: AbortSignal): Promise<{ status: 'pending' | 'ok' }> {
  return relay(`${provider}/poll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state }),
    signal,
  });
}

/** Complete a PKCE flow with the authorization code captured from the callback URL. */
export function webModelComplete(provider: WebModelProvider, state: string, code: string): Promise<{ status: 'pending' | 'ok' }> {
  return relay(`${provider}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state, code }),
  });
}

export function webModelLogout(provider: WebModelProvider): Promise<unknown> {
  return relay(`${provider}/logout`, { method: 'POST' });
}

export function webModelModels(provider: WebModelProvider): Promise<string[]> {
  return relay(`${provider}/models`);
}

export function webModelChat<T>(provider: WebModelProvider, body: unknown, signal: AbortSignal): Promise<T> {
  return relay(`${provider}/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

/** Open the provider authorization page and return a cleanup handle. */
export function openVerifyWindow(verifyUrl: string): () => void {
  const popup = window.open(verifyUrl, '_blank', 'noopener');
  return () => popup?.close();
}

/**
 * Chat fetch bound to the server relay. Produces the same SSE Response shape as the
 * native `nativeModelFetch`, so langchainStack needs no per-platform branches.
 */
export function createWebModelFetch(provider: WebModelProvider, chatPathBody?: (body: unknown) => unknown): typeof fetch {
  return retainToolHistoryWeb(async (request, rawBody) => {
    const body = chatPathBody ? chatPathBody(rawBody) : rawBody;
    const response = await fetch(`/app/api/model/${provider}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
      signal: request.signal,
    });
    if (!response.ok) {
      const info = await response.json().catch(() => ({ error: 'network' }));
      return Response.json({ error: { message: webModelError(info?.error) } }, { status: response.status >= 400 ? response.status : 502 });
    }
    return response;
  }, 'reasoning');
}

function retainToolHistoryWeb(send: (request: Request, body: unknown) => Promise<Response>, _mode: string): typeof fetch {
  // The server relay forwards OpenAI-compatible payloads as-is; history handling on
  // the web relies on the client trimming messages, same as key-based providers.
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return request.json().then(body => send(request, body));
  }) as typeof fetch;
}

export function webModelError(code: unknown): string {
  switch (String(code)) {
    case 'login_required': return '请先连接此模型账号。';
    case 'busy': return '正在处理模型账号授权。';
    case 'limit': return '当前模型账号用量已达上限。';
    case 'timeout': return '模型响应超时，请重试。';
    case 'invalid_state': return '授权已过期，请重新连接。';
    case 'https_required': return '网页版账号授权需要 HTTPS。';
    default: return '暂时无法连接模型账号，请重试。';
  }
}
