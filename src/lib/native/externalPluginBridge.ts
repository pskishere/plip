import { useEffect, useState } from 'react';
import { isTauriApp } from './tauriBridge';

export interface ExternalPluginSummary {
  readonly id: string;
  readonly name: string;
  readonly locales?: Record<string, Record<string, string>>;
  readonly hasBookSearch: boolean;
  readonly hasMediaSource: boolean;
}

const EMPTY_PLUGINS: ReadonlyArray<ExternalPluginSummary> = Object.freeze([]);
const EXTERNAL_PLUGINS_SUPPORTED = import.meta.env.MODE !== 'app-store';

let cachedPlugins: ReadonlyArray<ExternalPluginSummary> = EMPTY_PLUGINS;
let cachedIds: ReadonlySet<string> | undefined;
let initialized = false;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function summarize(
  records: ReadonlyArray<{
    manifest: {
      id: string;
      name: string;
      capabilities: readonly string[];
      locales?: Record<string, Record<string, string>>;
    };
  }>,
): ReadonlyArray<ExternalPluginSummary> {
  return records.map((record) => ({
    id: record.manifest.id,
    name: record.manifest.name,
    locales: record.manifest.locales,
    hasBookSearch: record.manifest.capabilities.includes('book-search'),
    hasMediaSource:
      record.manifest.capabilities.includes('media-resolve')
      || record.manifest.capabilities.includes('media-collection'),
  }));
}

function ensureStarted() {
  if (!EXTERNAL_PLUGINS_SUPPORTED || !isTauriApp() || initialized) return;
  initialized = true;
  void import('./pluginHost')
    .then(async ({ getNativePluginRuntime }) => {
      const runtime = getNativePluginRuntime();
      const syncFromRuntime = () => {
        const installed = runtime.getInstalled();
        cachedPlugins = summarize(installed);
        cachedIds = new Set(installed.map((item) => item.manifest.id));
        notify();
      };
      runtime.subscribe(syncFromRuntime);
      await runtime.refresh().catch(() => {});
      syncFromRuntime();
    })
    .catch(() => {
      // Host unavailable or stripped build; keep empty.
    });
}

/**
 * Live list of installed `.plipx` external source plugins.
 * In `app-store` or Web builds, compiles to a zero-import constant empty array.
 */
export function useInstalledExternalPlugins(): ReadonlyArray<ExternalPluginSummary> {
  const [plugins, setPlugins] = useState<ReadonlyArray<ExternalPluginSummary>>(() => {
    if (!EXTERNAL_PLUGINS_SUPPORTED || !isTauriApp()) return EMPTY_PLUGINS;
    return cachedPlugins;
  });

  useEffect(() => {
    if (!EXTERNAL_PLUGINS_SUPPORTED || !isTauriApp()) return;
    const onChange = () => setPlugins(cachedPlugins);
    listeners.add(onChange);
    ensureStarted();
    setPlugins(cachedPlugins);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return EXTERNAL_PLUGINS_SUPPORTED ? plugins : EMPTY_PLUGINS;
}

/**
 * Synchronously read the latest installed `.plipx` plugin IDs once hydrated.
 * Returns `undefined` in `app-store`/Web or prior to initial hydration so jobs
 * are never prematurely blocked as `plugin-missing`.
 */
export function getInstalledExternalPluginIdsSync(): ReadonlySet<string> | undefined {
  if (!EXTERNAL_PLUGINS_SUPPORTED || !isTauriApp()) return undefined;
  ensureStarted();
  return cachedIds;
}

export function subscribeInstalledExternalPlugins(listener: () => void): () => void {
  if (!EXTERNAL_PLUGINS_SUPPORTED || !isTauriApp()) return () => {};
  listeners.add(listener);
  ensureStarted();
  return () => {
    listeners.delete(listener);
  };
}

export async function resolveInstalledExternalPluginRecord(pluginId: string) {
  if (!EXTERNAL_PLUGINS_SUPPORTED || !isTauriApp()) return null;
  const { getNativePluginRuntime } = await import('./pluginHost');
  const runtime = getNativePluginRuntime();
  if (runtime.getInstalled().length === 0) {
    await runtime.refresh().catch(() => {});
  }
  return runtime.getInstalled().find((item) => item.manifest.id === pluginId) ?? null;
}
