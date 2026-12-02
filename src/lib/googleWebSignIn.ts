import { googleAndDropboxSignInEnabled } from './accountSignIn';

const LOCAL_CLIENT_ID = '603228474633-49r9cms206ed0phk18hoi294r81si9qn.apps.googleusercontent.com';
const STORAGE_KEY = 'plip.google.reading-stats-key';
const GOOGLE_SCRIPT = 'https://accounts.google.com/gsi/client';

interface GoogleTokenClient {
  requestAccessToken(): void;
}

interface GoogleOAuth {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (response: { access_token?: string; error?: string }) => void;
    error_callback: (error: { type: string }) => void;
  }): GoogleTokenClient;
}

function oauth() {
  return (window as Window & { google?: { accounts?: { oauth2?: GoogleOAuth } } }).google?.accounts?.oauth2;
}

function clientId() {
  const registered = ['https://plip.ycheung.cn', 'http://localhost:5173', 'http://127.0.0.1:5173'];
  return import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID || (registered.includes(location.origin) ? LOCAL_CLIENT_ID : '');
}

let loading: Promise<void> | undefined;

export function prepareWebGoogle() {
  if (!clientId() || oauth()) return Promise.resolve();
  loading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GOOGLE_SCRIPT;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loading = undefined;
      script.remove();
      reject('googleSignInFailed');
    };
    document.head.append(script);
  });
  return loading;
}

export function webGoogleStatus() {
  let readingStatsKey: string | null = null;
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (value && /^daily_stats:google:[0-9a-f]{64}$/.test(value)) readingStatsKey = value;
  } catch {
    // The rest of the library remains available when browser storage is disabled.
  }
  return {
    supported: false,
    googleSupported: Boolean(clientId() && oauth()),
    provider: readingStatsKey ? 'google' as const : null,
    readingStatsKey,
    icloudSupported: false,
    icloudEnabled: false,
  };
}

export async function requestWebGoogleAccess(scope: string) {
  const google = oauth();
  const client_id = clientId();
  if (!google || !client_id) throw 'googleSignInFailed';
  return new Promise<string>((resolve, reject) => {
    google.initTokenClient({
      client_id,
      scope,
      callback: ({ access_token, error }) => {
        if (access_token && !error) resolve(access_token);
        else reject(error === 'access_denied' ? 'cancelled' : 'googleSignInFailed');
      },
      error_callback: ({ type }) => reject(type === 'popup_closed' ? 'cancelled' : 'googleSignInFailed'),
    }).requestAccessToken();
  });
}

let lastDriveSession: { provider: 'drive'; token: string; account: string } | null = null;

export function takeWebGoogleDriveSession() {
  const session = lastDriveSession;
  lastDriveSession = null;
  return session;
}

export async function signInWebGoogle() {
  if (!googleAndDropboxSignInEnabled) throw 'cancelled';
  const token = await requestWebGoogleAccess('openid profile https://www.googleapis.com/auth/drive.appdata');
  const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
  });
  if (!response.ok) throw 'googleSignInFailed';
  const user = await response.json() as { sub?: unknown };
  if (typeof user.sub !== 'string' || !user.sub || user.sub.length > 255) throw 'googleSignInFailed';
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(user.sub));
  const key = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  localStorage.setItem(STORAGE_KEY, 'daily_stats:google:' + key);
  lastDriveSession = { provider: 'drive', token, account: user.sub };
  return webGoogleStatus();
}

export function signOutWebGoogle() {
  lastDriveSession = null;
  localStorage.removeItem(STORAGE_KEY);
  return webGoogleStatus();
}
