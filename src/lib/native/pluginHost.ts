import { invoke } from '@tauri-apps/api/core';
import {
  DEFAULT_PLUGIN_MARKETPLACE_SOURCES,
  normalizePublicHttpsUrl,
  parsePluginRegistryIndex,
  type PluginRegistryIndex,
  type SavedPluginSource,
} from '../../core/plugins/pluginRegistry';
import { PluginRuntimeManager } from '../../core/plugins/pluginRuntime';
import { createPluginSandbox } from '../../core/plugins/sandboxRunner';
import type {
  HostHttpRequest,
  HostHttpResponse,
  HostRpcClient,
  SourcePluginManifest,
} from '../../core/plugins/sourceProtocol';

export interface InstalledPluginInfo {
  manifest: SourcePluginManifest;
  hasBackup: boolean;
}

export interface StagedPluginPreview {
  stageId: string;
  manifest: SourcePluginManifest;
  sha256: string;
  sizeBytes: number;
}

export function listInstalledPlugins(): Promise<InstalledPluginInfo[]> {
  return invoke<InstalledPluginInfo[]>('plugin_list');
}

export function stagePluginArchive(
  bytes: Uint8Array,
  expectedSha256?: string,
): Promise<StagedPluginPreview> {
  return invoke<StagedPluginPreview>('plugin_stage_zip', {
    bytes: Array.from(bytes),
    ...(expectedSha256?.trim() ? { expectedSha256: expectedSha256.trim() } : {}),
  });
}

export function stagePluginUrl(
  url: string,
  expectedSha256?: string,
): Promise<StagedPluginPreview> {
  return invoke<StagedPluginPreview>('plugin_stage_url', {
    url: url.trim(),
    ...(expectedSha256?.trim() ? { expectedSha256: expectedSha256.trim() } : {}),
  });
}

export function commitStagedPlugin(stageId: string): Promise<SourcePluginManifest> {
  return invoke<SourcePluginManifest>('plugin_commit_staged', { stageId });
}

export function discardStagedPlugin(stageId: string): Promise<void> {
  return invoke('plugin_discard_staged', { stageId });
}

const PLUGIN_SOURCES_STORAGE_KEY = 'plip.plugin.sources.v1';
export const DEV_WORKSPACE_SOURCE_URL = 'dev://workspace/packages/plugins';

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
    if (raw === null) return createDefaultSources();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return createDefaultSources();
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
    return valid;
  } catch {
    return createDefaultSources();
  }
}

export function resetDefaultPluginSources(): SavedPluginSource[] {
  const defaults = createDefaultSources();
  saveSavedPluginSources(defaults);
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
): Promise<StagedPluginPreview> {
  return invoke<StagedPluginPreview>('plugin_stage_dev_package', {
    fileName,
    ...(expectedSha256?.trim() ? { expectedSha256: expectedSha256.trim() } : {}),
  });
}

export async function fetchPluginRegistry(url: string): Promise<PluginRegistryIndex> {
  const normalized = normalizePublicHttpsUrl(url);
  if (!normalized) throw new Error('invalid_url');
  const rawText = await invoke<string>('plugin_fetch_registry', { url: normalized });
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch {
    throw new Error('invalid_registry_json');
  }
  const parsed = parsePluginRegistryIndex(json);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.index;
}

export function clearPluginSession(pluginId: string): Promise<void> {
  return invoke('plugin_storage_remove', { pluginId, key: '__session' });
}

export function rollbackPlugin(pluginId: string): Promise<SourcePluginManifest> {
  return invoke<SourcePluginManifest>('plugin_rollback', { pluginId });
}

export function uninstallPlugin(
  pluginId: string,
  options?: { clearAuth?: boolean },
): Promise<void> {
  return invoke('plugin_uninstall', {
    pluginId,
    clearAuth: Boolean(options?.clearAuth),
  });
}

function readPluginEntry(pluginId: string): Promise<string> {
  return invoke<string>('plugin_read_entry', { pluginId });
}

export function hasPluginAuthCookies(pluginId: string): Promise<boolean> {
  return invoke<boolean>('plugin_auth_has_cookies', { pluginId });
}

export function clearPluginAuthCookies(pluginId: string): Promise<void> {
  return invoke('plugin_auth_clear_cookies', { pluginId });
}

export function openPluginWebviewLogin(pluginId: string): Promise<boolean> {
  return invoke<boolean>('plugin_auth_open_webview_login', { pluginId });
}

/** Open the plugin's declared login page in the system browser (desktop only). */
export function openPluginExternalLogin(pluginId: string): Promise<void> {
  return invoke<void>('plugin_auth_open_external_login', { pluginId });
}

export function importPluginCookiesText(pluginId: string, contents: string): Promise<boolean> {
  return invoke<boolean>('plugin_auth_import_cookies_txt', { pluginId, contents });
}

export function importPluginBrowserCookies(
  pluginId: string,
  browser?: string,
): Promise<string> {
  return invoke<string>('plugin_auth_import_browser_cookies', {
    pluginId,
    ...(browser ? { browser } : {}),
  });
}

export function fetchPluginAsset(pluginId: string, url: string): Promise<string> {
  return invoke<string>('plugin_fetch_asset', { pluginId, url });
}

export async function downloadPluginFile(
  pluginId: string,
  url: string,
  headers?: Record<string, string>,
): Promise<Uint8Array> {
  const buffer = await invoke<ArrayBuffer>('plugin_download_file', {
    pluginId,
    url,
    ...(headers ? { headers } : {}),
  });
  return new Uint8Array(buffer);
}

/**
 * Create a Tauri-backed HostRpcClient strictly scoped to one installed plugin id.
 * Requests, storage keys, and logs are isolated per plugin on the Rust host side.
 */
function createNativePluginRpc(pluginId: string): HostRpcClient {
  return {
    http: {
      fetch: (request: HostHttpRequest) =>
        invoke<HostHttpResponse>('plugin_http_fetch', { pluginId, request }),
    },
    auth: {
      getSession: async () => {
        const raw = await invoke<string | null>('plugin_storage_get', {
          pluginId,
          key: '__session',
        });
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
          await invoke('plugin_auth_save_credentials', {
            pluginId,
            origins: meta.origins,
            ...(meta.cookies ? { cookies: meta.cookies } : {}),
            ...(meta.headers ? { headers: meta.headers } : {}),
          });
        }
        await invoke('plugin_storage_set', {
          pluginId,
          key: '__session',
          value: JSON.stringify({ signedIn: true, ...(meta.label ? { label: meta.label } : {}) }),
        });
      },
      clearSession: async () => {
        await clearPluginSession(pluginId);
      },
      openLogin: () => invoke<boolean>('plugin_auth_open_webview_login', { pluginId }),
      hasCookies: () => invoke<boolean>('plugin_auth_has_cookies', { pluginId }),
      clearCookies: () => invoke('plugin_auth_clear_cookies', { pluginId }),
    },
    storage: {
      get: (key: string) => invoke<string | null>('plugin_storage_get', { pluginId, key }),
      set: (key: string, value: string) =>
        invoke('plugin_storage_set', { pluginId, key, value }),
      remove: (key: string) => invoke('plugin_storage_remove', { pluginId, key }),
    },
    log: {
      info: (message: string) => console.info(`[plugin:${pluginId}]`, message),
      warn: (message: string) => console.warn(`[plugin:${pluginId}]`, message),
      error: (message: string) => console.error(`[plugin:${pluginId}]`, message),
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
