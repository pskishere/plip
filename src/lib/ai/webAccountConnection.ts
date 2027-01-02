// Web adapter that satisfies the same `loginProviders` connection surface used by
// the native app: status/models/account actions proxied to the server relay.
import {
  webModelStatus, webModelLogout, webModelModels, webModelStart, webModelPoll, webModelComplete,
  webModelError, openVerifyWindow, type WebModelProvider, type WebSignInStart,
} from './webModelConnection';

export interface WebConnection {
  status(): Promise<{ connected: boolean; email: string | null }>;
  models(): Promise<string[]>;
  connect(notice: (value: string) => void, region?: 'global' | 'cn'): Promise<{ connected: boolean; email: string | null }>;
  disconnect(): Promise<{ connected: boolean; email: string | null }>;
  cancel(): void;
}

const map: Record<WebModelProvider, WebConnection> = {
  chatgpt: bind('chatgpt'), claude: bind('claude'), kimi: bind('kimi'),
  qwen: bind('qwen'), mistral: bind('mistral'), minimax: bind('minimax'),
};

function bind(provider: WebModelProvider): WebConnection {
  let popupClose: (() => void) | null = null;
  let cancelMiniMax: (() => void) | null = null;

  async function signInMiniMax(notice: (value: string) => void, region?: 'global' | 'cn') {
    if (cancelMiniMax) throw 'busy';
    // Open inside the login click, before the relay request consumes user activation.
    const popup = window.open('about:blank', '_blank', 'popup');
    if (popup) popup.opener = null;
    const controller = new AbortController();
    const { signal } = controller;
    const close = () => { if (popup && !popup.closed) popup.close(); };
    const cancel = () => {
      controller.abort();
      close();
    };
    cancelMiniMax = cancel;
    try {
      const start = await webModelStart('minimax', region, signal);
      signal.throwIfAborted();
      if (start.mode !== 'device' || !start.verifyUrl) throw 'unsupported';
      const verifyUrl = new URL(start.verifyUrl);
      if (verifyUrl.protocol !== 'https:') throw 'invalid_state';
      if (start.userCode) notice(start.userCode);
      notice(verifyUrl.href);
      try {
        if (popup && !popup.closed) popup.location.replace(verifyUrl.href);
      } catch {
        // The visible authorization link remains available.
      }

      const deadline = start.expiresAt ?? Date.now() + 5 * 60 * 1000;
      const interval = Math.max(1000, start.intervalMs ?? 3000);
      while (Date.now() + interval < deadline) {
        await waitForPoll(interval, signal);
        if (Date.now() >= deadline) break;
        const result = await webModelPoll('minimax', start.state, signal);
        signal.throwIfAborted();
        if (result.status === 'ok') return { connected: true, email: null };
      }
      throw 'invalid_state';
    } finally {
      close();
      if (cancelMiniMax === cancel) cancelMiniMax = null;
    }
  }

  let cancelPoll: (() => void) | null = null;

  async function signIn(notice: (value: string) => void, region?: 'global' | 'cn'): Promise<{ connected: boolean; email: string | null }> {
    const start: WebSignInStart = await webModelStart(provider, region);
    if (start.mode === 'unsupported') throw 'unsupported';
    if ((start.mode === 'device' || start.mode === 'mistral') && start.verifyUrl) {
      if (start.mode === 'device' && start.userCode) notice(start.userCode);
      notice(start.verifyUrl);
      const controller = new AbortController();
      const { signal } = controller;
      const close = openVerifyWindow(start.verifyUrl);
      popupClose = close;
      const cancel = () => {
        controller.abort('cancelled');
        close();
      };
      cancelPoll = cancel;
      // Poll until the user approves in the opened page or cancels.
      const deadline = Date.now() + 5 * 60 * 1000;
      try {
        while (Date.now() < deadline) {
          await waitForPoll(3000, signal);
          if (Date.now() >= deadline) break;
          const result = await webModelPoll(provider, start.state, signal).catch((err) => {
            if (signal.aborted || err === 'invalid_state' || err === 'login_required') throw err;
            return { status: 'pending' as const };
          });
          signal.throwIfAborted();
          if (result.status === 'ok') {
            return { connected: true, email: null };
          }
        }
        throw 'timeout';
      } finally {
        close();
        popupClose = null;
        if (cancelPoll === cancel) cancelPoll = null;
      }
    }
    // pkce: browser tab navigates to authorizeUrl; the redirect lands back on the app
    // origin with ?code=…&state=…, which completeFromCallback() consumes.
    if (start.mode === 'pkce' && start.authorizeUrl) {
      notice(start.authorizeUrl);
      window.location.assign(start.authorizeUrl);
      throw 'redirecting';
    }
    throw 'unsupported';
  }

  return {
    async status() {
      const result = await webModelStatus(provider).catch(() => ({ connected: false }));
      return { connected: result.connected, email: null };
    },
    models: () => webModelModels(provider),
    async connect(notice, region) {
      if (provider === 'minimax') return signInMiniMax(notice, region);
      try {
        return await signIn(notice, region);
      } finally {
        popupClose?.(); popupClose = null;
      }
    },
    async disconnect() {
      await webModelLogout(provider);
      return { connected: false, email: null };
    },
    cancel() {
      cancelMiniMax?.(); cancelMiniMax = null;
      cancelPoll?.(); cancelPoll = null;
      popupClose?.(); popupClose = null;
    },
  };
}

function waitForPoll(interval: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => {
      window.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, interval);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/** Consume ?code=…&state=… after a PKCE redirect back to the app origin. */
export async function completeFromCallback(): Promise<{ provider: WebModelProvider } | null> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return null;
  // Match the state against every provider's pending flow via /complete; the server
  // rejects unknown states, so try the providers that use PKCE redirects.
  for (const provider of ['claude', 'chatgpt'] as const) {
    try {
      const result = await webModelComplete(provider, state, code);
      if (result.status === 'ok') {
        url.searchParams.delete('code');
        url.searchParams.delete('state');
        window.history.replaceState({}, '', url.toString());
        return { provider };
      }
    } catch {
      // try next provider
    }
  }
  return null;
}

export const webConnections = map;
export { webModelError };
