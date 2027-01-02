import {
  isCloudSyncRetryable,
  readCloudSyncProgress,
  readCloudSyncQueued,
  writeCloudSyncProgress,
  writeCloudSyncQueued,
  type CloudSession,
  type CloudSyncProgress,
  type WebDavConfig,
} from './cloudSyncProgress';
import { blobPart, sha256Hex, uint8ToBase64 } from './bytes';
import {
  bookAssetLimit,
  parseGlossaryBookId,
  parseStudyBookId,
  parseTranslationBookId,
  type LibraryChanges,
  type LibraryEntries,
  type SyncBaseline,
} from './storage/cloudLibrary';
import type { BookShardTransport } from './storage/bookAssetSync';
import {
  AGENT_CONVERSATIONS_ASSET,
  assetPath,
  audiobookPackId,
  bookFolderOfPath,
  bookHash,
  BOOKS_FOLDER,
  candidatePaths,
  isSafePath,
  JOBS_ASSET,
  legacyPath,
  planLayout,
  type ListedCloudFile,
} from './storage/cloudPaths';
import {
  bookSidecarAssetName,
  decodeBookSidecar,
  emptyBookSidecar,
  encodeBookSidecar,
  indexEntriesByBook,
  mergeBookSidecar,
  bookStateToSidecar,
  mergeIntoBookSidecar,
  sidecarToBookState,
  type BookSidecar,
} from './storage/bookSidecarSync';
import {
  computeRecordSyncFingerprint,
  deleteUnreferencedBookShards,
  externalizeBookShards,
  hydrateBookShards,
  isAllowedOriginalFileAssetName,
  syncOriginalFileShards,
} from './storage/bookAssetSync';
import {
  applyWebSyncLibrary, getDesktopComputeJobsStore, getKV, getOriginalBookFile,
  listOriginalBookFileIds, readWebSyncLibrary, saveDesktopComputeJobsStore,
  saveOriginalBookFile, setKV,
} from './storage/db';
import {
  mergeDesktopComputeJobStores,
  normalizeDesktopComputeJobStore,
  rememberRemovedDesktopJobs,
  type DesktopComputeJobStore,
} from './media/desktopComputeJobsCore';
import {
  CONVERSATIONS_DELETED_KEY,
  CONVERSATIONS_KEY,
  conversationsFromSynced,
  conversationsToSynced,
  conversationTombstonesFromSynced,
  mergeConversations,
  type SyncedConversationsFile,
} from './ai/agentConversations';

export {
  isCloudSyncRetryable,
  readCloudSyncProgress,
  readCloudSyncQueued,
  writeCloudSyncProgress,
  writeCloudSyncQueued,
  type CloudSession,
  type CloudSyncProgress,
  type WebDavConfig,
};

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
  upload: (name: string, data: Uint8Array, previous?: CloudFile) => Promise<string | null>;
  shards: BookShardTransport;
};

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>';
const MAX_TRAVERSAL_DEPTH = 4;
const LIST_CONCURRENCY = 6;
const WEBDAV_PROXY_ENDPOINT = './api/webdav';
const finiteDepthBases = new Set<string>();
const createdFoldersCache = new Set<string>();
const proxyWebDavOrigins = new Set<string>();

/** Reset cached per-origin WebDAV transport decisions (used by tests). */
export function resetWebDavTransportCache(): void {
  proxyWebDavOrigins.clear();
  finiteDepthBases.clear();
  createdFoldersCache.clear();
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
  const encoded = trimmed.split('/').map(encodeURIComponent).join('/');
  return trailingSlash ? `${baseUrl}/${encoded}/` : `${baseUrl}/${encoded}`;
}

function isSyntheticRev(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith('m:') || trimmed.startsWith('sha256:');
}

function validEtagOpaque(opaque: string): boolean {
  if (!opaque) return false;
  for (let i = 0; i < opaque.length; i += 1) {
    const code = opaque.charCodeAt(i);
    if (code === 0x22 || code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function normalizeEtagForCompare(raw: string): string {
  const trimmed = raw.trim();
  const withoutWeak =
    trimmed.startsWith('W/') || trimmed.startsWith('w/')
      ? trimmed.slice(2).trim()
      : trimmed;
  if (withoutWeak.length >= 2 && withoutWeak.startsWith('"') && withoutWeak.endsWith('"')) {
    return withoutWeak.slice(1, -1);
  }
  return withoutWeak;
}

function canonicalizeWeakWebdavEtag(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('W/') && !trimmed.startsWith('w/')) return null;
  const opaque = normalizeEtagForCompare(trimmed);
  if (!validEtagOpaque(opaque)) return null;
  return `W/"${opaque}"`;
}

/**
 * Canonicalize an ETag for the read-skip cache by stripping weak `W/` prefixes
 * and quotes consistently. Rejects empty, wildcard, and synthetic revisions.
 */
function canonicalizeCacheEtag(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || isSyntheticRev(trimmed)) return null;
  const opaque = normalizeEtagForCompare(trimmed);
  return validEtagOpaque(opaque) ? opaque : null;
}

/**
 * Canonicalize a raw strong WebDAV ETag from HTTP headers or `<D:getetag>` XML
 * into RFC 9110 quoted form (`"..."`). Accepts both quoted (`"abc"`) and bare
 * (`abc`, e.g. WsgiDAV PROPFIND) strong ETags; rejects empty, `*`, weak (`W/`),
 * synthetic (`m:...`, `sha256:...`), internal quotes, and control characters.
 */
export function canonicalizeWebdavEtag(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || isSyntheticRev(trimmed)) return null;
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) return null;
  const opaque =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed;
  if (!validEtagOpaque(opaque)) return null;
  return `"${opaque}"`;
}

/**
 * Format a WebDAV revision as an RFC 9110 strong entity-tag (`"..."`) suitable
 * for `If-Match`. Returns `null` for weak, empty, wildcard, synthetic, or
 * malformed values.
 */
export function formatIfMatchEtag(raw: string | null | undefined): string | null {
  return canonicalizeWebdavEtag(raw);
}

/**
 * Compare two WebDAV revisions while tolerating quote differences between
 * `PROPFIND <getetag>` XML (e.g. bare on WsgiDAV) and HTTP `ETag` headers.
 */
export function etagsMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  const left = a.trim();
  const right = b.trim();
  if (!left || !right || left === '*' || right === '*') return false;
  const canonA = canonicalizeWebdavEtag(left);
  const canonB = canonicalizeWebdavEtag(right);
  if (canonA !== null && canonB !== null) {
    return canonA === canonB;
  }
  if (isSyntheticRev(left) || isSyntheticRev(right)) {
    return left === right;
  }
  const normLeft = normalizeEtagForCompare(left);
  const normRight = normalizeEtagForCompare(right);
  return validEtagOpaque(normLeft) && normLeft === normRight;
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
          return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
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
            psEtag = canonicalizeWebdavEtag(text) ?? canonicalizeWeakWebdavEtag(text) ?? undefined;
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

let fallbackSyncQueue: Promise<unknown> = Promise.resolve();

function withWebSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request('plip-cloud-library', fn);
  }
  const next = fallbackSyncQueue.then(fn, fn);
  fallbackSyncQueue = next.then(() => undefined, () => undefined);
  return next;
}

function originOfUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function canUseWebDavProxyFor(url: string): boolean {
  if (typeof window === 'undefined') return false;
  const proto = window.location?.protocol;
  if (proto !== 'http:' && proto !== 'https:') return false;
  const targetOrigin = originOfUrl(url);
  if (!targetOrigin) return false;
  if (window.location?.origin && targetOrigin === window.location.origin) return false;
  return true;
}

function mapWebDavProxyError(code: string | null, status: number): string {
  switch (code) {
    case 'webdav_private_host':
      return 'cloud_private_host';
    case 'invalid_url':
      return 'cloud_invalid_url';
    case 'payload_too_large':
      return 'cloud_too_large';
    case 'upstream_tls_error':
      return 'cloud_tls_error';
    case 'upstream_redirect':
    case 'invalid_method':
    case 'invalid_header':
    case 'forbidden_origin':
      return 'cloud_sync_failed';
    case 'upstream_timeout':
    case 'upstream_unreachable':
      return 'cloud_unavailable';
    default:
      if (status === 413) return 'cloud_too_large';
      return 'cloud_unavailable';
  }
}

async function fetchViaWebDavProxy(
  authHeader: string | null,
  url: string,
  options: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const method = (options.method ?? 'GET').toUpperCase();
  const proxyHeaders = new Headers();
  proxyHeaders.set('X-Plip-Webdav', '1');
  proxyHeaders.set('X-Plip-Webdav-Url', url);
  proxyHeaders.set('X-Plip-Webdav-Method', method);
  if (authHeader) proxyHeaders.set('X-Plip-Webdav-Authorization', authHeader);

  const srcHeaders = new Headers(options.headers);
  for (const name of ['content-type', 'depth', 'destination', 'overwrite', 'if-match', 'if-none-match']) {
    const val = srcHeaders.get(name);
    if (val !== null) proxyHeaders.set(name, val);
  }

  let res: Response;
  try {
    res = await fetch(WEBDAV_PROXY_ENDPOINT, {
      method: 'POST',
      headers: proxyHeaders,
      body: method === 'PROPFIND' || method === 'PUT' ? options.body : undefined,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new Error('cloud_unavailable');
  }

  const targetOrigin = originOfUrl(url);
  if (res.headers.get('x-plip-webdav-proxy') === '1') {
    if (targetOrigin) proxyWebDavOrigins.add(targetOrigin);
    return res;
  }

  const proxyErr = res.headers.get('x-plip-webdav-error');
  if (proxyErr) {
    throw new Error(mapWebDavProxyError(proxyErr, res.status));
  }
  if (res.status === 413) {
    throw new Error('cloud_too_large');
  }
  if (res.status === 404 || res.status === 405) {
    if (targetOrigin) proxyWebDavOrigins.delete(targetOrigin);
    throw new Error('cloud_cors_blocked');
  }
  throw new Error('cloud_unavailable');
}

async function rawWebDavFetch(
  authHeader: string | null,
  url: string,
  options: RequestInit = {},
): Promise<Response> {
  const targetOrigin = originOfUrl(url);
  const proxyAvailable = canUseWebDavProxyFor(url);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 120000) : null;
  try {
    if (proxyAvailable && targetOrigin && proxyWebDavOrigins.has(targetOrigin)) {
      return await fetchViaWebDavProxy(authHeader, url, options, controller?.signal);
    }

    const headers = new Headers(options.headers);
    if (authHeader) headers.set('Authorization', authHeader);
    try {
      return await fetch(url, {
        ...options,
        headers,
        redirect: 'error',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (directError) {
      const aborted = Boolean(controller?.signal.aborted)
        || (directError instanceof Error && directError.name === 'AbortError');
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      if (proxyAvailable && !aborted && !offline) {
        return await fetchViaWebDavProxy(authHeader, url, options, controller?.signal);
      }
      throw new Error('cloud_unavailable');
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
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
  listDirectory: (dir: string) => Promise<WebDavEntry[]>;
  headPath: (path: string) => Promise<{ exists: boolean; revision: string | null } | null>;
  movePath: (from: string, to: string, overwrite: boolean) => Promise<void>;
  deletePath: (path: string) => Promise<void>;
  downloadPath: (path: string) => Promise<Uint8Array | null>;
  downloadPathWithMeta: (path: string) => Promise<{ bytes: Uint8Array; revision: string | null } | null>;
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

  async function listDirectory(dir: string): Promise<WebDavEntry[]> {
    const normalized = dir.replace(/^\/+|\/+$/g, '');
    if (normalized && !isSafePath(normalized)) throw new Error('cloud_sync_failed');
    const res = await propfind(normalized, '1');
    if (res.status === 404) return [];
    checkWebDavResponse(res, false);
    const entries = parseMultistatusXml(await res.text(), basePath);
    return entries.filter(
      (entry) =>
        !entry.isDir
        && Boolean(entry.relativePath)
        && entry.relativePath !== normalized
        && isSafePath(entry.relativePath),
    );
  }

  async function headPath(path: string): Promise<{ exists: boolean; revision: string | null } | null> {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), { method: 'HEAD' });
    if (res.status === 404) return { exists: false, revision: null };
    if (res.status === 405 || res.status === 501) return null;
    checkWebDavResponse(res, false);
    const rawEtag = res.headers.get('etag');
    const revision = canonicalizeWebdavEtag(rawEtag) ?? canonicalizeWeakWebdavEtag(rawEtag);
    return { exists: true, revision };
  }

  async function downloadPathWithMeta(
    path: string,
  ): Promise<{ bytes: Uint8Array; revision: string | null } | null> {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), { method: 'GET' });
    if (res.status === 404) return null;
    checkWebDavResponse(res, false);
    const rawEtag = res.headers.get('etag');
    const revision = canonicalizeWebdavEtag(rawEtag) ?? canonicalizeWeakWebdavEtag(rawEtag);
    return { bytes: await readBoundedBytes(res), revision };
  }

  async function downloadPath(path: string): Promise<Uint8Array | null> {
    const result = await downloadPathWithMeta(path);
    return result ? result.bytes : null;
  }

  function invalidateFolderCacheFor(path: string) {
    const segments = path.split('/').slice(0, -1);
    let folder = '';
    for (const segment of segments) {
      folder = folder ? `${folder}/${segment}` : segment;
      createdFoldersCache.delete(`${baseUrl}\0${folder}`);
    }
  }

  async function uploadPath(path: string, data: Uint8Array) {
    if (!isSafePath(path)) throw new Error('cloud_sync_failed');
    await ensureFolders(path);
    let res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Blob([blobPart(data)], { type: 'application/octet-stream' }),
    });
    if (res.status === 409) {
      invalidateFolderCacheFor(path);
      await ensureFolders(path);
      res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Blob([blobPart(data)], { type: 'application/octet-stream' }),
      });
    }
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
    listDirectory,
    headPath,
    movePath,
    deletePath,
    downloadPath,
    downloadPathWithMeta,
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
      if (!previous || moving) {
        headers['If-None-Match'] = '*';
      } else {
        const ifMatch = formatIfMatchEtag(previous.revision);
        if (!ifMatch) {
          throw new Error('cloud_conflict');
        }
        headers['If-Match'] = ifMatch;
      }
      const res = await rawWebDavFetch(authHeader, itemUrl(baseUrl, path, false), {
        method: 'PUT',
        headers,
        body: new Blob([blobPart(data)], { type: 'application/octet-stream' }),
      });
      if (res.status === 409) invalidateFolderCacheFor(path);
      checkWebDavResponse(res, true);
      const committedRev = canonicalizeWebdavEtag(res.headers.get('etag'));
      if (moving && legacy) await deletePath(legacy);
      return committedRev;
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

function sameBookTasks(a: DesktopComputeJobStore, b: DesktopComputeJobStore): boolean {
  if (a.jobs.length !== b.jobs.length) return false;
  const bById = new Map(b.jobs.map((job) => [job.id, job]));
  for (const job of a.jobs) {
    const other = bById.get(job.id);
    if (!other || JSON.stringify(job) !== JSON.stringify(other)) return false;
  }
  const aRemoved = a.removedJobs ?? {};
  const bRemoved = b.removedJobs ?? {};
  const aKeys = Object.keys(aRemoved);
  const bKeys = Object.keys(bRemoved);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => aRemoved[key] === bRemoved[key]);
}

export interface CloudSyncOptions {
  targetBookIds?: string[];
  jobsOnly?: boolean;
}

function stripLegacySidecarTasks(sidecar: BookSidecar): BookSidecar {
  if (sidecar.tasks === undefined) return sidecar;
  const { tasks: _ignored, ...rest } = sidecar;
  return rest;
}

function ownerFromSyncKey(key: string, entries: LibraryEntries): string | null {
  if (key.startsWith('b:')) return key.slice(2);
  if (key.startsWith('t:')) return parseTranslationBookId(key.slice(2));
  if (key.startsWith('s:')) return parseStudyBookId(key.slice(2));
  if (key.startsWith('g:')) return parseGlossaryBookId(key.slice(2));
  if (key.startsWith('a:') || key.startsWith('m:')) {
    const rec = entries.get(key);
    if (rec && (rec.kind === 'annotation' || rec.kind === 'bookmark')) return rec.value.bookId;
  }
  return null;
}

async function isLocalBookUnchanged(params: {
  bookId: string;
  scopedLocal: LibraryEntries;
  bookBaseline: Record<string, string>;
  localFileIds: Set<string>;
}): Promise<boolean> {
  const { bookId, scopedLocal, bookBaseline, localFileIds } = params;
  const localBook = scopedLocal.get(`b:${bookId}`);
  if (localBook?.kind === 'book') {
    if (
      localBook.chapters.length === 0
      && !localFileIds.has(bookId)
      && (localBook.meta.originalAsset || localBook.meta.format === 'pdf')
    ) {
      return false;
    }
  }
  const baselineKeys = Object.keys(bookBaseline);
  if (baselineKeys.length !== scopedLocal.size) return false;
  for (const key of baselineKeys) {
    if (!scopedLocal.has(key)) return false;
  }
  for (const [key, record] of scopedLocal) {
    const expectedFp = bookBaseline[key];
    if (!expectedFp) return false;
    const actualFp = await computeRecordSyncFingerprint(record);
    if (!actualFp || actualFp !== expectedFp) return false;
  }
  return true;
}

async function syncGlobalJobsFile(params: {
  storage: ReturnType<typeof webDavStorage>;
  baseline: SyncBaseline;
  listedJobsEntry?: WebDavEntry;
  listedFromFullScan?: boolean;
  legacySidecarTasks: DesktopComputeJobStore[];
  deletedBookIds: Set<string>;
}): Promise<{ changed: boolean; jobsRev?: string; jobsFingerprint?: string }> {
  const {
    storage,
    baseline,
    listedJobsEntry,
    listedFromFullScan = false,
    legacySidecarTasks,
    deletedBookIds,
  } = params;
  const jobsPath = assetPath(JOBS_ASSET);
  const initialLocal = normalizeDesktopComputeJobStore(await getDesktopComputeJobsStore());
  const initialLocalFp = await sha256Hex(JSON.stringify(initialLocal));
  const hasLegacyOrDeletes = legacySidecarTasks.length > 0 || deletedBookIds.size > 0;

  if (!hasLegacyOrDeletes) {
    if (listedFromFullScan) {
      if (listedJobsEntry) {
        const remoteCacheRev = canonicalizeCacheEtag(listedJobsEntry.rev);
        if (
          remoteCacheRev
          && baseline.jobsRev
          && remoteCacheRev === baseline.jobsRev
          && baseline.jobsFingerprint === initialLocalFp
        ) {
          return { changed: false, jobsRev: remoteCacheRev, jobsFingerprint: initialLocalFp };
        }
      } else if (
        initialLocal.jobs.length === 0
        && Object.keys(initialLocal.removedJobs ?? {}).length === 0
      ) {
        return { changed: false, jobsRev: undefined, jobsFingerprint: initialLocalFp };
      }
    } else if (baseline.jobsRev && baseline.jobsFingerprint === initialLocalFp) {
      const head = await storage.headPath(jobsPath);
      if (head) {
        if (head.exists) {
          const headCacheRev = canonicalizeCacheEtag(head.revision);
          if (headCacheRev && headCacheRev === baseline.jobsRev) {
            return { changed: false, jobsRev: headCacheRev, jobsFingerprint: initialLocalFp };
          }
        } else if (
          initialLocal.jobs.length === 0
          && Object.keys(initialLocal.removedJobs ?? {}).length === 0
        ) {
          return { changed: false, jobsRev: undefined, jobsFingerprint: initialLocalFp };
        }
      }
    }
  }

  let anyLocalChanged = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remoteData = await storage.downloadPathWithMeta(jobsPath);
    let remoteStore: DesktopComputeJobStore | null = null;
    let remoteRev: string | null = remoteData?.revision ?? null;
    if (remoteData) {
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(remoteData.bytes));
        remoteStore = normalizeDesktopComputeJobStore(parsed);
      } catch {
        throw new Error('invalid_cloud_library');
      }
    }
    if (!remoteRev && attempt === 0 && listedJobsEntry?.rev) {
      remoteRev = listedJobsEntry.rev;
    }

    const latestLocal = normalizeDesktopComputeJobStore(await getDesktopComputeJobsStore());
    let merged: DesktopComputeJobStore = remoteStore ?? { updatedAt: 0, jobs: [] };
    for (const legacyStore of legacySidecarTasks) {
      merged = mergeDesktopComputeJobStores(merged, legacyStore);
    }
    merged = mergeDesktopComputeJobStores(merged, latestLocal);
    if (deletedBookIds.size > 0) {
      const toRemove = merged.jobs
        .filter((job) => deletedBookIds.has(job.bookId))
        .map((job) => job.id);
      if (toRemove.length > 0) {
        merged = rememberRemovedDesktopJobs(merged, toRemove, Date.now());
      }
    }

    const remoteNeedsUpload = remoteStore
      ? !sameBookTasks(merged, remoteStore)
      : (merged.jobs.length > 0 || Object.keys(merged.removedJobs ?? {}).length > 0);

    let finalRev: string | null = remoteRev;
    if (remoteNeedsUpload) {
      const encoded = new TextEncoder().encode(JSON.stringify(merged));
      const previousFile: CloudFile | undefined = remoteData
        ? { id: jobsPath, name: JOBS_ASSET, revision: remoteRev ?? undefined }
        : undefined;
      try {
        finalRev = await storage.upload(JOBS_ASSET, encoded, previousFile);
      } catch (error) {
        if ((error as Error).message === 'cloud_conflict') continue;
        throw error;
      }
    }

    const postUploadLocal = normalizeDesktopComputeJobStore(await getDesktopComputeJobsStore());
    const toPersist = sameBookTasks(postUploadLocal, latestLocal)
      ? merged
      : mergeDesktopComputeJobStores(merged, postUploadLocal);
    const localChanged = !sameBookTasks(toPersist, postUploadLocal);
    if (localChanged) {
      await saveDesktopComputeJobsStore(toPersist);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('plip:desktop-jobs-changed'));
      }
      anyLocalChanged = true;
    }
    if (!sameBookTasks(toPersist, merged) && attempt < 2) {
      continue;
    }
    return {
      changed: anyLocalChanged,
      jobsRev: canonicalizeCacheEtag(finalRev) ?? undefined,
      jobsFingerprint: await sha256Hex(JSON.stringify(toPersist)),
    };
  }
  throw new Error('cloud_conflict');
}

export async function syncCloudLibrary(session: CloudSession, options?: CloudSyncOptions) {
  const storage = webDavStorage(session);
  const accountKey = session.provider + ':' + session.account;
  const targetBookIdSet = options?.targetBookIds?.length
    ? new Set(options.targetBookIds.filter((id) => typeof id === 'string' && id.length > 0))
    : null;
  const isTargeted = Boolean(targetBookIdSet && targetBookIdSet.size > 0);

  const sync = async () => {
    if (options?.jobsOnly) {
      const baselineKey = 'cloud-sync:baseline:' + accountKey;
      const baseline = (await getKV<SyncBaseline>(baselineKey)) ?? { records: {}, privateBooks: [] };
      const jobsResult = await syncGlobalJobsFile({
        storage,
        baseline,
        legacySidecarTasks: [],
        deletedBookIds: new Set(),
      });
      if (
        jobsResult.jobsRev !== baseline.jobsRev
        || jobsResult.jobsFingerprint !== baseline.jobsFingerprint
      ) {
        const nextBaseline: SyncBaseline = { ...baseline };
        if (jobsResult.jobsRev) nextBaseline.jobsRev = jobsResult.jobsRev;
        else delete nextBaseline.jobsRev;
        if (jobsResult.jobsFingerprint) nextBaseline.jobsFingerprint = jobsResult.jobsFingerprint;
        else delete nextBaseline.jobsFingerprint;
        await setKV(baselineKey, nextBaseline);
      }
      return jobsResult.changed;
    }

    let prefetched: WebDavEntry[] | null = null;
    if (!isTargeted) {
      const initialEntries = await storage.listEntries();
      const hasLegacyFlat = initialEntries.some(
        (entry) => !entry.isDir && !entry.relativePath.includes('/') && entry.name.startsWith('plip-') && entry.name !== 'plip-device-channel-v1.key',
      );
      prefetched = initialEntries;
      if (hasLegacyFlat) {
        await reorganizeWebDavLayout(storage, initialEntries).catch(() => {});
        prefetched = null;
      }
    }

    let appliedAnyChanges = false;
    syncAttempts: for (let attempt = 0; attempt < 3; attempt++) {
      const before = await readWebSyncLibrary(accountKey);
      const localFileIds = new Set(await listOriginalBookFileIds());

      let listedJobsEntry: WebDavEntry | undefined;
      let remoteFiles: CloudFile[];
      if (isTargeted && targetBookIdSet) {
        const targets = await Promise.all(
          [...targetBookIdSet].map(async (bookId) => ({
            bookId,
            dir: `${BOOKS_FOLDER}/${await bookHash(bookId)}`,
            sidecarName: await bookSidecarAssetName(bookId),
          })),
        );
        remoteFiles = [];
        for (let i = 0; i < targets.length; i += LIST_CONCURRENCY) {
          const batch = targets.slice(i, i + LIST_CONCURRENCY);
          const listed = await Promise.all(
            batch.map(async (target) => {
              const entries = await storage.listDirectory(target.dir);
              const found = entries.find((entry) => entry.name === target.sidecarName);
              if (found) {
                return { id: found.relativePath, name: found.name, revision: found.rev } as CloudFile;
              }
              // Flat-root fallback for pre-migration drives (matches Rust targeted inventory).
              const legacy = legacyPath(target.sidecarName);
              if (legacy) {
                const head = await storage.headPath(legacy).catch(() => null);
                if (head?.exists) {
                  return { id: legacy, name: target.sidecarName, revision: head.revision ?? undefined } as CloudFile;
                }
              }
              return null;
            }),
          );
          for (const entry of listed) {
            if (entry) remoteFiles.push(entry);
          }
        }
      } else {
        const listedEntries = prefetched ?? await storage.listEntries();
        prefetched = null;
        const jobsPath = assetPath(JOBS_ASSET);
        listedJobsEntry = listedEntries.find(
          (entry) => !entry.isDir && (entry.relativePath === jobsPath || entry.name === JOBS_ASSET),
        );
        remoteFiles = listedEntries
          .filter((entry) => !entry.isDir && entry.name.startsWith('plip-book-v2-') && entry.name.endsWith('.json'))
          .map((entry) => ({ id: entry.relativePath, name: entry.name, revision: entry.rev }));
      }

      // Pre-index local entries and baseline keys once in O(E) before deciding
      // which remote sidecars can be skipped via ETag match.
      const entriesByBook = indexEntriesByBook(before.entries);
      const emptyLocalEntries: LibraryEntries = new Map();
      const unownedBaselineRecords: Record<string, string> = {};
      const baselineByBook = new Map<string, Record<string, string>>();
      for (const [key, fp] of Object.entries(before.baseline.records ?? {})) {
        const owner = ownerFromSyncKey(key, before.entries);
        if (owner) {
          let bucket = baselineByBook.get(owner);
          if (!bucket) {
            bucket = {};
            baselineByBook.set(owner, bucket);
          }
          bucket[key] = fp;
        } else if (key.startsWith('a:') || key.startsWith('m:')) {
          unownedBaselineRecords[key] = fp;
        }
      }
      const hasUnownedBaseline = Object.keys(unownedBaselineRecords).length > 0;
      const previousPrivate = new Set(before.baseline.privateBooks ?? []);
      const baseSidecarRevs = before.baseline.sidecarRevs ?? {};
      const baseSidecarBookIds = before.baseline.sidecarBookIds ?? {};

      const nextSidecarRevs: Record<string, string> = isTargeted ? { ...baseSidecarRevs } : {};
      const nextSidecarBookIds: Record<string, string> = isTargeted ? { ...baseSidecarBookIds } : {};
      const skippedBookIds = new Set<string>();
      const filesToDownload: CloudFile[] = [];

      for (const file of remoteFiles) {
        const remoteCacheEtag = canonicalizeCacheEtag(file.revision);
        const cachedRev = baseSidecarRevs[file.name];
        const cachedBookId = baseSidecarBookIds[file.name];
        const canCheckSkip =
          Boolean(remoteCacheEtag)
          && Boolean(cachedRev)
          && remoteCacheEtag === cachedRev
          && Boolean(cachedBookId)
          && !hasUnownedBaseline
          && !before.privateBooks.has(cachedBookId!)
          && !previousPrivate.has(cachedBookId!);
        if (
          canCheckSkip
          && (await bookSidecarAssetName(cachedBookId!)) === file.name
          && (await isLocalBookUnchanged({
            bookId: cachedBookId!,
            scopedLocal: entriesByBook.get(cachedBookId!) ?? emptyLocalEntries,
            bookBaseline: baselineByBook.get(cachedBookId!) ?? {},
            localFileIds,
          }))
        ) {
          skippedBookIds.add(cachedBookId!);
          nextSidecarRevs[file.name] = remoteCacheEtag!;
          nextSidecarBookIds[file.name] = cachedBookId!;
          continue;
        }
        filesToDownload.push(file);
      }

      const remote = new Map<string, { file: CloudFile; sidecar: BookSidecar }>();
      for (let i = 0; i < filesToDownload.length; i += LIST_CONCURRENCY) {
        const batch = filesToDownload.slice(i, i + LIST_CONCURRENCY);
        const downloaded = await Promise.all(batch.map(async (file) => {
          const res = await storage.download(file);
          const rawHeaderEtag = res.headers.get('etag');
          const headerEtag = canonicalizeWebdavEtag(rawHeaderEtag) ?? canonicalizeWeakWebdavEtag(rawHeaderEtag);
          const resolvedFile = headerEtag ? { ...file, revision: headerEtag } : file;
          const sidecar = decodeBookSidecar(await readBoundedBytes(res));
          const expected = await bookSidecarAssetName(sidecar.book_id);
          if (expected !== file.name) throw new Error('invalid_cloud_library');
          return { file: resolvedFile, sidecar };
        }));
        for (const item of downloaded) {
          remote.set(item.sidecar.book_id, item);
        }
      }

      const bookIds = new Set<string>();
      if (isTargeted && targetBookIdSet) {
        for (const bookId of targetBookIdSet) {
          if (!skippedBookIds.has(bookId)) bookIds.add(bookId);
        }
      } else {
        for (const [key] of before.entries) if (key.startsWith('b:')) bookIds.add(key.slice(2));
        for (const key of Object.keys(before.baseline.records ?? {})) if (key.startsWith('b:')) bookIds.add(key.slice(2));
        for (const bookId of before.privateBooks) bookIds.add(bookId);
        for (const bookId of remote.keys()) bookIds.add(bookId);
        for (const skippedId of skippedBookIds) bookIds.delete(skippedId);
      }

      const changes: LibraryChanges = new Map();
      const nextRecords = Object.fromEntries(
        Object.entries(before.baseline.records ?? {}).filter(([key]) => /^(b|a|m|t|s|g):/.test(key)),
      );
      const sent = {};
      const legacySidecarTasks: DesktopComputeJobStore[] = [];
      const deletedBookIds = new Set<string>();

      for (const bookId of bookIds) {
        const localBook = before.entries.get(`b:${bookId}`);
        const hasBaseline = Object.hasOwn(before.baseline.records ?? {}, `b:${bookId}`);
        const remoteRow = remote.get(bookId);
        let sidecar = remoteRow?.sidecar;
        if (!sidecar && !localBook && !hasBaseline) continue;
        if (!sidecar) {
          sidecar = emptyBookSidecar(bookId);
          if (!localBook && hasBaseline) {
            sidecar.entries[`b:${bookId}`] = { book: bookId, revision: Date.now(), data: null };
          }
        }
        if (
          sidecar.tasks
          && (sidecar.tasks.jobs.length > 0 || Object.keys(sidecar.tasks.removedJobs ?? {}).length > 0)
        ) {
          legacySidecarTasks.push(sidecar.tasks);
        }

        const scopedLocal = entriesByBook.get(bookId) ?? emptyLocalEntries;
        const scopedBase = hasUnownedBaseline
          ? { ...unownedBaselineRecords, ...(baselineByBook.get(bookId) ?? {}) }
          : (baselineByBook.get(bookId) ?? {});

        const hydrated = await hydrateBookShards({
          remoteState: sidecarToBookState(sidecar),
          localEntries: scopedLocal,
          shards: storage.shards,
        });
        const plan = await mergeBookSidecar({
          bookId,
          localEntries: before.entries,
          scopedLocalEntries: scopedLocal,
          scopedBaselineRecords: scopedBase,
          localPrivate: before.privateBooks.has(bookId),
          localBaseline: before.baseline,
          remote: bookStateToSidecar(hydrated.hydrated, bookId),
        });
        const isDeleted = plan.mergedState.entries[`b:${bookId}`]?.data === null;
        if (isDeleted) deletedBookIds.add(bookId);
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
        const pendingDeletes: string[] = [];
        const wire = await externalizeBookShards({
          mergedState: plan.mergedState,
          remoteBookHashes: hydrated.remoteBookHashes,
          remoteBookAssets: hydrated.remoteBookAssets,
          remoteTransHashes: hydrated.remoteTransHashes,
          remoteTransAssets: hydrated.remoteTransAssets,
          remoteStudyHashes: hydrated.remoteStudyHashes,
          remoteStudyAssets: hydrated.remoteStudyAssets,
          remotePdfHashes: hydrated.remotePdfHashes,
          remotePdfAssets: hydrated.remotePdfAssets,
          remotePagesAssets: hydrated.remotePagesAssets,
          remoteComicBooks: hydrated.remoteComicBooks,
          shards: storage.shards,
          pendingDeletes,
        });
        const nextSidecar = mergeIntoBookSidecar(sidecar, wire, bookId, {
          clearPlugins: isDeleted,
        });
        if (nextSidecar.entries[`b:${bookId}`]?.data === null) {
          const previous = sidecar.entries[`b:${bookId}`]?.data;
          if (previous?.kind === 'book') {
            try {
              const meta = JSON.parse(previous.meta) as { originalAsset?: string; originalHash?: string };
              const asset = meta.originalAsset;
              const ext = asset?.startsWith('plip-pdf-v1-') ? 'pdf' : asset?.split('.').pop();
              if (
                asset
                && ext
                && await isAllowedOriginalFileAssetName(bookId, ext, asset, meta.originalHash)
                && !pendingDeletes.includes(asset)
              ) {
                pendingDeletes.push(asset);
              }
            } catch {
              // Ignore malformed previous metadata.
            }
          }
        }
        const sidecarName = await bookSidecarAssetName(bookId);
        const changedWire =
          JSON.stringify(stripLegacySidecarTasks(nextSidecar)) !==
          JSON.stringify(stripLegacySidecarTasks(sidecar));
        const uploadedSidecar = changedWire || !remoteRow;
        let committedRev: string | null = null;
        if (uploadedSidecar) {
          try {
            committedRev = await storage.upload(
              sidecarName,
              encodeBookSidecar(nextSidecar),
              remoteRow?.file,
            );
          } catch (error) {
            if ((error as Error).message === 'cloud_conflict') continue syncAttempts;
            throw error;
          }
        }
        const resolvedRev = uploadedSidecar ? committedRev : (remoteRow?.file.revision ?? null);
        const cachedEtag = canonicalizeCacheEtag(resolvedRev);
        nextSidecarBookIds[sidecarName] = bookId;
        if (cachedEtag) nextSidecarRevs[sidecarName] = cachedEtag;
        else delete nextSidecarRevs[sidecarName];

        // Pause immediate DELETE of deterministic/content-addressed shard paths
        // during sync: another device can revert (`a -> b -> a`) or republish
        // the same content in the WebDAV TOCTOU window between live sidecar
        // verification and executing HTTP DELETE.
        if (uploadedSidecar && pendingDeletes.length > 0) {
          await deleteUnreferencedBookShards({
            shards: storage.shards,
            pendingDeletes,
            committedState: nextSidecar,
            committedRevision: committedRev,
            preserveReusableAssets: true,
            revisionsMatch: etagsMatch,
            fetchLiveState: async () => {
              const live = await storage.downloadPathWithMeta(assetPath(sidecarName));
              if (!live) return null;
              const liveSidecar = decodeBookSidecar(live.bytes);
              if (liveSidecar.book_id !== bookId) throw new Error('invalid_cloud_library');
              return { state: liveSidecar, revision: live.revision };
            },
          });
        }
        Object.assign(sent, plan.sent);
        for (const [key, value] of plan.apply) changes.set(key, value);
        // Remove all baseline records owned by this book — including deleted child
        // annotations/bookmarks/translations/study/glossary that are no longer in `before.entries`.
        const glossarySyncKey = `g:book_glossary_v1:${Array.from(bookId).length}:${bookId}`;
        delete nextRecords[`b:${bookId}`];
        delete nextRecords[glossarySyncKey];
        for (const key of Object.keys(sidecar.entries)) delete nextRecords[key];
        for (const key of Object.keys(sidecar.translations)) delete nextRecords[`t:${key}`];
        for (const key of Object.keys(sidecar.study ?? {})) delete nextRecords[`s:${key}`];
        for (const key of Object.keys(plan.mergedState.entries)) delete nextRecords[key];
        for (const key of Object.keys(plan.mergedState.translations)) delete nextRecords[`t:${key}`];
        for (const key of Object.keys(plan.mergedState.study ?? {})) delete nextRecords[`s:${key}`];
        for (const key of plan.apply.keys()) delete nextRecords[key];
        for (const key of scopedLocal.keys()) {
          if (key !== `b:${bookId}`) delete nextRecords[key];
        }
        for (const key of Object.keys(baselineByBook.get(bookId) ?? {})) {
          delete nextRecords[key];
        }
        Object.assign(nextRecords, plan.nextBaseline.records);
      }

      if (!isTargeted) {
        // Prune orphaned child baseline keys that no longer exist locally or in any synced book.
        const remoteLiveChildKeys = new Set<string>();
        for (const { sidecar } of remote.values()) {
          for (const key of Object.keys(sidecar.entries)) remoteLiveChildKeys.add(key);
          for (const key of Object.keys(sidecar.translations)) remoteLiveChildKeys.add(`t:${key}`);
          for (const key of Object.keys(sidecar.study ?? {})) remoteLiveChildKeys.add(`s:${key}`);
          if (sidecar.glossary) {
            remoteLiveChildKeys.add(
              `g:book_glossary_v1:${Array.from(sidecar.book_id).length}:${sidecar.book_id}`,
            );
          }
        }
        for (const key of Object.keys(nextRecords)) {
          if (
            !key.startsWith('a:')
            && !key.startsWith('m:')
            && !key.startsWith('t:')
            && !key.startsWith('s:')
            && !key.startsWith('g:')
          ) {
            continue;
          }
          if (before.entries.has(key) || changes.has(key)) continue;
          if (!remoteLiveChildKeys.has(key)) delete nextRecords[key];
        }
      }

      const jobsResult = await syncGlobalJobsFile({
        storage,
        baseline: before.baseline,
        listedJobsEntry,
        listedFromFullScan: !isTargeted,
        legacySidecarTasks,
        deletedBookIds,
      });
      if (jobsResult.changed) appliedAnyChanges = true;

      const nextBaseline: SyncBaseline = {
        records: nextRecords,
        privateBooks: [...before.privateBooks],
        ...(Object.keys(nextSidecarRevs).length ? { sidecarRevs: nextSidecarRevs } : {}),
        ...(Object.keys(nextSidecarBookIds).length ? { sidecarBookIds: nextSidecarBookIds } : {}),
        ...(jobsResult.jobsRev ? { jobsRev: jobsResult.jobsRev } : {}),
        ...(jobsResult.jobsFingerprint ? { jobsFingerprint: jobsResult.jobsFingerprint } : {}),
      };
      const applied = await applyWebSyncLibrary(before, changes, nextBaseline, sent);
      if (!applied) continue syncAttempts;

      const conversationsChanged = isTargeted ? false : await syncAgentConversations(storage);
      return appliedAnyChanges || changes.size > 0 || jobsResult.changed || conversationsChanged;
    }
    throw new Error('cloud_conflict');
  };
  return withWebSyncLock(sync);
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
  for (const field of ['entries', 'translations', 'translation_shards', 'study', 'study_shards'] as const) {
    if (home[field] == null && flat[field] == null) continue;
    out[field] = mergeRevisionMaps(home[field], flat[field]);
  }
  const revisionOf = (item: unknown) => {
    const value = item && typeof item === 'object' ? (item as { revision?: unknown }).revision : 0;
    return typeof value === 'number' ? value : 0;
  };
  if (flat.glossary != null && (home.glossary == null || revisionOf(flat.glossary) > revisionOf(home.glossary))) {
    out.glossary = flat.glossary;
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
  const remoteBytes = await storage.shards.fetchShard(AGENT_CONVERSATIONS_ASSET);
  let remote: SyncedConversationsFile['items'] = {};
  if (remoteBytes) {
    try {
      const file = JSON.parse(new TextDecoder().decode(remoteBytes)) as SyncedConversationsFile;
      if (file && file.items && typeof file.items === 'object') remote = file.items;
    } catch { remote = {}; }
  }
  const hasLocalStorage = typeof window !== 'undefined' && Boolean(window.localStorage);
  const localRaw = hasLocalStorage ? window.localStorage.getItem(CONVERSATIONS_KEY) : null;
  const deletedRaw = hasLocalStorage ? window.localStorage.getItem(CONVERSATIONS_DELETED_KEY) : null;
  const local = conversationsToSynced(localRaw, deletedRaw);
  const { merged, changed } = mergeConversations(local, remote);
  const next = conversationsFromSynced(merged);
  const nextRaw = JSON.stringify(next);
  const nextTombstones = conversationTombstonesFromSynced(merged);
  const nextDeletedRaw = JSON.stringify(nextTombstones);
  let localChanged = false;
  if (hasLocalStorage) {
    if (nextRaw !== (localRaw ?? '[]')) {
      window.localStorage.setItem(CONVERSATIONS_KEY, nextRaw);
      localChanged = true;
    }
    if (nextDeletedRaw !== (deletedRaw ?? '{}')) {
      window.localStorage.setItem(CONVERSATIONS_DELETED_KEY, nextDeletedRaw);
      localChanged = true;
    }
  }
  if (changed || (!remoteBytes && Object.keys(merged).length > 0)) {
    const file: SyncedConversationsFile = { version: 1, items: merged };
    await storage.shards.saveShard(AGENT_CONVERSATIONS_ASSET, new TextEncoder().encode(JSON.stringify(file)));
  }
  return localChanged;
}
