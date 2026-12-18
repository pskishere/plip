import { requestWebGoogleAccess } from './googleWebSignIn';
import type { CloudProvider } from './cloudProviders';
import { snapshotLimit } from './storage/cloudLibrary';
import type { UnifiedShardTransport } from './storage/unifiedSnapshotSync';
import {
  applyWebSyncLibrary, getCloudSyncApiKeys, getKV, readWebSyncLibrary, setKV,
} from './storage/db';

export type CloudSession = { provider: CloudProvider; account: string; token: string };
export type CloudSyncProgress = { queued: boolean; lastSync?: number };
type CloudFile = { id: string; name: string; version?: string; modifiedTime?: string; revision?: string };
type Storage = {
  find: (name: string) => Promise<CloudFile | undefined>;
  download: (file: CloudFile) => Promise<Response>;
  upload: (name: string, data: Uint8Array, previous?: CloudFile) => Promise<unknown>;
  shards: UnifiedShardTransport;
};

const DEFAULT_DROPBOX_APP_KEY = 'e8fct9p4h9paruc';
const appKey = import.meta.env.VITE_PLIP_DROPBOX_APP_KEY as string | undefined
  // The native app ships the same public Dropbox app key, so the web build
  // falls back to it when it was not set at build time.
  ?? DEFAULT_DROPBOX_APP_KEY;
const dropboxFlowKey = 'plip-dropbox-connect';
// The web build connects to Dropbox with PKCE right in the browser; the native
// app uses the same flow through a command of its own.
export const dropboxConfigured = Boolean(appKey);
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

// Store sync intent and its last successful time separately from the memory-only bearer token.
// The intent survives a new tab or a reopened PWA window in IndexedDB, so a
// queued sync still runs after the app restarts; lastSync stays per-tab in the
// session storage of whichever tab performed the sync.
type CloudAccount = Pick<CloudSession, 'provider' | 'account'>;
const syncProgressKey = (session: CloudAccount) => 'plip-cloud-sync:' + session.provider + ':' + session.account;
const queuedKey = (session: CloudAccount) => 'plip-cloud-queued:' + session.provider + ':' + session.account;

export function readCloudSyncProgress(session: CloudAccount): CloudSyncProgress {
  try {
    const progress = JSON.parse(sessionStorage.getItem(syncProgressKey(session)) ?? 'null');
    return {
      queued: progress?.queued === true,
      lastSync: Number.isSafeInteger(progress?.lastSync) && progress.lastSync > 0 ? progress.lastSync : undefined,
    };
  } catch {
    return { queued: false };
  }
}

export function writeCloudSyncProgress(session: CloudAccount, progress: CloudSyncProgress) {
  try {
    sessionStorage.setItem(syncProgressKey(session), JSON.stringify(progress));
  } catch {
    // Sync still works for the current page when the browser blocks session storage.
  }
}

/// The queued intent outlives the tab, so the web reader syncs on its own after
/// a restart just like the native platforms do.
export async function readCloudSyncQueued(session: CloudAccount): Promise<boolean> {
  try {
    return Boolean(await getKV<boolean>(queuedKey(session)));
  } catch {
    return false;
  }
}

export async function writeCloudSyncQueued(session: CloudAccount, queued: boolean): Promise<void> {
  try {
    await setKV(queuedKey(session), queued);
  } catch {
    // Same as above: a blocked store only delays the next automatic sync.
  }
}

export function isCloudSyncRetryable(reason: unknown) {
  return reason instanceof Error && (reason.message === 'cloud_unavailable'
    || reason.message === 'cloud_conflict');
}

export async function connectDropbox() {
  if (!appKey) throw new Error('cloud_not_configured');
  const state = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const redirect = location.origin + location.pathname;
  sessionStorage.setItem(dropboxFlowKey, JSON.stringify({ state, verifier, redirect, expires: Date.now() + 300000 }));
  const authorize = new URL('https://www.dropbox.com/oauth2/authorize');
  authorize.search = new URLSearchParams({
    client_id: appKey, response_type: 'code', redirect_uri: redirect, state,
    code_challenge_method: 'S256', code_challenge: b64url(new Uint8Array(hash)),
    scope: 'files.metadata.read files.content.read files.content.write', token_access_type: 'online',
  }).toString();
  location.assign(authorize);
}

export function hasDropboxCallback() {
  const query = new URLSearchParams(location.search);
  try { return Boolean(appKey && (query.has('code') || query.has('error')) && sessionStorage.getItem(dropboxFlowKey)); }
  catch { return false; }
}

export async function completeDropbox(): Promise<CloudSession> {
  const query = new URLSearchParams(location.search);
  const attempt = JSON.parse(sessionStorage.getItem(dropboxFlowKey) ?? 'null');
  sessionStorage.removeItem(dropboxFlowKey);
  const clean = new URL(location.href);
  for (const key of ['code', 'state', 'error', 'error_description']) clean.searchParams.delete(key);
  history.replaceState(history.state, '', clean);
  if (!appKey || !attempt || query.get('state') !== attempt.state || attempt.expires < Date.now()) {
    throw new Error('cloud_authorization_failed');
  }
  if (query.get('error') === 'access_denied') throw 'cancelled';
  const code = query.get('code');
  if (!code) throw new Error('cloud_authorization_failed');
  const response = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({ code, client_id: appKey, grant_type: 'authorization_code',
      redirect_uri: attempt.redirect, code_verifier: attempt.verifier }),
  });
  if (!response.ok) throw new Error('cloud_authorization_failed');
  const { access_token, account_id } = await response.json();
  if (typeof access_token !== 'string' || typeof account_id !== 'string' || !account_id) {
    throw new Error('cloud_authorization_failed');
  }
  return { provider: 'dropbox', token: access_token, account: account_id };
}

export async function connectDrive(): Promise<CloudSession> {
  const token = await requestWebGoogleAccess('openid https://www.googleapis.com/auth/drive.appdata');
  const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('cloud_authorization_failed');
  const user = await response.json() as { sub?: unknown };
  if (typeof user.sub !== 'string' || !user.sub || user.sub.length > 255) throw new Error('cloud_authorization_failed');
  return { provider: 'drive', token, account: user.sub };
}

function authenticated(token: string, url: URL | string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  headers.set('Authorization', 'Bearer ' + token);
  return fetch(url, { ...options, headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(120000) })
    .catch(() => { throw new Error('cloud_unavailable'); })
    .then(response => {
      if (response.status === 401) throw new Error('cloud_expired');
      if (response.status === 409) throw new Error('cloud_conflict');
      if (response.status === 429 || response.status >= 500) throw new Error('cloud_unavailable');
      if (!response.ok) throw new Error('cloud_sync_failed');
      return response;
    });
}

function driveStamp(file?: CloudFile): string {
  return file?.version || file?.modifiedTime || '';
}

function driveStorage(token: string): Storage {
  const api = 'https://www.googleapis.com/drive/v3/files';
  async function find(name: string): Promise<CloudFile | undefined> {
    const url = new URL(api);
    url.search = new URLSearchParams({
      spaces: 'appDataFolder',
      fields: 'files(id,name,version,modifiedTime)',
      q: `name = '${name.replace(/'/g, "\\'")}' and trashed = false`,
      pageSize: '10',
    }).toString();
    const page = await (await authenticated(token, url)).json() as { files?: CloudFile[] };
    return page.files?.[0];
  }
  return {
    find,
    download: file => authenticated(token, api + '/' + encodeURIComponent(file.id) + '?alt=media'),
    async upload(name, data, previous) {
      const root = 'https://www.googleapis.com/upload/drive/v3/files';
      const current = await find(name);
      if (previous) {
        if (current && driveStamp(current) !== driveStamp(previous)) {
          throw new Error('cloud_conflict');
        }
        const bytes = new Uint8Array(data.byteLength);
        bytes.set(data);
        return authenticated(token, root + '/' + encodeURIComponent(previous.id) + '?uploadType=media', {
          method: 'PATCH',
          body: new Blob([bytes], { type: 'application/octet-stream' }),
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      if (current) {
        // Another device created the unified snapshot concurrently.
        throw new Error('cloud_conflict');
      }
      const boundary = 'plip-' + crypto.randomUUID();
      const metadata = JSON.stringify({ name, parents: ['appDataFolder'] });
      const bytes = new Uint8Array(data.byteLength);
      bytes.set(data);
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
        bytes,
        `\r\n--${boundary}--\r\n`,
      ]);
      return authenticated(token, root + '?uploadType=multipart', {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
        body,
      });
    },
    shards: {
      async fetchShard(assetName) {
        const file = await find(assetName);
        if (!file) return null;
        return readBoundedBytes(await authenticated(token, api + '/' + encodeURIComponent(file.id) + '?alt=media'));
      },
      async saveShard(assetName, data) {
        const root = 'https://www.googleapis.com/upload/drive/v3/files';
        const existing = await find(assetName);
        const bytes = new Uint8Array(data.byteLength);
        bytes.set(data);
        if (existing) {
          await authenticated(token, root + '/' + encodeURIComponent(existing.id) + '?uploadType=media', {
            method: 'PATCH',
            body: new Blob([bytes], { type: 'application/octet-stream' }),
            headers: { 'Content-Type': 'application/octet-stream' },
          });
          return;
        }
        const boundary = 'plip-' + crypto.randomUUID();
        const metadata = JSON.stringify({ name: assetName, parents: ['appDataFolder'] });
        const body = new Blob([
          `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${metadata}\r\n`,
          `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
          bytes,
          `\r\n--${boundary}--\r\n`,
        ]);
        await authenticated(token, root + '?uploadType=multipart', {
          method: 'POST',
          headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
          body,
        });
      },
      async deleteShard(assetName) {
        const existing = await find(assetName);
        if (!existing) return;
        await authenticated(token, api + '/' + encodeURIComponent(existing.id), { method: 'DELETE' });
      },
    },
  };
}

function dropboxStorage(token: string): Storage {
  const api = 'https://api.dropboxapi.com/2/files/';
  const contentApi = 'https://content.dropboxapi.com/2/files/';
  type Page = { cursor: string; has_more: boolean; entries: { name: string; path_lower: string; rev: string; '.tag': string }[] };
  async function page(action: string, parameters: object): Promise<Page> {
    const response = await authenticated(token, api + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parameters),
    });
    return response.json() as Promise<Page>;
  }
  return {
    async find(name) {
      let result = await page('list_folder', { path: '' });
      for (;;) {
        const hit = result.entries.find(entry => entry['.tag'] === 'file' && entry.name === name);
        if (hit) return { id: hit.path_lower, name: hit.name, revision: hit.rev };
        if (!result.has_more) return undefined;
        result = await page('list_folder/continue', { cursor: result.cursor });
      }
    },
    download: file => authenticated(token, contentApi + 'download', {
      method: 'POST', headers: { 'Dropbox-API-Arg': JSON.stringify({ path: file.id }) },
    }),
    upload(name, data, previous) {
      const bytes = new Uint8Array(data.byteLength);
      bytes.set(data);
      return authenticated(token, contentApi + 'upload', {
        method: 'POST',
        body: new Blob([bytes], { type: 'application/octet-stream' }),
        headers: {
          'Content-Type': 'application/octet-stream',
          'Dropbox-API-Arg': JSON.stringify({
            path: '/' + name,
            mode: previous?.revision ? { '.tag': 'update', update: previous.revision } : 'add',
            autorename: false,
            mute: true,
          }),
        },
      });
    },
    shards: {
      async fetchShard(assetName) {
        try {
          const res = await authenticated(token, contentApi + 'download', {
            method: 'POST',
            headers: { 'Dropbox-API-Arg': JSON.stringify({ path: '/' + assetName }) },
          });
          return await readBoundedBytes(res);
        } catch (err) {
          if ((err as Error).message === 'cloud_conflict') return null;
          throw err;
        }
      },
      async saveShard(assetName, data) {
        const bytes = new Uint8Array(data.byteLength);
        bytes.set(data);
        await authenticated(token, contentApi + 'upload', {
          method: 'POST',
          body: new Blob([bytes], { type: 'application/octet-stream' }),
          headers: {
            'Content-Type': 'application/octet-stream',
            'Dropbox-API-Arg': JSON.stringify({
              path: '/' + assetName,
              mode: 'overwrite',
              autorename: false,
              mute: true,
            }),
          },
        });
      },
      async deleteShard(assetName) {
        try {
          await authenticated(token, api + 'delete_v2', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: '/' + assetName }),
          });
        } catch (err) {
          if ((err as Error).message === 'cloud_conflict') return;
          throw err;
        }
      },
    },
  };
}

async function readBoundedBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('invalid_cloud_library');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read().catch(() => { throw new Error('cloud_unavailable'); });
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > snapshotLimit) throw new Error('cloud_too_large');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function syncCloudLibrary(session: CloudSession) {
  const {
    createEmptyUnifiedSnapshot,
    decodeUnifiedSnapshot,
    encodeUnifiedSnapshot,
    externalizeUnifiedSnapshotShards,
    hydrateUnifiedSnapshotShards,
    mergeUnifiedSnapshot,
    unifiedSnapshotFileName,
  } = await import('./storage/unifiedSnapshotSync');
  const storage = session.provider === 'drive' ? driveStorage(session.token) : dropboxStorage(session.token);
  const name = await unifiedSnapshotFileName();
  const sync = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const [before, syncApiKeys] = await Promise.all([
        readWebSyncLibrary(session.provider + ':' + session.account),
        getCloudSyncApiKeys(),
      ]);
      const existingFile = await storage.find(name);
      const rawRemote = existingFile
        ? decodeUnifiedSnapshot(await readBoundedBytes(await storage.download(existingFile)))
        : createEmptyUnifiedSnapshot();

      const { hydrated, remoteBookHashes, remoteTransHashes } = await hydrateUnifiedSnapshotShards({
        remoteSnapshot: rawRemote,
        localEntries: before.entries,
        shards: storage.shards,
      });

      const plan = await mergeUnifiedSnapshot({
        localEntries: before.entries,
        localPrivateBooks: before.privateBooks,
        localBaseline: before.baseline,
        remoteSnapshot: hydrated,
        syncApiKeys,
      });

      const wireMerged = await externalizeUnifiedSnapshotShards({
        mergedSnapshot: plan.mergedSnapshot,
        remoteBookHashes,
        remoteTransHashes,
        shards: storage.shards,
      });
      const wireChanged = JSON.stringify(wireMerged) !== JSON.stringify(rawRemote);

      if (wireChanged || !existingFile) {
        const encoded = encodeUnifiedSnapshot(wireMerged);
        try {
          await storage.upload(name, encoded, existingFile);
        } catch (error) {
          if ((error as Error).message === 'cloud_conflict') continue;
          throw error;
        }
      }
      if (await applyWebSyncLibrary(before, plan.apply, plan.nextBaseline, plan.sent)) {
        return plan.apply.size > 0;
      }
    }
    throw new Error('cloud_conflict');
  };
  return navigator.locks.request('plip-cloud-library', sync);
}
