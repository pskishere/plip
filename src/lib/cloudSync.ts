import type { CloudProvider } from './cloudProviders';
import { blobPart } from './bytes';
import { bookAssetLimit } from './storage/cloudLibrary';
import type { BookShardTransport } from './storage/bookAssetSync';
import {
  assetPath,
  audiobookPackId,
  bookFolderOfPath,
  bookHash,
  BOOKS_FOLDER,
  candidatePaths,
  isSafePath,
  legacyPath,
  planLayout,
  type ListedCloudFile,
} from './storage/cloudPaths';
import {
  bookSidecarAssetName,
  bookIdFromTaskId,
  decodeBookSidecar,
  emptyBookSidecar,
  encodeBookSidecar,
  clearBookTasks,
  mergeBookSidecar,
  mergeBookTasks,
  bookStateToSidecar,
  mergeIntoBookSidecar,
  sidecarToBookState,
  tasksForBook,
  type BookSidecar,
} from './storage/bookSidecarSync';
import {
  externalizeBookShards,
  hydrateBookShards,
  syncOriginalFileShards,
  originalFileAssetName,
} from './storage/bookAssetSync';
import {
  applyWebSyncLibrary, getDesktopComputeJobsStore, getKV, getOriginalBookFile,
  listOriginalBookFileIds, readWebSyncLibrary, saveDesktopComputeJobsStore,
  saveOriginalBookFile, setKV,
} from './storage/db';
import type { LibraryChanges } from './storage/cloudLibrary';
import { normalizeDesktopComputeJobStore } from './media/desktopComputeJobsCore';
import {
  CONVERSATIONS_KEY,
  conversationsFromSynced,
  conversationsToSynced,
  mergeConversations,
  type SyncedConversationsFile,
} from './ai/agentConversations';
import { AGENT_CONVERSATIONS_ASSET } from './storage/cloudPaths';

export type CloudSession = { provider: CloudProvider; account: string; token: string };
export type CloudSyncProgress = { queued: boolean; lastSync?: number };
type CloudFile = { id: string; name: string; version?: string; modifiedTime?: string; revision?: string };
type Storage = {
  list: () => Promise<CloudFile[]>;
  download: (file: CloudFile) => Promise<Response>;
  upload: (name: string, data: Uint8Array, previous?: CloudFile) => Promise<unknown>;
  shards: BookShardTransport;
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

function dropboxStorage(token: string): Storage {
  const api = 'https://api.dropboxapi.com/2/files/';
  const contentApi = 'https://content.dropboxapi.com/2/files/';
  type Page = { cursor: string; has_more: boolean; entries: { name: string; path_lower: string; path_display: string; rev: string; '.tag': string }[] };
  async function page(action: string, parameters: object): Promise<Page> {
    const response = await authenticated(token, api + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parameters),
    });
    return response.json() as Promise<Page>;
  }
  function uploadBytes(path: string, data: Uint8Array, mode: 'add' | 'overwrite' | { '.tag': 'update'; update: string }) {
    return authenticated(token, contentApi + 'upload', {
      method: 'POST',
      body: new Blob([blobPart(data)], { type: 'application/octet-stream' }),
      headers: {
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({ path, mode, autorename: false, mute: true }),
      },
    });
  }
  /** Dropbox will not make the folders a file lives in, so they are made first. */
  async function ensureFolders(path: string) {
    const segments = path.split('/').slice(0, -1);
    let folder = '';
    for (const segment of segments) {
      folder = folder ? `${folder}/${segment}` : segment;
      if (!isSafePath(folder)) throw new Error('cloud_sync_failed');
      try {
        await authenticated(token, api + 'create_folder_v2', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: '/' + folder, autorename: false }),
        });
      } catch (err) {
        // A conflict only means the folder is already there.
        if ((err as Error).message !== 'cloud_conflict') throw err;
      }
    }
  }
  async function downloadPath(path: string): Promise<Uint8Array | null> {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    try {
      const res = await authenticated(token, contentApi + 'download', {
        method: 'POST',
        headers: { 'Dropbox-API-Arg': JSON.stringify({ path: '/' + path }) },
      });
      return await readBoundedBytes(res);
    } catch (err) {
      if ((err as Error).message === 'cloud_conflict') return null;
      throw err;
    }
  }
  async function deletePath(path: string) {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    try {
      await authenticated(token, api + 'delete_v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '/' + path }),
      });
    } catch (err) {
      if ((err as Error).message === 'cloud_conflict') return;
      throw err;
    }
  }
  return {
    async list() {
      let result = await page('list_folder', { path: '', recursive: true });
      const files: CloudFile[] = [];
      for (;;) {
        files.push(...result.entries
          .filter(entry => entry['.tag'] === 'file')
          .map(entry => ({
            id: entry.path_display ?? entry.path_lower,
            name: entry.name,
            revision: entry.rev,
          })));
        if (!result.has_more) return files;
        result = await page('list_folder/continue', { cursor: result.cursor });
      }
    },
    download: file => authenticated(token, contentApi + 'download', {
      method: 'POST', headers: { 'Dropbox-API-Arg': JSON.stringify({ path: file.id }) },
    }),
    async upload(name, data, previous) {
      const path = '/' + assetPath(name);
      await ensureFolders(path.slice(1));
      // A file an older build left at the flat root moves into its folder.
      const legacy = legacyPath(name);
      const moving = Boolean(previous && legacy && previous.id === '/' + legacy);
      const response = await uploadBytes(
        path,
        data,
        previous?.revision && !moving ? { '.tag': 'update', update: previous.revision } : 'add',
      );
      if (moving && legacy) await deletePath(legacy);
      return response;
    },
    shards: {
      async fetchShard(assetName) {
        for (const path of candidatePaths(assetName)) {
          const bytes = await downloadPath(path);
          if (bytes) return bytes;
        }
        return null;
      },
      async saveShard(assetName, data) {
        const path = assetPath(assetName);
        await ensureFolders(path);
        await uploadBytes('/' + path, data, 'overwrite');
      },
      async deleteShard(assetName) {
        for (const path of candidatePaths(assetName)) await deletePath(path);
      },
    },
  };
}

/** Resolve the private credential used for immediate notifications between devices. */
export async function cloudDeviceSecret(session: CloudSession): Promise<string> {
  const storage = dropboxStorage(session.token);
  const name = 'plip-device-channel-v1.key';
  for (let attempt = 0; attempt < 3; attempt++) {
    const bytes = await storage.shards.fetchShard(name);
    if (bytes) {
      const secret = new TextDecoder().decode(bytes);
      if (!/^[a-f0-9]{64}$/i.test(secret)) throw new Error('cloud_sync_failed');
      return secret;
    }
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
    try {
      await storage.upload(name, new TextEncoder().encode(secret));
      return secret;
    } catch (error) {
      if ((error as Error).message !== 'cloud_conflict') throw error;
    }
  }
  throw new Error('cloud_conflict');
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
      if (size > bookAssetLimit) throw new Error('cloud_too_large');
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
  const storage = dropboxStorage(session.token);
  const sync = async () => {
    // Files an older build left at the root move into the folder of their book.
    await reorganizeDropboxLayout(session.token).catch(() => {});
    syncAttempts: for (let attempt = 0; attempt < 3; attempt++) {
      const before = await readWebSyncLibrary(session.provider + ':' + session.account);
      const localTaskStore = normalizeDesktopComputeJobStore(await getDesktopComputeJobsStore());
      const localFileIds = new Set(await listOriginalBookFileIds());
      const remoteFiles = (await storage.list()).filter(file => file.name.startsWith('plip-book-v2-') && file.name.endsWith('.json'));
      const remote = new Map<string, { file: CloudFile; sidecar: BookSidecar }>();
      for (const file of remoteFiles) {
        const sidecar = decodeBookSidecar(await readBoundedBytes(await storage.download(file)));
        const expected = await bookSidecarAssetName(sidecar.book_id);
        if (expected !== file.name) throw new Error('invalid_cloud_library');
        remote.set(sidecar.book_id, { file, sidecar });
      }

      const bookIds = new Set<string>();
      for (const [key] of before.entries) if (key.startsWith('b:')) bookIds.add(key.slice(2));
      for (const key of Object.keys(before.baseline.records ?? {})) if (key.startsWith('b:')) bookIds.add(key.slice(2));
      for (const bookId of before.privateBooks) bookIds.add(bookId);
      for (const bookId of remote.keys()) bookIds.add(bookId);
      for (const id of Object.keys(localTaskStore.removedJobs ?? {})) {
        const bookId = bookIdFromTaskId(id);
        if (bookId) bookIds.add(bookId);
      }

      const changes: LibraryChanges = new Map();
      const nextRecords = Object.fromEntries(Object.entries(before.baseline.records ?? {}).filter(([key]) => /^(b|a|m|t):/.test(key)));
      const sent = {};
      const mergedTaskStores = new Map<string, ReturnType<typeof normalizeDesktopComputeJobStore>>();
      for (const bookId of bookIds) {
        const localBook = before.entries.get(`b:${bookId}`);
        const hasBaseline = Object.hasOwn(before.baseline.records ?? {}, `b:${bookId}`);
        const remoteRow = remote.get(bookId);
        let sidecar = remoteRow?.sidecar;
        if (!sidecar && !localBook && !hasBaseline && !Object.keys(tasksForBook(localTaskStore, bookId).removedJobs ?? {}).length) continue;
        if (!sidecar) {
          sidecar = emptyBookSidecar(bookId);
          if (!localBook && hasBaseline) {
            sidecar.entries[`b:${bookId}`] = { book: bookId, revision: Date.now(), data: null };
          }
        }

        const hydrated = await hydrateBookShards({
          remoteState: sidecarToBookState(sidecar),
          localEntries: before.entries,
          shards: storage.shards,
        });
        const plan = await mergeBookSidecar({
          bookId,
          localEntries: before.entries,
          localPrivate: before.privateBooks.has(bookId),
          localBaseline: before.baseline,
          remote: bookStateToSidecar(hydrated.hydrated, bookId),
        });
        const mergedTasks = plan.mergedState.entries[`b:${bookId}`]?.data === null
          ? clearBookTasks(mergeBookTasks(sidecar.tasks, tasksForBook(localTaskStore, bookId)))
          : mergeBookTasks(sidecar.tasks, tasksForBook(localTaskStore, bookId));
        mergedTaskStores.set(bookId, mergedTasks);
        await syncOriginalFileShards({
          mergedState: plan.mergedState,
          shards: storage.shards,
          listLocalFiles: async () => localFileIds.has(bookId) ? [bookId] : [],
          readLocalFile: async (id) => {
            const file = await getOriginalBookFile(id);
            return file ? { ext: file.ext, bytes: new Uint8Array(await file.blob.arrayBuffer()) } : null;
          },
          writeLocalFile: async (id, ext, bytes) => {
            await saveOriginalBookFile(id, ext, new Blob([blobPart(bytes)]));
          },
        });
        const wire = await externalizeBookShards({
          mergedState: plan.mergedState,
          remoteBookHashes: hydrated.remoteBookHashes,
          remoteTransHashes: hydrated.remoteTransHashes,
          remotePdfHashes: hydrated.remotePdfHashes,
          remoteComicBooks: hydrated.remoteComicBooks,
          shards: storage.shards,
        });
        const isDeleted = plan.mergedState.entries[`b:${bookId}`]?.data === null;
        const nextSidecar = mergeIntoBookSidecar(sidecar, wire, bookId, {
          tasks: mergedTasks,
          clearPlugins: isDeleted,
        });
        const changedWire = JSON.stringify(nextSidecar) !== JSON.stringify(sidecar);
        if (changedWire || !remoteRow) {
          try {
            await storage.upload(
              await bookSidecarAssetName(bookId),
              encodeBookSidecar(nextSidecar),
              remoteRow?.file,
            );
          } catch (error) {
            if ((error as Error).message === 'cloud_conflict') continue syncAttempts;
            throw error;
          }
        }
        if (nextSidecar.entries[`b:${bookId}`]?.data === null) {
          const previous = sidecar.entries[`b:${bookId}`]?.data;
          if (previous?.kind === 'book') {
            const meta = JSON.parse(previous.meta) as { originalAsset?: string };
            const asset = meta.originalAsset;
            const ext = asset?.split('.').pop();
            if (asset && ext && asset === await originalFileAssetName(bookId, ext)) {
              await storage.shards.deleteShard?.(asset).catch(() => {});
            }
          }
        }
        Object.assign(sent, plan.sent);
        for (const [key, value] of plan.apply) changes.set(key, value);
        for (const key of Object.keys(nextRecords)) {
          if (key === `b:${bookId}` || key.startsWith('a:') || key.startsWith('m:') || key.startsWith('t:')) {
            const record = before.entries.get(key);
            if (key === `b:${bookId}` || record && (record.kind === 'annotation' || record.kind === 'bookmark' || record.kind === 'translation') && (record.kind === 'translation' ? record.bookId === bookId : record.value.bookId === bookId)) delete nextRecords[key];
          }
        }
        Object.assign(nextRecords, plan.nextBaseline.records);
      }
      const applied = await applyWebSyncLibrary(
        before,
        changes,
        { records: nextRecords, privateBooks: [...before.privateBooks] },
        sent,
      );
      if (!applied) continue syncAttempts;
      const keptJobs = localTaskStore.jobs.filter((job) => !bookIds.has(job.bookId));
      const keptRemoved = Object.fromEntries(
        Object.entries(localTaskStore.removedJobs ?? {}).filter(([id]) =>
          ![...mergedTaskStores.values()].some((store) => Object.hasOwn(store.removedJobs ?? {}, id))),
      );
      const mergedJobs = [...keptJobs];
      const mergedRemoved: Record<string, number> = { ...keptRemoved };
      for (const store of mergedTaskStores.values()) {
        mergedJobs.push(...store.jobs);
        Object.assign(mergedRemoved, store.removedJobs ?? {});
      }
      await saveDesktopComputeJobsStore(normalizeDesktopComputeJobStore({
        updatedAt: Math.max(localTaskStore.updatedAt, ...[...mergedTaskStores.values()].map((store) => store.updatedAt), 0),
        jobs: mergedJobs,
        ...(Object.keys(mergedRemoved).length ? { removedJobs: mergedRemoved } : {}),
      }));
      await syncAgentConversations(storage);
      return changes.size > 0;
    }
    throw new Error('cloud_conflict');
  };
  return navigator.locks.request('plip-cloud-library', sync);
}

/**
 * Move the files an older build left at the root into the folder they belong to.
 *
 * A flat copy is deleted only when the folder already holds a file of the same size.
 */
async function reorganizeDropboxLayout(token: string) {
  const api = 'https://api.dropboxapi.com/2/files/';
  const contentApi = 'https://content.dropboxapi.com/2/files/';
  type Entry = { name: string; path_display?: string; path_lower?: string; size?: number; server_modified?: string; '.tag': string };
  async function post(action: string, parameters: object) {
    const response = await authenticated(token, api + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parameters),
    });
    return response.json() as Promise<Record<string, unknown>>;
  }
  const files: ListedCloudFile[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = cursor
      ? await post('list_folder/continue', { cursor })
      : await post('list_folder', { path: '', recursive: true });
    const entries = Array.isArray(page.entries) ? page.entries as Entry[] : [];
    for (const entry of entries) {
      if (entry['.tag'] !== 'file' || !entry.name.startsWith('plip-')) continue;
      const path = (entry.path_display ?? entry.path_lower ?? entry.name).replace(/^\//, '');
      files.push({ name: entry.name, path, size: entry.size ?? 0, modified: entry.server_modified ?? '' });
    }
    if (!page.has_more) break;
    cursor = String(page.cursor ?? '');
    if (!cursor) break;
  }
  const voiceFolders: Record<string, string> = {};
  const manifests: { packId: string; path: string }[] = [];
  for (const file of files) {
    const packId = audiobookPackId(file.name);
    if (!packId) continue;
    const folder = bookFolderOfPath(file.path);
    if (folder) voiceFolders[packId] = folder;
    else if (file.name.endsWith('-manifest.json')) manifests.push({ packId, path: file.path });
  }
  for (const manifest of manifests) {
    if (voiceFolders[manifest.packId] || !isSafePath(manifest.path)) continue;
    try {
      const response = await authenticated(token, contentApi + 'download', {
        method: 'POST',
        headers: { 'Dropbox-API-Arg': JSON.stringify({ path: '/' + manifest.path }) },
      });
      const parsed = JSON.parse(new TextDecoder().decode(await readBoundedBytes(response))) as { bookId?: string };
      if (parsed.bookId) voiceFolders[manifest.packId] = `${BOOKS_FOLDER}/${await bookHash(parsed.bookId)}`;
    } catch { /* a missing manifest does not stop the rest */ }
  }
  const plan = planLayout(files, voiceFolders);
  if (!plan.moves.length && !plan.replaces.length && !plan.merges.length && !plan.removals.length) return;
  const made = new Set<string>();
  for (const move of plan.moves) {
    if (!isSafePath(move.from) || !isSafePath(move.to)) continue;
    const segments = move.to.split('/').slice(0, -1);
    let folder = '';
    for (const segment of segments) {
      folder = folder ? `${folder}/${segment}` : segment;
      if (made.has(folder)) continue;
      try {
        await post('create_folder_v2', { path: '/' + folder, autorename: false });
      } catch (error) {
        if ((error as Error).message !== 'cloud_conflict') throw error;
      }
      made.add(folder);
    }
  }
  async function batch(action: string, check: string, entries: object[]) {
    for (let index = 0; index < entries.length; index += 200) {
      let result = await post(action, action.startsWith('move')
        ? { entries: entries.slice(index, index + 200), autorename: false }
        : { entries: entries.slice(index, index + 200) });
      const job = result['.tag'] === 'async_job_id' ? String(result.async_job_id ?? '') : '';
      for (let wait = 0; job && result['.tag'] !== 'complete' && wait < 60; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        result = await post(check, { async_job_id: job });
      }
    }
  }
  await batch('move_batch_v2', 'move_batch/check_v2', plan.moves.map((move) => ({
    from_path: '/' + move.from, to_path: '/' + move.to,
  })));
  await batch('delete_batch', 'delete_batch/check', plan.replaces.filter((move) => isSafePath(move.to)).map((move) => ({ path: '/' + move.to })));
  await batch('move_batch_v2', 'move_batch/check_v2', plan.replaces.map((move) => ({
    from_path: '/' + move.from, to_path: '/' + move.to,
  })));
  for (const merge of plan.merges) {
    if (!isSafePath(merge.from) || !isSafePath(merge.to)) continue;
    const home = await downloadJson(merge.to);
    const flat = await downloadJson(merge.from);
    if (!home || !flat) continue;
    await uploadBytes('/' + merge.to, new TextEncoder().encode(JSON.stringify(mergeBookRecord(home, flat))), 'overwrite');
    await batch('delete_batch', 'delete_batch/check', [{ path: '/' + merge.from }]);
  }
  await batch('delete_batch', 'delete_batch/check', plan.removals.filter(isSafePath).map((path) => ({ path: '/' + path })));

  async function downloadJson(path: string): Promise<Record<string, unknown> | null> {
    try {
      const response = await authenticated(token, contentApi + 'download', {
        method: 'POST',
        headers: { 'Dropbox-API-Arg': JSON.stringify({ path: '/' + path }) },
      });
      return JSON.parse(new TextDecoder().decode(await readBoundedBytes(response))) as Record<string, unknown>;
    } catch { return null; }
  }
  function uploadBytes(path: string, data: Uint8Array, mode: 'overwrite') {
    return authenticated(token, contentApi + 'upload', {
      method: 'POST',
      body: new Blob([blobPart(data)], { type: 'application/octet-stream' }),
      headers: {
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({ path, mode, autorename: false, mute: true }),
      },
    });
  }
}

function mergeRevisionMaps(home: unknown, flat: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = home && typeof home === 'object' ? { ...(home as Record<string, unknown>) } : {};
  if (!flat || typeof flat !== 'object') return out;
  const revision = (item: unknown) => {
    const value = item && typeof item === 'object' ? (item as { revision?: unknown }).revision : 0;
    return typeof value === 'number' ? value : 0;
  };
  for (const [key, value] of Object.entries(flat as Record<string, unknown>)) {
    if (!(key in out) || revision(value) > revision(out[key])) out[key] = value;
  }
  return out;
}

function mergeBookRecord(home: Record<string, unknown>, flat: Record<string, unknown>): Record<string, unknown> {
  const out = { ...home };
  for (const field of ['entries', 'translations', 'translation_shards'] as const) {
    if (home[field] == null && flat[field] == null) continue;
    out[field] = mergeRevisionMaps(home[field], flat[field]);
  }
  const updated = (record: Record<string, unknown>) => {
    const tasks = record.tasks as { updatedAt?: unknown } | undefined;
    return tasks && typeof tasks.updatedAt === 'number' ? tasks.updatedAt : 0;
  };
  if (updated(flat) > updated(home) && flat.tasks) out.tasks = flat.tasks;
  return out;
}

/**
 * Upload this device's AI conversations and pull the ones the other device has.
 *
 * The conversations live in one file every device shares, so a chat started
 * here is there on the other device after the next sync.
 */
async function syncAgentConversations(storage: Storage) {
  const localRaw = typeof window === 'undefined' ? null : window.localStorage.getItem(CONVERSATIONS_KEY);
  const local = conversationsToSynced(localRaw);
  const remoteBytes = await storage.shards.fetchShard(AGENT_CONVERSATIONS_ASSET);
  let remote: SyncedConversationsFile['items'] = {};
  if (remoteBytes) {
    try {
      const file = JSON.parse(new TextDecoder().decode(remoteBytes)) as SyncedConversationsFile;
      if (file && file.items && typeof file.items === 'object') remote = file.items;
    } catch { remote = {}; }
  }
  const { merged, changed } = mergeConversations(local, remote);
  const next = conversationsFromSynced(merged);
  const nextRaw = JSON.stringify(next);
  if (nextRaw !== (localRaw ?? '[]') && typeof window !== 'undefined') {
    window.localStorage.setItem(CONVERSATIONS_KEY, nextRaw);
  }
  if (changed || (!remoteBytes && Object.keys(local).length > 0)) {
    const file: SyncedConversationsFile = { version: 1, items: merged };
    await storage.shards.saveShard(AGENT_CONVERSATIONS_ASSET, new TextEncoder().encode(JSON.stringify(file)));
  }
}
