const STORAGE_KEY = 'plip.apple.reading-stats-key';
const PLIP_ORIGIN = 'https://plip.ycheung.cn';

function appleOrigin() {
  const configured = import.meta.env.VITE_PLIP_APPLE_AUTH_ORIGIN;
  if (import.meta.env.DEV && ['localhost', '127.0.0.1'].includes(location.hostname)) return location.origin;
  if (!configured) return location.origin === PLIP_ORIGIN ? PLIP_ORIGIN : '';
  try {
    const url = new URL(configured);
    return url.protocol === 'https:' && url.origin === configured ? url.origin : '';
  } catch {
    return '';
  }
}

export function webAppleStatus() {
  let readingStatsKey: string | null = null;
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (value && /^daily_stats:apple:[0-9a-f]{64}$/.test(value)) readingStatsKey = value;
  } catch {
    // Keep the library accessible when browser storage is disabled.
  }
  return { supported: Boolean(appleOrigin()), readingStatsKey };
}

export async function signInWebApple() {
  const origin = appleOrigin();
  if (!origin) throw 'appleUnsupported';
  const popup = window.open('about:blank', '_blank');
  if (!popup) throw 'appleSignInFailed';
  popup.opener = null;
  const request = (path: string, headers?: HeadersInit) => fetch(origin + '/api/apple/' + path, {
    method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(12000),
  });

  try {
    const response = await request('start');
    if (!response.ok) throw 'appleSignInFailed';
    const attempt = await response.json() as { authorizationUrl: string; pollToken: string };
    const authorize = new URL(attempt.authorizationUrl);
    if (authorize.origin !== 'https://appleid.apple.com' || authorize.pathname !== '/auth/authorize'
      || authorize.username || authorize.password || !/^[A-Za-z0-9_-]{43}$/.test(attempt.pollToken)) {
      throw 'appleSignInFailed';
    }
    popup.location.replace(authorize.href);
    const deadline = Date.now() + 300_000;
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      const status = await request('status', { Authorization: 'Bearer ' + attempt.pollToken })
        .catch(() => undefined);
      if (status?.ok) {
        const result = await status.json() as { status: string; subject?: unknown };
        if (result.status === 'complete' && typeof result.subject === 'string'
          && result.subject && result.subject.length <= 255) {
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(result.subject));
          const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
          localStorage.setItem(STORAGE_KEY, 'daily_stats:apple:' + key);
          return;
        }
        if (result.status !== 'pending') throw result.status === 'cancelled' ? 'cancelled' : 'appleSignInFailed';
      } else if (status?.status === 404) {
        throw 'appleSignInFailed';
      }
      if (popup.closed) throw 'cancelled';
      if (Date.now() >= deadline) throw 'appleSignInFailed';
    }
  } finally {
    popup.close();
  }
}

export function signOutWebApple() {
  localStorage.removeItem(STORAGE_KEY);
}
