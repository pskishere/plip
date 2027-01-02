import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { writeFile } from '@tauri-apps/plugin-fs';
import { isTauriApp } from './tauriBridge';
import {
  webClearPluginAuthCookies,
  webClearPluginFormCredentials,
  webCommitStagedPlugin,
  webDiscardStagedPlugin,
  webDownloadPluginFile,
  webFetchDevWorkspaceRegistry,
  webFetchPluginAsset,
  webFetchPluginRegistry,
  webHasPluginAuthCookies,
  webListInstalledPlugins,
  webListPluginSettingSecretKeys,
  webLoadPluginFormCredentials,
  webPluginHttpFetch,
  webPluginStorageGet,
  webPluginStorageRemove,
  webPluginStorageSet,
  webReadPluginEntry,
  webRemovePluginSettingSecret,
  webSavePluginCredentials,
  webSavePluginFormCredentials,
  webSetPluginEnabled,
  webSetPluginSettingSecret,
  webStageDevWorkspacePackage,
  webStagePluginArchive,
  webStagePluginUrl,
  webUninstallPlugin,
} from './webPluginHost';
import {
  DEFAULT_PLUGIN_MARKETPLACE_SOURCES,
  normalizePublicHttpsUrl,
  parsePluginRegistryIndex,
  pruneLegacyGithubOfficialPluginSource,
  type PluginRegistryIndex,
  type SavedPluginSource,
} from '../../core/plugins/pluginRegistry';
import { PluginRuntimeManager } from '../../core/plugins/pluginRuntime';
import {
  extractDiagnosticHost,
  PluginDiagnosticsStore,
} from '../../core/plugins/pluginDiagnostics';
import { createPluginSandbox } from '../../core/plugins/sandboxRunner';
import type {
  HostHttpRequest,
  HostHttpResponse,
  HostRpcClient,
  PluginSettingField,
  PluginSettingValues,
  SourcePluginManifest,
} from '../../core/plugins/sourceProtocol';

export interface InstalledPluginInfo {
  manifest: SourcePluginManifest;
  enabled?: boolean;
  iconDataUrl?: string;
  hasRollback?: boolean;
  archiveSha256?: string;
  needsTrustMigration?: boolean;
}

export interface PluginDownloadProgress {
  downloadId: string;
  pluginId: string;
  downloadedBytes: number;
  totalBytes?: number;
  percent?: number;
}

export interface PluginStagedDownload {
  downloadId: string;
  path: string;
  sizeBytes: number;
  contentType?: string;
}

export interface PluginSignatureSpec {
  algorithm: 'ed25519';
  keyId: string;
  value: string;
  publicKey?: string;
}

export interface PluginSignatureVerification {
  status: 'verified-official' | 'verified-publisher' | 'unverified';
  keyId?: string;
  publisher?: string;
}

export interface StagedPluginPreview {
  stageId: string;
  manifest: SourcePluginManifest;
  sha256: string;
  sizeBytes: number;
  iconDataUrl?: string;
  signatureVerification: PluginSignatureVerification;
}

export function listInstalledPlugins(): Promise<InstalledPluginInfo[]> {
  if (!isTauriApp()) return webListInstalledPlugins();
  return invoke<InstalledPluginInfo[]>('plugin_list');
}

export function setPluginEnabled(pluginId: string, enabled: boolean): Promise<boolean> {
  if (!isTauriApp()) return webSetPluginEnabled(pluginId, enabled);
  return invoke<boolean>('plugin_set_enabled', { pluginId, enabled });
}

export function stagePluginArchive(
  bytes: Uint8Array,
  expectedSha256?: string,
  signature?: PluginSignatureSpec,
): Promise<StagedPluginPreview> {
  if (!isTauriApp()) return webStagePluginArchive(bytes, expectedSha256, signature);
  return invoke<StagedPluginPreview>('plugin_stage_zip', {
    bytes: Array.from(bytes),
    ...(expectedSha256?.trim() ? { expectedSha256: expectedSha256.trim() } : {}),
    ...(signature ? { signature } : {}),
  });
}

export function stagePluginUrl(
  url: string,
  expectedSha256?: string,
  signature?: PluginSignatureSpec,
): Promise<StagedPluginPreview> {
  if (!isTauriApp()) return webStagePluginUrl(url, expectedSha256, signature);
  return invoke<StagedPluginPreview>('plugin_stage_url', {
    url: url.trim(),
    ...(expectedSha256?.trim() ? { expectedSha256: expectedSha256.trim() } : {}),
    ...(signature ? { signature } : {}),
  });
}

export function commitStagedPlugin(stageId: string): Promise<SourcePluginManifest> {
  if (!isTauriApp()) return webCommitStagedPlugin(stageId);
  return invoke<SourcePluginManifest>('plugin_commit_staged', { stageId });
}

export function discardStagedPlugin(stageId: string): Promise<void> {
  if (!isTauriApp()) return webDiscardStagedPlugin(stageId);
  return invoke('plugin_discard_staged', { stageId });
}

export function hasPluginRollback(pluginId: string): Promise<boolean> {
  if (!isTauriApp()) return Promise.resolve(false);
  return invoke<boolean>('plugin_has_rollback', { pluginId });
}

export function rollbackPlugin(pluginId: string): Promise<SourcePluginManifest> {
  if (!isTauriApp()) return Promise.reject(new Error('no_rollback_available'));
  return invoke<SourcePluginManifest>('plugin_rollback', { pluginId });
}

const PLUGIN_SOURCES_STORAGE_KEY = 'plip.plugin.sources.v1';
const PLUGIN_SOURCES_PRUNED_GITHUB_OFFICIAL_KEY = 'plip.plugin.sources.pruned-gh-official.v1';
export const DEV_WORKSPACE_SOURCE_URL = 'dev://workspace/packages/plugins';

function markLegacyGithubOfficialSourcePruned(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PLUGIN_SOURCES_PRUNED_GITHUB_OFFICIAL_KEY, '1');
  } catch {
    // Ignore storage quota errors in restricted webviews.
  }
}

function createDefaultSources(): SavedPluginSource[] {
  const now = Date.now();
  return DEFAULT_PLUGIN_MARKETPLACE_SOURCES.map((source, index) => ({
    url: source.url,
    ...(source.name ? { name: source.name } : {}),
    addedAt: now + index,
  }));
}

export function loadSavedPluginSources(): SavedPluginSource[] {
  if (typeof window === 'undefined') return createDefaultSources();
  try {
    const raw = window.localStorage.getItem(PLUGIN_SOURCES_STORAGE_KEY);
    if (raw === null) {
      markLegacyGithubOfficialSourcePruned();
      return createDefaultSources();
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      markLegacyGithubOfficialSourcePruned();
      return createDefaultSources();
    }
    const seen = new Set<string>();
    const valid: SavedPluginSource[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const url = normalizePublicHttpsUrl((item as { url?: unknown }).url as string);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const name = typeof (item as { name?: unknown }).name === 'string'
        ? (item as { name: string }).name.trim() || undefined
        : undefined;
      const addedAt = typeof (item as { addedAt?: unknown }).addedAt === 'number'
        ? (item as { addedAt: number }).addedAt
        : Date.now();
      valid.push({ url, ...(name ? { name } : {}), addedAt });
    }
    if (window.localStorage.getItem(PLUGIN_SOURCES_PRUNED_GITHUB_OFFICIAL_KEY) !== '1') {
      const migrated = pruneLegacyGithubOfficialPluginSource(valid);
      if (migrated.changed) {
        saveSavedPluginSources(migrated.sources);
      }
      markLegacyGithubOfficialSourcePruned();
      return migrated.sources;
    }
    return valid;
  } catch {
    return createDefaultSources();
  }
}

export function resetDefaultPluginSources(): SavedPluginSource[] {
  const defaults = createDefaultSources();
  saveSavedPluginSources(defaults);
  markLegacyGithubOfficialSourcePruned();
  return defaults;
}

export function saveSavedPluginSources(sources: SavedPluginSource[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PLUGIN_SOURCES_STORAGE_KEY, JSON.stringify(sources));
  } catch {
    // Ignore storage quota errors in restricted webviews.
  }
}

export async function fetchDevWorkspaceRegistry(): Promise<PluginRegistryIndex | null> {
  if (!import.meta.env.DEV) return null;
  if (!isTauriApp()) return webFetchDevWorkspaceRegistry();
  try {
    const rawText = await invoke<string | null>('plugin_read_dev_registry');
    if (!rawText) return null;
    const parsed = parsePluginRegistryIndex(JSON.parse(rawText));
    return parsed.ok ? parsed.index : null;
  } catch {
    return null;
  }
}

export function stageDevWorkspacePackage(
  fileName: string,
  expectedSha256?: string,
  signature?: PluginSignatureSpec,
): Promise<StagedPluginPreview> {
  if (!isTauriApp()) return webStageDevWorkspacePackage(fileName, expectedSha256, signature);
  return invoke<StagedPluginPreview>('plugin_stage_dev_package', {
    fileName,
    ...(expectedSha256?.trim() ? { expectedSha256: expectedSha256.trim() } : {}),
    ...(signature ? { signature } : {}),
  });
}

const REGISTRY_CACHE_TTL_MS = 3 * 60 * 1000;
const registryCache = new Map<string, { index: PluginRegistryIndex; fetchedAt: number }>();
const registryInFlight = new Map<string, Promise<PluginRegistryIndex>>();

/** Return a cached plugin registry index if available (even if stale, for instant UI paint). */
export function getCachedPluginRegistry(url: string): PluginRegistryIndex | undefined {
  const normalized = normalizePublicHttpsUrl(url);
  if (!normalized) return undefined;
  return registryCache.get(normalized)?.index;
}

export async function fetchPluginRegistry(
  url: string,
  options?: { force?: boolean },
): Promise<PluginRegistryIndex> {
  const normalized = normalizePublicHttpsUrl(url);
  if (!normalized) throw new Error('invalid_url');

  const force = Boolean(options?.force);
  if (!force) {
    const cached = registryCache.get(normalized);
    if (cached && Date.now() - cached.fetchedAt < REGISTRY_CACHE_TTL_MS) {
      return cached.index;
    }
    const existing = registryInFlight.get(normalized);
    if (existing) return existing;
  }

  const request = (async () => {
    if (!isTauriApp()) {
      const index = await webFetchPluginRegistry(normalized);
      registryCache.set(normalized, { index, fetchedAt: Date.now() });
      return index;
    }
    const rawText = await invoke<string>('plugin_fetch_registry', { url: normalized });
    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new Error('invalid_registry_json');
    }
    const parsed = parsePluginRegistryIndex(json);
    if (!parsed.ok) throw new Error(parsed.error);
    registryCache.set(normalized, { index: parsed.index, fetchedAt: Date.now() });
    return parsed.index;
  })();

  if (!force) {
    registryInFlight.set(normalized, request);
  }
  try {
    return await request;
  } finally {
    if (registryInFlight.get(normalized) === request) {
      registryInFlight.delete(normalized);
    }
  }
}

export function clearPluginSession(pluginId: string): Promise<void> {
  if (!isTauriApp()) return webPluginStorageRemove(pluginId, '__session');
  return invoke('plugin_storage_remove', { pluginId, key: '__session' });
}

const PLUGIN_SETTINGS_KV_KEY = '__settings';

function coerceSettingValue(
  field: PluginSettingField,
  raw: unknown,
): string | number | boolean | undefined {
  if (field.type === 'secret' || raw === undefined || raw === null) return undefined;
  if (field.type === 'boolean') return typeof raw === 'boolean' ? raw : undefined;
  if (field.type === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
    if (field.min !== undefined && raw < field.min) return field.min;
    if (field.max !== undefined && raw > field.max) return field.max;
    return raw;
  }
  if (field.type === 'select') {
    if (typeof raw !== 'string') return undefined;
    return field.options?.some((opt) => opt.value === raw) ? raw : undefined;
  }
  return typeof raw === 'string' ? raw : undefined;
}

/** Read non-secret declarative settings for an installed plugin, applying manifest defaults. */
export async function loadPluginSettings(
  pluginId: string,
  schema: ReadonlyArray<PluginSettingField> = [],
): Promise<PluginSettingValues> {
  const out: PluginSettingValues = {};
  for (const field of schema) {
    if (field.type !== 'secret' && field.default !== undefined) {
      out[field.key] = field.default;
    }
  }
  const raw = (isTauriApp()
    ? await invoke<string | null>('plugin_storage_get', {
        pluginId,
        key: PLUGIN_SETTINGS_KV_KEY,
      }).catch(() => null)
    : await webPluginStorageGet(pluginId, PLUGIN_SETTINGS_KV_KEY).catch(() => null));
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    const map = parsed as Record<string, unknown>;
    if (schema.length === 0) {
      for (const [k, v] of Object.entries(map)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          out[k] = v;
        }
      }
      return out;
    }
    for (const field of schema) {
      const val = coerceSettingValue(field, map[field.key]);
      if (val !== undefined) out[field.key] = val;
    }
  } catch {
    // Ignore corrupted settings JSON and keep defaults.
  }
  return out;
}

/** Persist non-secret declarative settings for an installed plugin into its isolated KV store. */
export async function savePluginSettings(
  pluginId: string,
  values: PluginSettingValues,
  schema: ReadonlyArray<PluginSettingField>,
): Promise<void> {
  const sanitized: PluginSettingValues = {};
  for (const field of schema) {
    if (field.type === 'secret') continue;
    const val = coerceSettingValue(field, values[field.key]);
    if (val !== undefined) sanitized[field.key] = val;
  }
  if (!isTauriApp()) {
    await webPluginStorageSet(pluginId, PLUGIN_SETTINGS_KV_KEY, JSON.stringify(sanitized));
    return;
  }
  await invoke('plugin_storage_set', {
    pluginId,
    key: PLUGIN_SETTINGS_KV_KEY,
    value: JSON.stringify(sanitized),
  });
}

/** List which `type: "secret"` setting keys currently hold encrypted values (never returns plaintext). */
export function listPluginSettingSecretKeys(pluginId: string): Promise<string[]> {
  if (!isTauriApp()) return webListPluginSettingSecretKeys(pluginId);
  return invoke<string[]>('plugin_settings_secret_keys', { pluginId });
}

export function setPluginSettingSecret(
  pluginId: string,
  key: string,
  value: string,
): Promise<void> {
  if (!isTauriApp()) return webSetPluginSettingSecret(pluginId, key, value);
  return invoke('plugin_settings_set_secret', { pluginId, key, value });
}

export function removePluginSettingSecret(
  pluginId: string,
  key: string,
): Promise<void> {
  if (!isTauriApp()) return webRemovePluginSettingSecret(pluginId, key);
  return invoke('plugin_settings_remove_secret', { pluginId, key });
}

export function uninstallPlugin(
  pluginId: string,
  options?: { clearAuth?: boolean },
): Promise<void> {
  if (!isTauriApp()) return webUninstallPlugin(pluginId, options);
  return invoke('plugin_uninstall', {
    pluginId,
    clearAuth: Boolean(options?.clearAuth),
  });
}

export function readPluginEntry(pluginId: string): Promise<string> {
  if (!isTauriApp()) return webReadPluginEntry(pluginId);
  return invoke<string>('plugin_read_entry', { pluginId });
}

export function hasPluginAuthCookies(pluginId: string): Promise<boolean> {
  if (!isTauriApp()) return webHasPluginAuthCookies(pluginId);
  return invoke<boolean>('plugin_auth_has_cookies', { pluginId });
}

export function clearPluginAuthCookies(pluginId: string): Promise<void> {
  if (!isTauriApp()) return webClearPluginAuthCookies(pluginId);
  return invoke('plugin_auth_clear_cookies', { pluginId });
}

export function savePluginFormCredentials(
  pluginId: string,
  fields: Record<string, string>,
): Promise<void> {
  if (!isTauriApp()) return webSavePluginFormCredentials(pluginId, fields);
  return invoke('plugin_auth_save_form_credentials', { pluginId, fields });
}

export function loadPluginFormCredentials(
  pluginId: string,
): Promise<Record<string, string> | null> {
  if (!isTauriApp()) return webLoadPluginFormCredentials(pluginId);
  return invoke<Record<string, string> | null>('plugin_auth_load_form_credentials', { pluginId });
}

export function clearPluginFormCredentials(pluginId: string): Promise<void> {
  if (!isTauriApp()) return webClearPluginFormCredentials(pluginId);
  return invoke('plugin_auth_clear_form_credentials', { pluginId });
}

export function openPluginWebviewLogin(pluginId: string): Promise<boolean> {
  if (!isTauriApp()) return Promise.reject(new Error('webview_login_desktop_only'));
  return invoke<boolean>('plugin_auth_open_webview_login', { pluginId });
}

/** Open the plugin's declared login page in the system browser (desktop only). */
export function openPluginExternalLogin(pluginId: string): Promise<void> {
  if (!isTauriApp()) return Promise.reject(new Error('webview_login_desktop_only'));
  return invoke<void>('plugin_auth_open_external_login', { pluginId });
}

export function importPluginBrowserCookies(
  pluginId: string,
  browser?: string,
): Promise<string> {
  if (!isTauriApp()) return Promise.reject(new Error('browser_cookie_import_desktop_only'));
  return invoke<string>('plugin_auth_import_browser_cookies', {
    pluginId,
    ...(browser ? { browser } : {}),
  });
}

export function openMacosPrivacySettings(): Promise<void> {
  if (!isTauriApp()) return Promise.resolve();
  return invoke<void>('open_macos_privacy_settings');
}

export function fetchPluginAsset(pluginId: string, url: string): Promise<string> {
  if (!isTauriApp()) return webFetchPluginAsset(pluginId, url);
  return invoke<string>('plugin_fetch_asset', { pluginId, url });
}

export async function downloadPluginFile(
  pluginId: string,
  url: string,
  headers?: Record<string, string>,
): Promise<Uint8Array> {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const host = extractDiagnosticHost(url);
  try {
    if (!isTauriApp()) return await webDownloadPluginFile(pluginId, url, headers);
    const buffer = await invoke<ArrayBuffer>('plugin_download_file', {
      pluginId,
      url,
      ...(headers ? { headers } : {}),
    });
    return new Uint8Array(buffer);
  } catch (error) {
    const durationMs = Math.round(
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt,
    );
    const code = typeof error === 'string' ? error : error instanceof Error ? error.message : 'network';
    getPluginDiagnosticsStore().record({
      pluginId,
      category: 'http',
      level: 'error',
      message: `DOWNLOAD ${host ?? '(invalid-url)'} failed`,
      meta: { httpMethod: 'GET', ...(host ? { host } : {}), durationMs, errorCode: code },
    });
    throw error;
  }
}

export function createPluginDownloadId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `dl_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `dl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Stream a plugin file directly to a host temp file, emitting progress updates and
 * supporting cancellation via `cancelPluginDownload(downloadId)`.
 */
export async function downloadPluginFileToTemp(
  pluginId: string,
  url: string,
  fileName: string,
  options?: {
    headers?: Record<string, string>;
    downloadId?: string;
    onProgress?: (progress: PluginDownloadProgress) => void;
  },
): Promise<PluginStagedDownload> {
  const downloadId = options?.downloadId ?? createPluginDownloadId();
  let unlisten: UnlistenFn | null = null;
  if (options?.onProgress) {
    const onProgress = options.onProgress;
    unlisten = await listen<PluginDownloadProgress>('plugin-download-progress', (event) => {
      if (event.payload?.downloadId === downloadId) {
        onProgress(event.payload);
      }
    }).catch(() => null);
  }
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const host = extractDiagnosticHost(url);
  try {
    return await invoke<PluginStagedDownload>('plugin_download_to_temp', {
      pluginId,
      url,
      fileName,
      downloadId,
      ...(options?.headers ? { headers: options.headers } : {}),
    });
  } catch (error) {
    const durationMs = Math.round(
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt,
    );
    const code = typeof error === 'string' ? error : error instanceof Error ? error.message : 'network';
    if (code !== 'cancelled') {
      getPluginDiagnosticsStore().record({
        pluginId,
        category: 'http',
        level: 'error',
        message: `DOWNLOAD ${host ?? '(invalid-url)'} failed`,
        meta: { httpMethod: 'GET', ...(host ? { host } : {}), durationMs, errorCode: code },
      });
    }
    throw error;
  } finally {
    unlisten?.();
  }
}

export function cancelPluginDownload(downloadId: string): Promise<void> {
  if (!isTauriApp()) return Promise.resolve();
  return invoke<void>('plugin_cancel_download', { downloadId }).catch(() => {});
}

export async function readPluginDownloadedFile(downloadId: string): Promise<Uint8Array> {
  const buffer = await invoke<ArrayBuffer>('plugin_read_downloaded_file', { downloadId });
  return new Uint8Array(buffer);
}

export async function savePluginDownloadedFile(
  downloadId: string,
  targetPath: string,
): Promise<void> {
  if (targetPath.startsWith('content://')) {
    const bytes = await readPluginDownloadedFile(downloadId);
    await writeFile(targetPath, bytes);
    return;
  }
  await invoke<void>('plugin_save_downloaded_file', { downloadId, targetPath });
}

export function cleanupPluginDownload(downloadId: string): Promise<void> {
  if (!isTauriApp()) return Promise.resolve();
  return invoke<void>('plugin_cleanup_download', { downloadId }).catch(() => {});
}

let diagnosticsInstance: PluginDiagnosticsStore | null = null;

/** Shared in-memory diagnostics ring buffer for installed native plugins. */
export function getPluginDiagnosticsStore(): PluginDiagnosticsStore {
  if (!diagnosticsInstance) {
    diagnosticsInstance = new PluginDiagnosticsStore();
  }
  return diagnosticsInstance;
}

/**
 * Create a Tauri-backed HostRpcClient strictly scoped to one installed plugin id.
 * Requests, storage keys, and logs are isolated per plugin on the Rust host side.
 */
function createNativePluginRpc(pluginId: string): HostRpcClient {
  const diagnostics = getPluginDiagnosticsStore();
  return {
    http: {
      fetch: async (request: HostHttpRequest) => {
        const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const httpMethod = (request.method ?? 'GET').toUpperCase();
        const host = extractDiagnosticHost(request.url);
        try {
          const response = isTauriApp()
            ? await invoke<HostHttpResponse>('plugin_http_fetch', { pluginId, request })
            : await webPluginHttpFetch(pluginId, request);
          const durationMs = Math.round(
            (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt,
          );
          diagnostics.record({
            pluginId,
            category: 'http',
            level: response.status >= 400 ? 'warn' : 'info',
            message: `${httpMethod} ${host ?? '(invalid-url)'} → ${response.status}`,
            meta: {
              httpMethod,
              ...(host ? { host } : {}),
              status: response.status,
              durationMs,
            },
          });
          return response;
        } catch (error) {
          const durationMs = Math.round(
            (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt,
          );
          const code = typeof error === 'string' ? error : error instanceof Error ? error.message : 'network';
          diagnostics.record({
            pluginId,
            category: 'http',
            level: 'error',
            message: `${httpMethod} ${host ?? '(invalid-url)'} failed`,
            meta: {
              httpMethod,
              ...(host ? { host } : {}),
              durationMs,
              errorCode: code,
            },
          });
          throw error;
        }
      },
    },
    auth: {
      getSession: async () => {
        const raw = isTauriApp()
          ? await invoke<string | null>('plugin_storage_get', {
              pluginId,
              key: '__session',
            })
          : await webPluginStorageGet(pluginId, '__session');
        if (!raw) return { signedIn: false };
        try {
          const parsed = JSON.parse(raw) as { signedIn?: boolean; label?: string };
          return {
            signedIn: Boolean(parsed.signedIn),
            ...(parsed.label ? { label: parsed.label } : {}),
          };
        } catch {
          return { signedIn: false };
        }
      },
      saveSession: async (meta) => {
        if (meta.origins?.length && (meta.cookies || meta.headers)) {
          if (isTauriApp()) {
            await invoke('plugin_auth_save_credentials', {
              pluginId,
              origins: meta.origins,
              ...(meta.cookies ? { cookies: meta.cookies } : {}),
              ...(meta.headers ? { headers: meta.headers } : {}),
            });
          } else {
            await webSavePluginCredentials(pluginId, {
              origins: meta.origins,
              ...(meta.cookies ? { cookies: meta.cookies } : {}),
              ...(meta.headers ? { headers: meta.headers } : {}),
            });
          }
        }
        const sessionVal = JSON.stringify({ signedIn: true, ...(meta.label ? { label: meta.label } : {}) });
        if (isTauriApp()) {
          await invoke('plugin_storage_set', {
            pluginId,
            key: '__session',
            value: sessionVal,
          });
        } else {
          await webPluginStorageSet(pluginId, '__session', sessionVal);
        }
      },
      clearSession: async () => {
        await clearPluginSession(pluginId);
      },
      openLogin: () => openPluginWebviewLogin(pluginId),
      hasCookies: () => hasPluginAuthCookies(pluginId),
      clearCookies: () => clearPluginAuthCookies(pluginId),
    },
    storage: {
      get: (key: string) =>
        isTauriApp()
          ? invoke<string | null>('plugin_storage_get', { pluginId, key })
          : webPluginStorageGet(pluginId, key),
      set: (key: string, value: string) =>
        isTauriApp()
          ? invoke('plugin_storage_set', { pluginId, key, value })
          : webPluginStorageSet(pluginId, key, value),
      remove: (key: string) =>
        isTauriApp()
          ? invoke('plugin_storage_remove', { pluginId, key })
          : webPluginStorageRemove(pluginId, key),
    },
    settings: {
      get: async (key: string) => {
        const record = getNativePluginRuntime()
          .getInstalled()
          .find((item) => item.manifest.id === pluginId);
        const schema = record?.manifest.settings ?? [];
        if (schema.some((field) => field.key === key && field.type === 'secret')) {
          return null;
        }
        const all = await loadPluginSettings(pluginId, schema);
        return key in all ? all[key]! : null;
      },
      getAll: async () => {
        const record = getNativePluginRuntime()
          .getInstalled()
          .find((item) => item.manifest.id === pluginId);
        return loadPluginSettings(pluginId, record?.manifest.settings ?? []);
      },
      hasSecret: async (key: string) => {
        const keys = await listPluginSettingSecretKeys(pluginId).catch((): string[] => []);
        return keys.includes(key);
      },
    },
    log: {
      info: (message: string) => {
        console.info(`[plugin:${pluginId}]`, message);
        diagnostics.record({ pluginId, category: 'log', level: 'info', message });
      },
      warn: (message: string) => {
        console.warn(`[plugin:${pluginId}]`, message);
        diagnostics.record({ pluginId, category: 'log', level: 'warn', message });
      },
      error: (message: string) => {
        console.error(`[plugin:${pluginId}]`, message);
        diagnostics.record({ pluginId, category: 'log', level: 'error', message });
      },
    },
  };
}

let runtimeInstance: PluginRuntimeManager | null = null;

/** Lazily instantiate the native runtime so non-plugin builds tree-shake it cleanly. */
export function getNativePluginRuntime(): PluginRuntimeManager {
  if (!runtimeInstance) {
    const runtime = new PluginRuntimeManager({
      listPlugins: listInstalledPlugins,
      readEntry: readPluginEntry,
      createRpc: createNativePluginRpc,
      createSandbox: createPluginSandbox,
      diagnostics: getPluginDiagnosticsStore(),
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('plip:memory-pressure', () => {
        runtime.disposeAll();
      });
    }
    runtimeInstance = runtime;
  }
  return runtimeInstance;
}
