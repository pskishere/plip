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

  async function signIn(notice: (value: string) => void, region?: 'global' | 'cn'): Promise<{ connected: boolean; email: string | null }> {
    const start: WebSignInStart = await webModelStart(provider, region);
    if (start.mode === 'unsupported') throw 'unsupported';
    if (start.mode === 'device' && start.verifyUrl) {
      if (start.userCode) notice(start.userCode);
      notice(start.verifyUrl);
      popupClose = openVerifyWindow(start.verifyUrl);
      // Poll until the user approves the code in the opened page.
      const deadline = Date.now() + 5 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise(resolve => window.setTimeout(resolve, 3000));
        const result = await webModelPoll(provider, start.state).catch(() => ({ status: 'pending' as const }));
        if (result.status === 'ok') {
          popupClose?.(); popupClose = null;
          return { connected: true, email: null };
        }
      }
      throw 'timeout';
    }
    if (start.mode === 'mistral' && start.verifyUrl) {
      notice(start.verifyUrl);
      popupClose = openVerifyWindow(start.verifyUrl);
      const deadline = Date.now() + 5 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise(resolve => window.setTimeout(resolve, 3000));
        const result = await webModelPoll(provider, start.state).catch(() => ({ status: 'pending' as const }));
        if (result.status === 'ok') {
          popupClose?.(); popupClose = null;
          return { connected: true, email: null };
        }
      }
      throw 'timeout';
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
      popupClose?.(); popupClose = null;
    },
  };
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
