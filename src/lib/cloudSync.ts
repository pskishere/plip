import type { CloudProvider } from './cloudProviders';
import { blobPart, sha256Hex, uint8ToBase64 } from './bytes';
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

export interface WebDavConfig {
  url: string;
  remotePath?: string;
  username: string;
  password: string;
}

export interface CloudSession {
  provider: CloudProvider;
  account: string;
  url: string;
  username: string;
  password: string;
  displayAccount?: string;
}

export type CloudSyncProgress = { queued: boolean; lastSync?: number };

export interface WebDavEntry {
  name: string;
  relativePath: string;
  isDir: boolean;
  rev?: string;
  size: number;
  modified: string;
}

type CloudFile = { id: string; name: string; version?: string; modifiedTime?: string; revision?: string };
type Storage = {
  list: () => Promise<CloudFile[]>;
  download: (file: CloudFile) => Promise<Response>;
  upload: (name: string, data: Uint8Array, previous?: CloudFile) => Promise<unknown>;
  shards: BookShardTransport;
};

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>';
const MAX_TRAVERSAL_DEPTH = 4;
const LIST_CONCURRENCY = 6;
const finiteDepthBases = new Set<string>();
const createdFoldersCache = new Set<string>();

// Store sync intent and its last successful time separately from memory-only credentials.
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

/** The queued intent outlives the tab, so the web reader syncs on its own after a restart. */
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

function decodePath(raw: string): string {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Keep raw path if malformed percent escape appears.
  }
  const trimmed = decoded.replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function normalizeWebDavBaseUrl(
  rawUrl: string,
  remotePath?: string,
): { baseUrl: string; basePath: string; displayEndpoint: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('cloud_invalid_url');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('cloud_invalid_url');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('cloud_invalid_url');
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';

  const segments: string[] = [];
  for (const segment of parsed.pathname.split('/')) {
    if (!segment) continue;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error('cloud_invalid_url');
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      throw new Error('cloud_invalid_url');
    }
    segments.push(decoded);
  }
  if (remotePath) {
    for (const segment of remotePath.trim().split(/[/\\]+/)) {
      if (!segment) continue;
      if (segment === '.' || segment === '..') throw new Error('cloud_invalid_url');
      segments.push(segment);
    }
  }

  parsed.pathname = segments.length ? `/${segments.map(encodeURIComponent).join('/')}` : '/';
  const baseUrl = parsed.toString().replace(/\/+$/, '');
  const basePath = segments.length ? `/${segments.join('/')}` : '';
  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  return { baseUrl, basePath, displayEndpoint: `${hostPort}${basePath}` };
}

function basicAuthHeader(username: string, password: string): string | null {
  if (!username && !password) return null;
  return 'Basic ' + uint8ToBase64(new TextEncoder().encode(`${username}:${password}`));
}

function itemUrl(baseUrl: string, relativePath: string, trailingSlash: boolean): string {
  const trimmed = relativePath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return trailingSlash ? `${baseUrl}/` : baseUrl;
  return trailingSlash ? `${baseUrl}/${trimmed}/` : `${baseUrl}/${trimmed}`;
}

function isStrongEtag(value?: string): boolean {
  const trimmed = value?.trim() ?? '';
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
}

function shouldSkipDirName(name: string): boolean {
  return !name || name.startsWith('.') || name.startsWith('@') || name.startsWith('#');
}

function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default:
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        return full;
    }
  });
}

function normalizeModifiedTimestamp(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return trimmed;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return '';
  return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function hrefToRelativePath(href: string, basePath: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  let rawPath = trimmed;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      rawPath = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  } else {
    rawPath = trimmed.split('?')[0];
  }
  const decoded = decodePath(rawPath);
  if (!basePath) return decoded.replace(/^\/+|\/+$/g, '');
  if (decoded === basePath) return '';
  const prefix = `${basePath}/`;
  if (!decoded.startsWith(prefix)) return null;
  return decoded.slice(prefix.length).replace(/^\/+|\/+$/g, '');
}

/** Parse a WebDAV 207 Multi-Status XML payload (namespace-agnostic). */
export function parseMultistatusXml(xml: string, basePath: string): WebDavEntry[] {
  const entries: WebDavEntry[] = [];
  const stack: string[] = [];
  let pos = 0;

  let inResponse = false;
  let href = '';
  let respIsDir = false;
  let respEtag: string | undefined;
  let respSize = 0;
  let respModified = '';

  let inPropstat = false;
  let psStatus = '';
  let psIsDir = false;
  let psEtag: string | undefined;
  let psSize: number | undefined;
  let psModified: string | undefined;
  let textBuf = '';

  while (pos < xml.length) {
    if (xml[pos] === '<') {
      if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        if (end < 0) break;
        pos = end + 3;
        continue;
      }
      if (xml.startsWith('<?', pos)) {
        const end = xml.indexOf('?>', pos + 2);
        if (end < 0) break;
        pos = end + 2;
        continue;
      }
      if (xml.startsWith('<![CDATA[', pos)) {
        const end = xml.indexOf(']]>', pos + 9);
        if (end < 0) break;
        textBuf += xml.slice(pos + 9, end);
        pos = end + 3;
        continue;
      }
      const end = xml.indexOf('>', pos + 1);
      if (end < 0) break;
      const inner = xml.slice(pos + 1, end).trim();
      pos = end + 1;
      if (!inner || inner.startsWith('!')) continue;

      const isClosing = inner.startsWith('/');
      const isSelfClosing = !isClosing && inner.endsWith('/');
      const rawName = inner.replace(/^\/|\/$/g, '').split(/\s+/)[0] ?? '';
      const local = (rawName.includes(':') ? rawName.slice(rawName.lastIndexOf(':') + 1) : rawName).toLowerCase();

      if (!isClosing) {
        if (local === 'response') {
          inResponse = true;
          href = '';
          respIsDir = false;
          respEtag = undefined;
          respSize = 0;
          respModified = '';
        } else if (inResponse && local === 'propstat') {
          inPropstat = true;
          psStatus = '';
          psIsDir = false;
          psEtag = undefined;
          psSize = undefined;
          psModified = undefined;
        } else if (inPropstat && local === 'collection' && stack[stack.length - 1] === 'resourcetype') {
          psIsDir = true;
        }
        if (!isSelfClosing) {
          stack.push(local);
          textBuf = '';
        }
      } else {
        const text = decodeXmlEntities(textBuf.trim());
        if (inResponse) {
          if (local === 'href' && stack.length >= 2 && stack[stack.length - 2] === 'response' && !href) {
            href = text;
          } else if (local === 'status' && inPropstat) {
            psStatus = text;
          } else if (local === 'getetag' && inPropstat && text) {
            psEtag = text;
          } else if (local === 'getcontentlength' && inPropstat && /^\d+$/.test(text)) {
            psSize = Number(text);
          } else if (local === 'getlastmodified' && inPropstat && text) {
            psModified = text;
          } else if (local === 'propstat' && inPropstat) {
            if (!psStatus || psStatus.includes(' 200 ')) {
              if (psIsDir) respIsDir = true;
              if (psEtag) respEtag = psEtag;
              if (psSize !== undefined) respSize = psSize;
              if (psModified) respModified = normalizeModifiedTimestamp(psModified);
            }
            inPropstat = false;
          } else if (local === 'response') {
            const relPath = hrefToRelativePath(href, basePath);
            if (relPath !== null) {
              const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
              const rev = respEtag ?? (respModified || respSize > 0 ? `m:${respModified}:${respSize}` : undefined);
              entries.push({
                name,
                relativePath: relPath,
                isDir: respIsDir,
                rev,
                size: respSize,
                modified: respModified,
              });
            }
            inResponse = false;
            inPropstat = false;
          }
        }
        const idx = stack.lastIndexOf(local);
        if (idx >= 0) stack.length = idx;
        textBuf = '';
      }
    } else {
      const next = xml.indexOf('<', pos);
      if (next < 0) {
        textBuf += xml.slice(pos);
        break;
      }
      textBuf += xml.slice(pos, next);
      pos = next;
    }
  }
  return entries;
}

async function rawWebDavFetch(
  authHeader: string | null,
  url: string,
  options: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  if (authHeader) headers.set('Authorization', authHeader);
  return fetch(url, {
    ...options,
    headers,
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(120000),
  }).catch(() => {
    throw new Error('cloud_unavailable');
  });
}

function checkWebDavResponse(response: Response, conflict = false): Response {
  if (response.status === 401 || response.status === 403) throw new Error('cloud_expired');
  if ((response.status === 409 || response.status === 412) && conflict) throw new Error('cloud_conflict');
  if (response.status === 429 || response.status >= 500) throw new Error('cloud_unavailable');
  if (!response.ok) throw new Error('cloud_sync_failed');
  return response;
}

async function createBaseCollectionWeb(baseUrl: string, authHeader: string | null): Promise<void> {
  const direct = await rawWebDavFetch(authHeader, itemUrl(baseUrl, '', true), { method: 'MKCOL' });
  if ([200, 201, 204, 405].includes(direct.status)) return;
  if (direct.status === 401) throw new Error('cloud_auth_failed');
  if (direct.status === 403) throw new Error('cloud_directory_unwritable');
  if (direct.status !== 409) throw new Error('cloud_sync_failed');

  const parsed = new URL(baseUrl);
  const origin = parsed.origin;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (!segments.length) throw new Error('cloud_directory_unwritable');

  let existingPrefix = 0;
  for (let depth = segments.length - 1; depth >= 1; depth -= 1) {
    const candidate = `${origin}/${segments.slice(0, depth).join('/')}/`;
    const res = await rawWebDavFetch(authHeader, candidate, {
      method: 'PROPFIND',
      headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    if (res.ok) {
      existingPrefix = depth;
      break;
    }
  }
  for (let depth = existingPrefix + 1; depth <= segments.length; depth += 1) {
    const dirUrl = `${origin}/${segments.slice(0, depth).join('/')}/`;
    const res = await rawWebDavFetch(authHeader, dirUrl, { method: 'MKCOL' });
    if ([200, 201, 204, 405].includes(res.status)) continue;
    if (res.status === 401) throw new Error('cloud_auth_failed');
    if (res.status === 403 || res.status === 409) throw new Error('cloud_directory_unwritable');
    throw new Error('cloud_sync_failed');
  }
}

/** Verify credentials and read/write/delete access to the configured WebDAV folder. */
export async function connectWebDav(config: WebDavConfig): Promise<CloudSession> {
  const { baseUrl, basePath, displayEndpoint } = normalizeWebDavBaseUrl(config.url, config.remotePath);
  const username = config.username.trim();
  const password = config.password;
  const authHeader = basicAuthHeader(username, password);

  const probe = await rawWebDavFetch(authHeader, itemUrl(baseUrl, '', true), {
    method: 'PROPFIND',
    headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
    body: PROPFIND_BODY,
  });
  if (probe.status === 401) throw new Error('cloud_auth_failed');
  if (probe.status === 403) throw new Error('cloud_forbidden');
  if (probe.status === 404) {
    await createBaseCollectionWeb(baseUrl, authHeader);
  } else if (probe.status === 405) {
    throw new Error('cloud_directory_unwritable');
  } else if (probe.ok) {
    const parsed = parseMultistatusXml(await probe.text(), basePath);
    const root = parsed.find((entry) => entry.relativePath === '');
    if (root && !root.isDir) throw new Error('cloud_directory_unwritable');
  } else {
    throw new Error('cloud_sync_failed');
  }

  const probeHex = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  const probeUrl = itemUrl(baseUrl, `.plip-probe-${probeHex}.tmp`, false);
  const putRes = await rawWebDavFetch(authHeader, probeUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Blob([new TextEncoder().encode('plip')], { type: 'application/octet-stream' }),
  });
  if (putRes.status === 401) throw new Error('cloud_auth_failed');
  if (putRes.status === 403 || putRes.status === 405 || putRes.status === 409) {
    throw new Error('cloud_directory_unwritable');
  }
  if (!putRes.ok) throw new Error('cloud_sync_failed');
  await rawWebDavFetch(authHeader, probeUrl, { method: 'DELETE' }).catch(() => {});

  finiteDepthBases.delete(baseUrl);
  for (const key of createdFoldersCache) {
    if (key.startsWith(`${baseUrl}\0`)) createdFoldersCache.delete(key);
  }
  const account = await sha256Hex(`${baseUrl}\0${username}`);
  const displayAccount = username ? `${username}@${displayEndpoint}` : displayEndpoint;
  return {
    provider: 'webdav',
    account,
    url: baseUrl,
    username,
    password,
    displayAccount,
  };
}

function webDavStorage(session: CloudSession): Storage & {
  listEntries: () => Promise<WebDavEntry[]>;
  movePath: (from: string, to: string, overwrite: boolean) => Promise<void>;
  deletePath: (path: string) => Promise<void>;
  downloadPath: (path: string) => Promise<Uint8Array | null>;
  uploadPath: (path: string, data: Uint8Array) => Promise<void>;
} {
  const baseUrl = session.url.replace(/\/+$/, '');
  const basePath = decodePath(new URL(baseUrl).pathname);
  const authHeader = basicAuthHeader(session.username, session.password);

  async function ensureFolders(path: string) {
    const segments = path.split('/').slice(0, -1);
    let folder = '';
    for (const segment of segments) {
      folder = folder ? `${folder}/${segment}` : segment;
      if (!isSafePath(folder)) throw new Error('cloud_sync_failed');
      const cacheKey = `${baseUrl}\0${folder}`;
      if (createdFoldersCache.has(cacheKey)) continue;
      const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, folder, true), { method: 'MKCOL' });
      if (![200, 201, 204, 405].includes(res.status)) checkWebDavResponse(res, false);
      createdFoldersCache.add(cacheKey);
    }
  }

  async function propfind(dir: string, depth: string): Promise<Response> {
    return rawWebDavFetch(authHeader, itemUrl(baseUrl, dir, true), {
      method: 'PROPFIND',
      headers: { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
  }

  async function listBfs(initialDirs: string[]): Promise<WebDavEntry[]> {
    const queue: string[] = [];
    const visited = new Set<string>();
    for (const dir of initialDirs) {
      const normalized = dir.replace(/^\/+|\/+$/g, '');
      if (!visited.has(normalized)) {
        visited.add(normalized);
        queue.push(normalized);
      }
    }
    const files: WebDavEntry[] = [];
    while (queue.length) {
      const batch = queue.splice(0, LIST_CONCURRENCY);
      const results = await Promise.all(batch.map(async (dir) => {
        const res = await propfind(dir, '1');
        if (res.status === 404) return { dir, entries: [] as WebDavEntry[] };
        checkWebDavResponse(res, false);
        return { dir, entries: parseMultistatusXml(await res.text(), basePath) };
      }));
      for (const { dir, entries } of results) {
        const parentDepth = dir ? dir.split('/').length : 0;
        for (const entry of entries) {
          if (!entry.relativePath || entry.relativePath === dir) continue;
          if (entry.isDir) {
            if (
              parentDepth + 1 < MAX_TRAVERSAL_DEPTH
              && !shouldSkipDirName(entry.name)
              && isSafePath(entry.relativePath)
              && !visited.has(entry.relativePath)
            ) {
              visited.add(entry.relativePath);
              queue.push(entry.relativePath);
            }
          } else if (isSafePath(entry.relativePath)) {
            files.push(entry);
          }
        }
      }
    }
    return files;
  }

  async function listEntries(): Promise<WebDavEntry[]> {
    if (!finiteDepthBases.has(baseUrl)) {
      const res = await propfind('', 'infinity');
      if ([400, 403, 501].includes(res.status)) {
        finiteDepthBases.add(baseUrl);
      } else if (res.status === 404) {
        return [];
      } else {
        checkWebDavResponse(res, false);
        const entries = parseMultistatusXml(await res.text(), basePath);
        const files: WebDavEntry[] = [];
        const depth1Dirs: string[] = [];
        let sawNested = false;
        for (const entry of entries) {
          if (!entry.relativePath) continue;
          if (entry.relativePath.includes('/')) sawNested = true;
          if (entry.isDir) {
            if (!entry.relativePath.includes('/') && !shouldSkipDirName(entry.name)) {
              depth1Dirs.push(entry.relativePath);
            }
          } else if (isSafePath(entry.relativePath)) {
            files.push(entry);
          }
        }
        if (sawNested || !depth1Dirs.length) return files;
        return [...files, ...(await listBfs(depth1Dirs))];
      }
    }
    return listBfs(['']);
  }

  async function downloadPath(path: string): Promise<Uint8Array | null> {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), { method: 'GET' });
    if (res.status === 404) return null;
    checkWebDavResponse(res, false);
    return readBoundedBytes(res);
  }

  async function uploadPath(path: string, data: Uint8Array) {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    await ensureFolders(path);
    const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Blob([blobPart(data)], { type: 'application/octet-stream' }),
    });
    checkWebDavResponse(res, false);
  }

  async function deletePath(path: string) {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), { method: 'DELETE' });
    if (res.status === 404) return;
    checkWebDavResponse(res, false);
  }

  async function movePath(from: string, to: string, overwrite: boolean) {
    if (!isSafePath(from) || !isSafePath(to)) throw new Error('cloud_sync_failed');
    await ensureFolders(to);
    const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, from, false), {
      method: 'MOVE',
      headers: {
        Destination: itemUrl(baseUrl, to, false),
        Overwrite: overwrite ? 'T' : 'F',
      },
    });
    if (res.status === 404) return;
    checkWebDavResponse(res, !overwrite);
  }

  return {
    listEntries,
    movePath,
    deletePath,
    downloadPath,
    uploadPath,
    async list() {
      const entries = await listEntries();
      return entries
        .filter((entry) => !entry.isDir)
        .map((entry) => ({
          id: entry.relativePath,
          name: entry.name,
          revision: entry.rev,
        }));
    },
    async download(file) {
      if (!isSafePath(file.id)) throw new Error('cloud_sync_failed');
      const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, file.id, false), { method: 'GET' });
      return checkWebDavResponse(res, false);
    },
    async upload(name, data, previous) {
      const path = assetPath(name);
      if (!isSafePath(path)) throw new Error('cloud_sync_failed');
      await ensureFolders(path);
      const legacy = legacyPath(name);
      const moving = Boolean(previous && legacy && previous.id === legacy);
      const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
      if (!previous) {
        headers['If-None-Match'] = '*';
      } else if (!moving && isStrongEtag(previous.revision)) {
        headers['If-Match'] = previous.revision!;
      }
      const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), {
        method: 'PUT',
        headers,
        body: new Blob([blobPart(data)], { type: 'application/octet-stream' }),
      });
      checkWebDavResponse(res, true);
      if (moving && legacy) await deletePath(legacy);
      return res;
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
        await uploadPath(path, data);
      },
      async deleteShard(assetName) {
        for (const path of candidatePaths(assetName)) await deletePath(path);
      },
    },
  };
}

/** Resolve the private credential used for immediate notifications between devices. */
export async function cloudDeviceSecret(session: CloudSession): Promise<string> {
  const storage = webDavStorage(session);
  const name = 'plip-device-channel-v1.key';
  for (let attempt = 0; attempt < 3; attempt++) {
    const bytes = await storage.shards.fetchShard(name);
    if (bytes) {
      const secret = new TextDecoder().decode(bytes);
      if (!/^[a-f0-9]{64}$/i.test(secret)) throw new Error('cloud_sync_failed');
      return secret;
    }
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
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
  const storage = webDavStorage(session);
  const sync = async () => {
    const initialEntries = await storage.listEntries();
    const hasLegacyFlat = initialEntries.some(
      (entry) => !entry.isDir && !entry.relativePath.includes('/') && entry.name.startsWith('plip-') && entry.name !== 'plip-device-channel-v1.key',
    );
    let prefetched: WebDavEntry[] | null = initialEntries;
    if (hasLegacyFlat) {
      await reorganizeWebDavLayout(storage, initialEntries).catch(() => {});
      prefetched = null;
    }

    syncAttempts: for (let attempt = 0; attempt < 3; attempt++) {
      const before = await readWebSyncLibrary(session.provider + ':' + session.account);
      const localTaskStore = normalizeDesktopComputeJobStore(await getDesktopComputeJobsStore());
      const localFileIds = new Set(await listOriginalBookFileIds());
      const listedEntries = prefetched ?? await storage.listEntries();
      prefetched = null;
      const remoteFiles: CloudFile[] = listedEntries
        .filter((entry) => !entry.isDir && entry.name.startsWith('plip-book-v2-') && entry.name.endsWith('.json'))
        .map((entry) => ({ id: entry.relativePath, name: entry.name, revision: entry.rev }));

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
          listLocalFiles: async () => (localFileIds.has(bookId) ? [bookId] : []),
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
            if (key === `b:${bookId}` || (record && (record.kind === 'annotation' || record.kind === 'bookmark' || record.kind === 'translation') && (record.kind === 'translation' ? record.bookId === bookId : record.value.bookId === bookId))) delete nextRecords[key];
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
 * Move any legacy flat files left at the root into the folder of their book.
 */
async function reorganizeWebDavLayout(
  storage: ReturnType<typeof webDavStorage>,
  entries: WebDavEntry[],
) {
  const files: ListedCloudFile[] = entries
    .filter((entry) => !entry.isDir && entry.name.startsWith('plip-'))
    .map((entry) => ({
      name: entry.name,
      path: entry.relativePath,
      size: entry.size,
      modified: entry.modified,
    }));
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
      const bytes = await storage.downloadPath(manifest.path);
      if (!bytes) continue;
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { bookId?: string };
      if (parsed.bookId) voiceFolders[manifest.packId] = `${BOOKS_FOLDER}/${await bookHash(parsed.bookId)}`;
    } catch { /* a missing manifest does not stop the rest */ }
  }
  const plan = planLayout(files, voiceFolders);
  if (!plan.moves.length && !plan.replaces.length && !plan.merges.length && !plan.removals.length) return;
  for (const move of plan.moves) {
    await storage.movePath(move.from, move.to, false).catch(() => {});
  }
  for (const replace of plan.replaces) {
    await storage.movePath(replace.from, replace.to, true).catch(() => {});
  }
  for (const merge of plan.merges) {
    if (!isSafePath(merge.from) || !isSafePath(merge.to)) continue;
    const homeBytes = await storage.downloadPath(merge.to).catch(() => null);
    const flatBytes = await storage.downloadPath(merge.from).catch(() => null);
    if (!homeBytes || !flatBytes) continue;
    try {
      const home = JSON.parse(new TextDecoder().decode(homeBytes)) as Record<string, unknown>;
      const flat = JSON.parse(new TextDecoder().decode(flatBytes)) as Record<string, unknown>;
      await storage.uploadPath(merge.to, new TextEncoder().encode(JSON.stringify(mergeBookRecord(home, flat))));
      await storage.deletePath(merge.from).catch(() => {});
    } catch { /* skip malformed JSON */ }
  }
  for (const path of plan.removals) {
    if (isSafePath(path)) await storage.deletePath(path).catch(() => {});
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
