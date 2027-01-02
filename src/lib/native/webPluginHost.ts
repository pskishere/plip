import { unzipSync } from 'fflate';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  compareSemver,
  encodePluginIconDataUrl,
  normalizePublicHttpsUrl,
  parsePluginRegistryIndex,
  type PluginRegistryIndex,
} from '../../core/plugins/pluginRegistry';
import { findForbiddenPluginSyntax } from '../../core/plugins/sandboxRunner';
import {
  validateSourceManifest,
  type HostHttpRequest,
  type HostHttpResponse,
  type SourcePluginManifest,
} from '../../core/plugins/sourceProtocol';
import { exactArrayBuffer, sha256Hex, uint8ToBase64 } from '../bytes';
import type {
  InstalledPluginInfo,
  PluginSignatureSpec,
  PluginSignatureVerification,
  StagedPluginPreview,
} from './pluginHost';

declare const __PLIP_APP_VERSION__: string | undefined;
const APP_VERSION =
  typeof __PLIP_APP_VERSION__ !== 'undefined' && __PLIP_APP_VERSION__.trim()
    ? __PLIP_APP_VERSION__.trim()
    : '1.0.2';
const WEB_PLUGIN_DB_NAME = 'plip_web_plugins_v1';
const WEB_PLUGIN_DB_VERSION = 1;
const STORE_PLUGINS = 'plugins';
const STORE_KV = 'kv';
const STORE_CREDENTIALS = 'credentials';
const STORE_SECRETS = 'secrets';

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 64;
const MAX_ENTRY_CODE_BYTES = 2 * 1024 * 1024;
const MAX_ICON_BYTES = 256 * 1024;

interface StoredPluginVersion {
  manifest: SourcePluginManifest;
  entryCode: string;
  iconDataUrl?: string;
}

interface StoredPluginRecord extends StoredPluginVersion {
  id: string;
  enabled: boolean;
  installedAt: number;
}

interface StoredCredentialsRecord {
  pluginId: string;
  origins: string[];
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
  rememberedForm?: Record<string, string>;
}

interface StagedWebPlugin {
  stageId: string;
  manifest: SourcePluginManifest;
  entryCode: string;
  iconDataUrl?: string;
  sha256: string;
  sizeBytes: number;
  signatureVerification: PluginSignatureVerification;
}

const stagedPlugins = new Map<string, StagedWebPlugin>();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

function randomId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      return await sha256Hex(bytes);
    } catch {
      // Fall back to pure JS SHA-256 on non-secure HTTP dev origins.
    }
  }
  const digest = sha256(bytes);
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function decodeBase64ToBytes(raw: string): Uint8Array | null {
  try {
    const clean = raw.trim();
    const binary = atob(clean);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function verifyWebPluginSignature(
  manifest: SourcePluginManifest,
  sha256Lower: string,
  signature?: PluginSignatureSpec,
): Promise<PluginSignatureVerification> {
  if (!signature) return { status: 'unverified' };
  if (signature.algorithm !== 'ed25519') {
    throw new Error('invalid_signature');
  }
  const rawSig = decodeBase64ToBytes(signature.value);
  if (!rawSig || rawSig.byteLength !== 64) {
    throw new Error('invalid_signature');
  }
  const pubBase64 = signature.publicKey?.trim();
  if (!pubBase64) {
    return { status: 'unverified' };
  }
  const rawPub = decodeBase64ToBytes(pubBase64);
  if (!rawPub || rawPub.byteLength !== 32) {
    throw new Error('invalid_signature');
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return { status: 'unverified' };
  }
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      exactArrayBuffer(rawPub),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const payload = utf8Encoder.encode(
      `plip-plugin-v1\n${manifest.id.trim()}\n${manifest.version.trim()}\n${sha256Lower}`,
    );
    const valid = await crypto.subtle.verify(
      'Ed25519',
      key,
      exactArrayBuffer(rawSig),
      exactArrayBuffer(payload),
    );
    if (!valid) throw new Error('invalid_signature');
    return {
      status: 'verified-publisher',
      keyId: signature.keyId,
    };
  } catch (err) {
    if (err instanceof Error && err.message === 'invalid_signature') throw err;
    // Older browsers lacking WebCrypto Ed25519 fall back cleanly to unverified.
    return { status: 'unverified' };
  }
}

function normalizeArchivePath(rawPath: string): string | null {
  const cleaned = rawPath.replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    return null;
  }
  if (cleaned.endsWith('/')) return '';
  const parts = cleaned.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return cleaned;
}

function isPluginDomainMatch(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  const pat = pattern.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || !pat) return false;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // `.example.com`
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pat;
}

function isPluginHttpsUrlAllowed(rawUrl: string, domainPatterns: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  return domainPatterns.some((pattern) => isPluginDomainMatch(parsed.hostname, pattern));
}

function isSafePublicHttpsUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !host
    || host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host === 'internal'
    || host.endsWith('.internal')
    || host === 'home.arpa'
    || host.endsWith('.home.arpa')
    || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    || host.includes(':')
  ) {
    return false;
  }
  return host.includes('.');
}

async function inspectWebPluginArchive(
  bytes: Uint8Array,
  expectedSha256?: string,
  signature?: PluginSignatureSpec,
): Promise<Omit<StagedWebPlugin, 'stageId'>> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error('invalid_plugin_archive_size');
  }
  const actualSha = (await computeSha256Hex(bytes)).toLowerCase();
  const cleanExpected = expectedSha256?.trim().toLowerCase();
  if (cleanExpected && cleanExpected !== actualSha) {
    throw new Error('sha256_mismatch');
  }

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(bytes);
  } catch {
    throw new Error('invalid_plugin_archive');
  }

  const files = new Map<string, Uint8Array>();
  let entryCount = 0;
  for (const [rawPath, content] of Object.entries(unzipped)) {
    entryCount += 1;
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      throw new Error('invalid_plugin_archive_entries');
    }
    const normalized = normalizeArchivePath(rawPath);
    if (normalized === null) {
      throw new Error('invalid_plugin_path');
    }
    if (normalized === '') continue;
    if (files.has(normalized)) {
      throw new Error('duplicate_plugin_path');
    }
    files.set(normalized, content);
  }

  const manifestBytes = files.get('manifest.json');
  if (!manifestBytes) {
    throw new Error('missing_plugin_manifest');
  }
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(utf8Decoder.decode(manifestBytes));
  } catch {
    throw new Error('invalid_plugin_manifest');
  }
  const validated = validateSourceManifest(manifestJson);
  if (!validated.ok) {
    throw new Error('invalid_plugin_manifest');
  }
  const manifest = validated.manifest;

  if (!manifest.platforms.includes('web')) {
    throw new Error('unsupported_platform');
  }
  if (compareSemver(APP_VERSION, manifest.minAppVersion) < 0) {
    throw new Error('app_version_too_old');
  }

  const entryBytes = files.get(manifest.entry);
  if (!entryBytes || entryBytes.byteLength === 0 || entryBytes.byteLength > MAX_ENTRY_CODE_BYTES) {
    throw new Error('missing_plugin_entry');
  }
  const entryCode = utf8Decoder.decode(entryBytes);
  if (findForbiddenPluginSyntax(entryCode)) {
    throw new Error('plugin_forbidden_syntax');
  }

  let iconDataUrl: string | undefined;
  if (manifest.icon) {
    const iconBytes = files.get(manifest.icon);
    if (!iconBytes || iconBytes.byteLength === 0 || iconBytes.byteLength > MAX_ICON_BYTES) {
      throw new Error('missing_plugin_icon');
    }
    const encoded = encodePluginIconDataUrl(manifest.icon, iconBytes);
    if (!encoded) {
      throw new Error('invalid_plugin_icon');
    }
    iconDataUrl = encoded;
  }

  const signatureVerification = await verifyWebPluginSignature(manifest, actualSha, signature);

  return {
    manifest,
    entryCode,
    ...(iconDataUrl ? { iconDataUrl } : {}),
    sha256: actualSha,
    sizeBytes: bytes.byteLength,
    signatureVerification,
  };
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openWebPluginDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('storage_unavailable'));
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(WEB_PLUGIN_DB_NAME, WEB_PLUGIN_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_PLUGINS)) {
          db.createObjectStore(STORE_PLUGINS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
        if (!db.objectStoreNames.contains(STORE_CREDENTIALS)) {
          db.createObjectStore(STORE_CREDENTIALS, { keyPath: 'pluginId' });
        }
        if (!db.objectStoreNames.contains(STORE_SECRETS)) {
          db.createObjectStore(STORE_SECRETS);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onblocked = () => {
        dbPromise = null;
        reject(new Error('storage_blocked'));
      };
      request.onerror = () => {
        dbPromise = null;
        reject(request.error ?? new Error('storage_unavailable'));
      };
    });
  }
  return dbPromise;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('storage_error'));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('storage_error'));
    tx.onabort = () => reject(tx.error ?? new Error('storage_aborted'));
  });
}

async function getStoredPluginRecord(pluginId: string): Promise<StoredPluginRecord | null> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_PLUGINS, 'readonly');
  const record = await idbRequest(tx.objectStore(STORE_PLUGINS).get(pluginId));
  return (record as StoredPluginRecord | undefined) ?? null;
}

export async function webListInstalledPlugins(): Promise<InstalledPluginInfo[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_PLUGINS, 'readonly');
  const records = (await idbRequest(tx.objectStore(STORE_PLUGINS).getAll())) as StoredPluginRecord[];
  return records
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((record) => ({
      manifest: record.manifest,
      enabled: record.enabled !== false,
      ...(record.iconDataUrl ? { iconDataUrl: record.iconDataUrl } : {}),
    }));
}

export async function webSetPluginEnabled(pluginId: string, enabled: boolean): Promise<boolean> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_PLUGINS, 'readwrite');
  const store = tx.objectStore(STORE_PLUGINS);
  const existing = (await idbRequest(store.get(pluginId))) as StoredPluginRecord | undefined;
  if (!existing) throw new Error('plugin_not_found');
  existing.enabled = Boolean(enabled);
  store.put(existing);
  await idbTransactionDone(tx);
  return existing.enabled;
}

export async function webStagePluginArchive(
  bytes: Uint8Array,
  expectedSha256?: string,
  signature?: PluginSignatureSpec,
): Promise<StagedPluginPreview> {
  const inspected = await inspectWebPluginArchive(bytes, expectedSha256, signature);
  const stageId = randomId('stage');
  while (stagedPlugins.size >= 8) {
    const oldest = stagedPlugins.keys().next().value;
    if (oldest === undefined) break;
    stagedPlugins.delete(oldest);
  }
  stagedPlugins.set(stageId, { stageId, ...inspected });
  return {
    stageId,
    manifest: inspected.manifest,
    sha256: inspected.sha256,
    sizeBytes: inspected.sizeBytes,
    ...(inspected.iconDataUrl ? { iconDataUrl: inspected.iconDataUrl } : {}),
    signatureVerification: inspected.signatureVerification,
  };
}

function pluginApiPath(subpath: string): string {
  return `./api/plugin/${subpath}`;
}

function isSameOriginUrl(rawUrl: string): boolean {
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  try {
    return new URL(rawUrl).origin === window.location.origin;
  } catch {
    return false;
  }
}

async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(input, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw new Error('timeout');
    }
    throw new Error('network');
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function parseProxyErrorCode(res: Response, fallback: string): Promise<string> {
  try {
    const json = (await res.json()) as { code?: unknown };
    if (typeof json?.code === 'string' && json.code.trim()) return json.code.trim();
  } catch {
    // Non-JSON proxy error
  }
  if (res.status === 401 || res.status === 403) return 'auth_required';
  if (res.status === 404) return 'not_found';
  if (res.status === 429) return 'rate_limited';
  if (res.status === 413) return 'too_large';
  if (res.status === 504) return 'timeout';
  return fallback;
}

async function fetchPackageBytesDirect(url: string, sameOrigin: boolean, timeoutMs: number): Promise<Uint8Array> {
  const res = await fetchWithTimeout(
    url,
    sameOrigin
      ? { credentials: 'same-origin', cache: 'no-cache' }
      : { mode: 'cors', credentials: 'omit', cache: 'no-cache' },
    timeoutMs,
  );
  if (!res.ok) {
    if (res.status === 404) throw new Error('not_found');
    if (res.status === 429) throw new Error('rate_limited');
    throw new Error('download_failed');
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function webStagePluginUrl(
  url: string,
  expectedSha256?: string,
  signature?: PluginSignatureSpec,
): Promise<StagedPluginPreview> {
  const normalized = normalizePublicHttpsUrl(url);
  if (!normalized) throw new Error('invalid_url');

  const sameOrigin = isSameOriginUrl(normalized);
  if (sameOrigin) {
    try {
      const bytes = await fetchPackageBytesDirect(normalized, true, 45_000);
      return await webStagePluginArchive(bytes, expectedSha256, signature);
    } catch (directErr) {
      const code = directErr instanceof Error ? directErr.message : '';
      if (code && code !== 'network' && code !== 'timeout') {
        throw directErr;
      }
      // Fall through to proxy on transient direct error.
    }
  }

  let proxyError: Error | null = null;
  try {
    const res = await fetchWithTimeout(
      pluginApiPath(`package?url=${encodeURIComponent(normalized)}`),
      { credentials: 'same-origin', cache: 'no-store' },
      45_000,
    );
    if (!res.ok) {
      proxyError = new Error(await parseProxyErrorCode(res, 'download_failed'));
    } else {
      const bytes = new Uint8Array(await res.arrayBuffer());
      return await webStagePluginArchive(bytes, expectedSha256, signature);
    }
  } catch (err) {
    proxyError = err instanceof Error ? err : new Error('network');
  }

  // If the server proxy is unreachable or blocked from upstream (e.g. GitHub), try direct CORS.
  if (!sameOrigin && proxyError && (proxyError.message === 'network' || proxyError.message === 'timeout' || proxyError.message === 'download_failed' || proxyError.message === 'not_found')) {
    try {
      const bytes = await fetchPackageBytesDirect(normalized, false, 30_000);
      return await webStagePluginArchive(bytes, expectedSha256, signature);
    } catch {
      // Preserve the primary proxy error when CORS fallback also fails.
    }
  }

  throw proxyError ?? new Error('download_failed');
}

export async function webCommitStagedPlugin(stageId: string): Promise<SourcePluginManifest> {
  const staged = stagedPlugins.get(stageId);
  if (!staged) throw new Error('staged_plugin_not_found');
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_PLUGINS, 'readwrite');
  const store = tx.objectStore(STORE_PLUGINS);
  const existing = (await idbRequest(store.get(staged.manifest.id))) as StoredPluginRecord | undefined;
  const next: StoredPluginRecord = {
    id: staged.manifest.id,
    manifest: staged.manifest,
    entryCode: staged.entryCode,
    ...(staged.iconDataUrl ? { iconDataUrl: staged.iconDataUrl } : {}),
    enabled: existing ? existing.enabled : true,
    installedAt: Date.now(),
  };
  store.put(next);
  await idbTransactionDone(tx);
  stagedPlugins.delete(stageId);
  if (staged.manifest.auth?.type !== 'form') {
    await webClearPluginFormCredentials(staged.manifest.id).catch(() => {});
  }
  return staged.manifest;
}

export async function webDiscardStagedPlugin(stageId: string): Promise<void> {
  stagedPlugins.delete(stageId);
}

async function deletePrefixKeys(store: IDBObjectStore, prefix: string): Promise<void> {
  const keys = (await idbRequest(store.getAllKeys())) as unknown[];
  for (const key of keys) {
    if (typeof key === 'string' && key.startsWith(prefix)) {
      store.delete(key);
    }
  }
}

export async function webUninstallPlugin(
  pluginId: string,
  options?: { clearAuth?: boolean },
): Promise<void> {
  const db = await openWebPluginDb();
  const stores = options?.clearAuth
    ? [STORE_PLUGINS, STORE_KV, STORE_CREDENTIALS, STORE_SECRETS]
    : [STORE_PLUGINS, STORE_KV];
  const tx = db.transaction(stores, 'readwrite');
  tx.objectStore(STORE_PLUGINS).delete(pluginId);
  await deletePrefixKeys(tx.objectStore(STORE_KV), `${pluginId}\0`);
  if (options?.clearAuth) {
    tx.objectStore(STORE_CREDENTIALS).delete(pluginId);
    await deletePrefixKeys(tx.objectStore(STORE_SECRETS), `${pluginId}\0`);
  }
  await idbTransactionDone(tx);
}

export async function webReadPluginEntry(pluginId: string): Promise<string> {
  const record = await getStoredPluginRecord(pluginId);
  if (!record) throw new Error('plugin_not_found');
  if (record.enabled === false) throw new Error('plugin_disabled');
  return record.entryCode;
}

async function parseRegistryResponse(res: Response): Promise<PluginRegistryIndex> {
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error('invalid_registry_json');
  }
  const parsed = parsePluginRegistryIndex(json);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.index;
}

async function fetchRegistryDirect(
  url: string,
  sameOrigin: boolean,
  timeoutMs: number,
): Promise<PluginRegistryIndex> {
  const res = await fetchWithTimeout(
    url,
    sameOrigin
      ? { credentials: 'same-origin', cache: 'no-cache', headers: { accept: 'application/json, */*;q=0.1' } }
      : { mode: 'cors', credentials: 'omit', cache: 'no-cache', headers: { accept: 'application/json, */*;q=0.1' } },
    timeoutMs,
  );
  if (!res.ok) {
    if (res.status === 404) throw new Error('not_found');
    if (res.status === 429) throw new Error('rate_limited');
    throw new Error('download_failed');
  }
  return parseRegistryResponse(res);
}

export async function webFetchPluginRegistry(url: string): Promise<PluginRegistryIndex> {
  const normalized = normalizePublicHttpsUrl(url);
  if (!normalized) throw new Error('invalid_url');

  const sameOrigin = isSameOriginUrl(normalized);
  if (sameOrigin) {
    try {
      return await fetchRegistryDirect(normalized, true, 20_000);
    } catch (directErr) {
      const code = directErr instanceof Error ? directErr.message : '';
      if (code && code !== 'network' && code !== 'timeout') {
        throw directErr;
      }
      // Fall through to proxy on transient direct error.
    }
  }

  let proxyError: Error | null = null;
  try {
    const res = await fetchWithTimeout(
      pluginApiPath(`registry?url=${encodeURIComponent(normalized)}`),
      { credentials: 'same-origin', cache: 'no-store' },
      20_000,
    );
    if (!res.ok) {
      proxyError = new Error(await parseProxyErrorCode(res, 'network'));
    } else {
      return await parseRegistryResponse(res);
    }
  } catch (err) {
    proxyError = err instanceof Error ? err : new Error('network');
  }

  // If the server proxy fails (e.g. VPS cannot reach upstream), try direct CORS from the browser.
  if (!sameOrigin && proxyError && (proxyError.message === 'network' || proxyError.message === 'timeout' || proxyError.message === 'not_found' || proxyError.message === 'download_failed')) {
    try {
      return await fetchRegistryDirect(normalized, false, 15_000);
    } catch {
      // Preserve the primary proxy error when CORS fallback also fails.
    }
  }

  throw proxyError ?? new Error('network');
}

export async function webFetchDevWorkspaceRegistry(): Promise<PluginRegistryIndex | null> {
  if (!import.meta.env.DEV) return null;
  try {
    const res = await fetch(pluginApiPath('dev/registry'), { credentials: 'same-origin' });
    if (!res.ok) return null;
    const json = (await res.json()) as unknown;
    const parsed = parsePluginRegistryIndex(json);
    return parsed.ok ? parsed.index : null;
  } catch {
    return null;
  }
}

export async function webStageDevWorkspacePackage(
  fileName: string,
  expectedSha256?: string,
  signature?: PluginSignatureSpec,
): Promise<StagedPluginPreview> {
  const res = await fetch(pluginApiPath(`dev/package/${encodeURIComponent(fileName)}`), {
    credentials: 'same-origin',
  }).catch(() => {
    throw new Error('network');
  });
  if (!res.ok) {
    throw new Error(await parseProxyErrorCode(res, 'download_failed'));
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return webStagePluginArchive(bytes, expectedSha256, signature);
}

export async function webPluginStorageGet(pluginId: string, key: string): Promise<string | null> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_KV, 'readonly');
  const val = await idbRequest(tx.objectStore(STORE_KV).get(`${pluginId}\0${key}`));
  return typeof val === 'string' ? val : null;
}

export async function webPluginStorageSet(pluginId: string, key: string, value: string): Promise<void> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_KV, 'readwrite');
  tx.objectStore(STORE_KV).put(value, `${pluginId}\0${key}`);
  await idbTransactionDone(tx);
}

export async function webPluginStorageRemove(pluginId: string, key: string): Promise<void> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_KV, 'readwrite');
  tx.objectStore(STORE_KV).delete(`${pluginId}\0${key}`);
  await idbTransactionDone(tx);
}

export async function webListPluginSettingSecretKeys(pluginId: string): Promise<string[]> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_SECRETS, 'readonly');
  const keys = (await idbRequest(tx.objectStore(STORE_SECRETS).getAllKeys())) as unknown[];
  const prefix = `${pluginId}\0`;
  return keys
    .filter((k): k is string => typeof k === 'string' && k.startsWith(prefix))
    .map((k) => k.slice(prefix.length))
    .sort();
}

async function webGetPluginSettingSecret(pluginId: string, key: string): Promise<string | null> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_SECRETS, 'readonly');
  const val = await idbRequest(tx.objectStore(STORE_SECRETS).get(`${pluginId}\0${key}`));
  return typeof val === 'string' ? val : null;
}

export async function webSetPluginSettingSecret(
  pluginId: string,
  key: string,
  value: string,
): Promise<void> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_SECRETS, 'readwrite');
  tx.objectStore(STORE_SECRETS).put(value, `${pluginId}\0${key}`);
  await idbTransactionDone(tx);
}

export async function webRemovePluginSettingSecret(pluginId: string, key: string): Promise<void> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_SECRETS, 'readwrite');
  tx.objectStore(STORE_SECRETS).delete(`${pluginId}\0${key}`);
  await idbTransactionDone(tx);
}

export async function webSavePluginCredentials(
  pluginId: string,
  payload: {
    origins: string[];
    cookies?: Record<string, string>;
    headers?: Record<string, string>;
  },
): Promise<void> {
  const record = await getStoredPluginRecord(pluginId);
  if (!record) throw new Error('plugin_not_found');
  const allowedOrigins: string[] = [];
  for (const rawOrigin of payload.origins) {
    try {
      const parsed = new URL(rawOrigin);
      if (isPluginHttpsUrlAllowed(parsed.origin, record.manifest.domains)) {
        if (!allowedOrigins.includes(parsed.origin)) {
          allowedOrigins.push(parsed.origin);
        }
      }
    } catch {
      // Skip invalid origins.
    }
  }
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_CREDENTIALS, 'readwrite');
  const store = tx.objectStore(STORE_CREDENTIALS);
  const existing = (await idbRequest(store.get(pluginId))) as StoredCredentialsRecord | undefined;
  const next: StoredCredentialsRecord = {
    pluginId,
    origins: allowedOrigins,
    ...(payload.cookies ? { cookies: payload.cookies } : {}),
    ...(payload.headers ? { headers: payload.headers } : {}),
    ...(existing?.rememberedForm ? { rememberedForm: existing.rememberedForm } : {}),
  };
  store.put(next);
  await idbTransactionDone(tx);
}

async function webGetPluginCredentials(pluginId: string): Promise<StoredCredentialsRecord | null> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_CREDENTIALS, 'readonly');
  const record = await idbRequest(tx.objectStore(STORE_CREDENTIALS).get(pluginId));
  return (record as StoredCredentialsRecord | undefined) ?? null;
}

export async function webHasPluginAuthCookies(pluginId: string): Promise<boolean> {
  const creds = await webGetPluginCredentials(pluginId);
  return Boolean(
    creds
    && creds.origins.length > 0
    && (
      (creds.cookies && Object.keys(creds.cookies).length > 0)
      || (creds.headers && Object.keys(creds.headers).length > 0)
    ),
  );
}

export async function webClearPluginAuthCookies(pluginId: string): Promise<void> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_CREDENTIALS, 'readwrite');
  const store = tx.objectStore(STORE_CREDENTIALS);
  const existing = (await idbRequest(store.get(pluginId))) as StoredCredentialsRecord | undefined;
  if (existing?.rememberedForm && Object.keys(existing.rememberedForm).length > 0) {
    store.put({
      pluginId,
      origins: [],
      rememberedForm: existing.rememberedForm,
    } satisfies StoredCredentialsRecord);
  } else {
    store.delete(pluginId);
  }
  await idbTransactionDone(tx);
}

function isValidFormFieldValue(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= 4096
    && !/[\x00-\x1f\x7f]/.test(value)
  );
}

function getAllowedFormFields(manifest: SourcePluginManifest): string[] {
  if (manifest.auth?.type !== 'form' || !Array.isArray(manifest.auth.fields)) return [];
  return manifest.auth.fields
    .map((field) => field.name?.trim() ?? '')
    .filter((name) => name.length > 0 && name.length <= 64)
    .slice(0, 16);
}

export async function webSavePluginFormCredentials(
  pluginId: string,
  fields: Record<string, string>,
): Promise<void> {
  const record = await getStoredPluginRecord(pluginId);
  if (!record) throw new Error('plugin_not_found');
  const allowed = getAllowedFormFields(record.manifest);
  if (allowed.length === 0) throw new Error('auth_not_form');
  const sanitized: Record<string, string> = {};
  for (const key of allowed) {
    if (Object.hasOwn(fields, key)) {
      const value = fields[key];
      if (!isValidFormFieldValue(value)) throw new Error('invalid_form_field');
      sanitized[key] = value;
    }
  }
  if (Object.keys(sanitized).length === 0) throw new Error('empty_form_credentials');
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_CREDENTIALS, 'readwrite');
  const store = tx.objectStore(STORE_CREDENTIALS);
  const existing = (await idbRequest(store.get(pluginId))) as StoredCredentialsRecord | undefined;
  const next: StoredCredentialsRecord = {
    pluginId,
    origins: existing?.origins ?? [],
    ...(existing?.cookies ? { cookies: existing.cookies } : {}),
    ...(existing?.headers ? { headers: existing.headers } : {}),
    rememberedForm: sanitized,
  };
  store.put(next);
  await idbTransactionDone(tx);
}

export async function webLoadPluginFormCredentials(
  pluginId: string,
): Promise<Record<string, string> | null> {
  const record = await getStoredPluginRecord(pluginId);
  if (!record) return null;
  const allowed = getAllowedFormFields(record.manifest);
  if (allowed.length === 0) return null;
  const creds = await webGetPluginCredentials(pluginId);
  const stored = creds?.rememberedForm;
  if (!stored) return null;
  const out: Record<string, string> = {};
  for (const key of allowed) {
    const value = stored[key];
    if (isValidFormFieldValue(value)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export async function webClearPluginFormCredentials(pluginId: string): Promise<void> {
  const db = await openWebPluginDb();
  const tx = db.transaction(STORE_CREDENTIALS, 'readwrite');
  const store = tx.objectStore(STORE_CREDENTIALS);
  const existing = (await idbRequest(store.get(pluginId))) as StoredCredentialsRecord | undefined;
  if (!existing?.rememberedForm) {
    await idbTransactionDone(tx);
    return;
  }
  const hasSessionCreds =
    existing.origins.length > 0
    && (
      (existing.cookies && Object.keys(existing.cookies).length > 0)
      || (existing.headers && Object.keys(existing.headers).length > 0)
    );
  if (hasSessionCreds) {
    const next: StoredCredentialsRecord = {
      pluginId,
      origins: existing.origins,
      ...(existing.cookies ? { cookies: existing.cookies } : {}),
      ...(existing.headers ? { headers: existing.headers } : {}),
    };
    store.put(next);
  } else {
    store.delete(pluginId);
  }
  await idbTransactionDone(tx);
}

async function buildAuthorizedHeaders(
  pluginId: string,
  targetUrl: string,
  baseHeaders?: Record<string, string>,
  authSpec?: HostHttpRequest['auth'],
): Promise<Record<string, string>> {
  const merged: Record<string, string> = {};
  if (baseHeaders) {
    for (const [k, v] of Object.entries(baseHeaders)) {
      if (typeof v === 'string') merged[k] = v;
    }
  }
  const targetOrigin = new URL(targetUrl).origin;
  const creds = await webGetPluginCredentials(pluginId);
  if (creds && creds.origins.includes(targetOrigin)) {
    if (creds.headers) {
      for (const [k, v] of Object.entries(creds.headers)) {
        if (typeof v === 'string') merged[k] = v;
      }
    }
    if (creds.cookies && Object.keys(creds.cookies).length > 0) {
      const cookieStr = Object.entries(creds.cookies)
        .filter(([k, v]) => k && typeof v === 'string')
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      if (cookieStr) {
        const existingKey = Object.keys(merged).find((k) => k.toLowerCase() === 'cookie');
        merged[existingKey ?? 'cookie'] = existingKey
          ? `${merged[existingKey]}; ${cookieStr}`
          : cookieStr;
      }
    }
  }
  if (authSpec) {
    if (authSpec.kind === 'bearer') {
      const secret = await webGetPluginSettingSecret(pluginId, authSpec.secretKey);
      if (secret) merged.authorization = `Bearer ${secret}`;
    } else if (authSpec.kind === 'basic') {
      const secret = await webGetPluginSettingSecret(pluginId, authSpec.secretKey);
      const user = authSpec.usernameKey
        ? (await webPluginStorageGet(pluginId, authSpec.usernameKey)) ?? ''
        : '';
      if (secret) merged.authorization = `Basic ${uint8ToBase64(new TextEncoder().encode(`${user}:${secret}`))}`;
    } else if (authSpec.kind === 'header') {
      const secret = await webGetPluginSettingSecret(pluginId, authSpec.secretKey);
      if (secret) {
        merged[authSpec.headerName] = `${authSpec.prefix ?? ''}${secret}`;
      }
    }
  }
  return merged;
}

export async function webPluginHttpFetch(
  pluginId: string,
  request: HostHttpRequest,
): Promise<HostHttpResponse> {
  const record = await getStoredPluginRecord(pluginId);
  if (!record) throw new Error('plugin_not_found');
  if (record.enabled === false) throw new Error('plugin_disabled');
  if (!isPluginHttpsUrlAllowed(request.url, record.manifest.domains)) {
    throw new Error('domain_not_allowed');
  }
  const headers = await buildAuthorizedHeaders(pluginId, request.url, request.headers, request.auth);
  const timeoutMs = Math.max(5_000, Math.min(120_000, (request.timeoutMs ?? 30_000) + 5_000));
  const res = await fetchWithTimeout(pluginApiPath('fetch'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: request.url,
      method: request.method ?? 'GET',
      headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.redirect ? { redirect: request.redirect } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
    }),
  }, timeoutMs);
  if (!res.ok) {
    throw new Error(await parseProxyErrorCode(res, 'network'));
  }
  try {
    return (await res.json()) as HostHttpResponse;
  } catch {
    throw new Error('invalid_response');
  }
}

export async function webFetchPluginAsset(pluginId: string, url: string): Promise<string> {
  const record = await getStoredPluginRecord(pluginId);
  if (!record) throw new Error('plugin_not_found');
  if (record.enabled === false) throw new Error('plugin_disabled');
  const allowedDomains = [
    ...(record.manifest.assetDomains ?? []),
    ...record.manifest.domains,
  ];
  if (!isPluginHttpsUrlAllowed(url, allowedDomains)) {
    throw new Error('domain_not_allowed');
  }
  const res = await fetchWithTimeout(pluginApiPath('asset'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  }, 25_000);
  if (!res.ok) {
    throw new Error(await parseProxyErrorCode(res, 'unavailable'));
  }
  let data: { dataUrl?: unknown };
  try {
    data = (await res.json()) as { dataUrl?: unknown };
  } catch {
    throw new Error('invalid_response');
  }
  if (typeof data?.dataUrl !== 'string' || !data.dataUrl.startsWith('data:image/')) {
    throw new Error('invalid_response');
  }
  return data.dataUrl;
}

export async function webDownloadPluginFile(
  pluginId: string,
  url: string,
  headers?: Record<string, string>,
): Promise<Uint8Array> {
  const record = await getStoredPluginRecord(pluginId);
  if (!record) throw new Error('plugin_not_found');
  if (record.enabled === false) throw new Error('plugin_disabled');
  if (!record.manifest.capabilities.includes('book-download') || !isSafePublicHttpsUrl(url)) {
    throw new Error('domain_not_allowed');
  }
  const authHeaders = isPluginHttpsUrlAllowed(url, record.manifest.domains)
    ? await buildAuthorizedHeaders(pluginId, url, headers)
    : (headers ? { ...headers } : {});
  const res = await fetchWithTimeout(pluginApiPath('download'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, headers: authHeaders }),
  }, 130_000);
  if (!res.ok) {
    throw new Error(await parseProxyErrorCode(res, 'unavailable'));
  }
  return new Uint8Array(await res.arrayBuffer());
}
