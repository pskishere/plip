import { isTauriApp } from '../native/tauriBridge';
import { MAGPIE_CHAT_DEFAULTS } from '../../types/book';

export function magpieBaseUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, '') !== '/v1') return null;
    url.hostname = '127.0.0.1';
    return url.origin + '/v1';
  } catch {
    return null;
  }
}

// Magpie's loopback gateway is a native client endpoint. The desktop transport
// preserves streaming responses and cancellation without requiring browser CORS.
export function chatFetch(apiKey: string, loopback: boolean): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (apiKey.trim()) headers.set('Authorization', 'Bearer ' + apiKey.trim());
    else headers.delete('Authorization');
    const options = { ...init, headers };
    if (!loopback) return fetch(input, options);
    if (isTauriApp()) {
      const { fetch: nativeFetch } = await import('@tauri-apps/plugin-http');
      // An explicit proxy rule replaces the system proxy list. Exclude the
      // loopback destination so even Macs with a global proxy connect directly.
      const url = new URL(input instanceof Request ? input.url : String(input));
      return nativeFetch(input, {
        ...options, maxRedirections: 0, connectTimeout: 5_000,
        proxy: { all: { url: url.origin, noProxy: '127.0.0.1,localhost' } },
      });
    }
    if (import.meta.env.DEV && ['127.0.0.1', 'localhost'].includes(location.hostname)) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === MAGPIE_CHAT_DEFAULTS.baseUrl + '/models' || url.href === MAGPIE_CHAT_DEFAULTS.baseUrl + '/chat/completions') {
        headers.set('X-Plip-Magpie', '1');
        const path = '/api/magpie' + url.pathname;
        const target = input instanceof Request ? new Request(new URL(path, location.origin), input) : path;
        return fetch(target, { ...options, credentials: 'omit', redirect: 'error' });
      }
    }
    return fetch(input, { ...options, redirect: 'error' });
  };
}
