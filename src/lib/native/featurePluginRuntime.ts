import { useEffect, useState, type ComponentType } from 'react';
import {
  createPluginContext,
  type PlipPluginContext,
} from '../../core/plugins/pluginContext';
import {
  isFeaturePluginManifest,
  type SourcePluginManifest,
} from '../../core/plugins/sourceProtocol';
import { isTauriApp } from './tauriBridge';

export const NOTES_FEATURE_PLUGIN_ID = 'plip.notes';
export const AI_FEATURE_PLUGIN_ID = 'plip.ai';

export interface NotesFeatureExports {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  NotesCenterView?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ThoughtDrawer?: ComponentType<any>;
  activate?: (ctx: PlipPluginContext) => void | (() => void);
}

export interface AiFeatureExports {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  PlipAgentDrawer?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  AiCompanionDrawer?: ComponentType<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  KnowledgeBaseSettings?: ComponentType<any>;
  activate?: (ctx: PlipPluginContext) => void | (() => void);
}

export interface ActiveFeaturePluginInfo {
  readonly id: string;
  readonly version: string;
  readonly manifest: SourcePluginManifest;
  readonly exports: Readonly<Record<string, unknown>>;
}

interface ActiveFeaturePluginEntry extends ActiveFeaturePluginInfo {
  readonly context: PlipPluginContext;
}

export interface ActiveFeaturePluginsSnapshot {
  readonly hydrated: boolean;
  /** Generic map of every active external feature `.plipx` plugin keyed by `manifest.id`. */
  readonly plugins: Readonly<Record<string, ActiveFeaturePluginInfo>>;
  readonly isInstalled: (pluginId: string) => boolean;
  readonly getExports: <T = Record<string, unknown>>(pluginId: string) => T | null;
  readonly notesInstalled: boolean;
  readonly aiInstalled: boolean;
  readonly notesExports: NotesFeatureExports | null;
  readonly aiExports: AiFeatureExports | null;
  readonly errors: Readonly<Record<string, string>>;
}

const EXTERNAL_FEATURE_PLUGINS_SUPPORTED = import.meta.env.MODE !== 'app-store';

/** True when the app runs in native non-App-Store mode where Notes/AI ship as `.plipx` packages. */
export function isExternalFeaturePluginsMode(): boolean {
  return EXTERNAL_FEATURE_PLUGINS_SUPPORTED && isTauriApp();
}

const EMPTY_PLUGINS: Readonly<Record<string, ActiveFeaturePluginInfo>> = Object.freeze({});

const EMPTY_SNAPSHOT: ActiveFeaturePluginsSnapshot = Object.freeze({
  hydrated: true,
  plugins: EMPTY_PLUGINS,
  isInstalled: () => false,
  getExports: () => null,
  notesInstalled: false,
  aiInstalled: false,
  notesExports: null,
  aiExports: null,
  errors: Object.freeze({}),
});

let started = false;
let hydrated = false;
let syncQueue: Promise<void> = Promise.resolve();
const activePlugins = new Map<string, ActiveFeaturePluginEntry>();
const loadErrors = new Map<string, string>();
const listeners = new Set<() => void>();

function buildSnapshot(): ActiveFeaturePluginsSnapshot {
  const pluginsObj: Record<string, ActiveFeaturePluginInfo> = {};
  for (const [id, entry] of activePlugins.entries()) {
    pluginsObj[id] = {
      id: entry.id,
      version: entry.version,
      manifest: entry.manifest,
      exports: entry.exports,
    };
  }
  const plugins = Object.freeze(pluginsObj);
  const notes = plugins[NOTES_FEATURE_PLUGIN_ID];
  const ai = plugins[AI_FEATURE_PLUGIN_ID];
  return {
    hydrated,
    plugins,
    isInstalled: (pluginId: string) => Boolean(plugins[pluginId]),
    getExports: <T = Record<string, unknown>>(pluginId: string) =>
      ((plugins[pluginId]?.exports as T | undefined) ?? null),
    notesInstalled: Boolean(notes),
    aiInstalled: Boolean(ai),
    notesExports: (notes?.exports as NotesFeatureExports | undefined) ?? null,
    aiExports: (ai?.exports as AiFeatureExports | undefined) ?? null,
    errors: Object.fromEntries(loadErrors),
  };
}

let cachedSnapshot: ActiveFeaturePluginsSnapshot = {
  hydrated: false,
  plugins: EMPTY_PLUGINS,
  isInstalled: () => false,
  getExports: () => null,
  notesInstalled: false,
  aiInstalled: false,
  notesExports: null,
  aiExports: null,
  errors: {},
};

function emit() {
  cachedSnapshot = buildSnapshot();
  for (const listener of listeners) listener();
}

function disposePlugin(id: string) {
  const existing = activePlugins.get(id);
  if (!existing) return;
  activePlugins.delete(id);
  try {
    existing.context.dispose();
  } catch (err) {
    console.error(`Error disposing feature plugin ${id}`, err);
  }
}

async function reconcileInstalledFeaturePlugins(): Promise<void> {
  if (import.meta.env.MODE === 'app-store' || !isTauriApp()) return;
  const { getNativePluginRuntime, getPluginDiagnosticsStore, readPluginEntry } = await import('./pluginHost');
  const runtime = getNativePluginRuntime();
  const diagnostics = getPluginDiagnosticsStore();
  const installed = runtime
    .getInstalled()
    .filter((record) => record.enabled !== false && isFeaturePluginManifest(record.manifest));

  const nextById = new Map(installed.map((record) => [record.manifest.id, record]));
  let changed = false;

  // Unload removed or updated feature plugins first.
  for (const [id, active] of [...activePlugins.entries()]) {
    const incoming = nextById.get(id);
    if (!incoming || incoming.manifest.version !== active.version) {
      disposePlugin(id);
      loadErrors.delete(id);
      changed = true;
    }
  }
  for (const id of [...loadErrors.keys()]) {
    if (!nextById.has(id)) {
      loadErrors.delete(id);
      changed = true;
    }
  }

  // Load and activate newly installed or updated feature plugins.
  const toLoad = installed.filter((record) => !activePlugins.has(record.manifest.id));
  if (import.meta.env.MODE !== 'app-store' && toLoad.length > 0) {
    const { createFeatureHostResolver } = await import('./featureHostBridge');
    for (const record of toLoad) {
      const { id, version, capabilities } = record.manifest;
      const ctx = createPluginContext(id);
      try {
        const [source, requireHost] = await Promise.all([
          readPluginEntry(id),
          createFeatureHostResolver(capabilities),
        ]);
        const mod: { exports: Record<string, unknown> } = { exports: {} };
        const factory = new Function('require', 'module', 'exports', source);
        factory(requireHost, mod, mod.exports);
        const activateFn =
          typeof mod.exports.activate === 'function'
            ? (mod.exports.activate as (pluginCtx: PlipPluginContext) => void | (() => void))
            : undefined;
        const maybeDispose = activateFn ? activateFn(ctx) : undefined;
        if (typeof maybeDispose === 'function') {
          ctx.onDispose(maybeDispose);
        }
        activePlugins.set(id, {
          id,
          version,
          manifest: record.manifest,
          exports: mod.exports,
          context: ctx,
        });
        loadErrors.delete(id);
        diagnostics.record({
          pluginId: id,
          category: 'lifecycle',
          level: 'info',
          message: `Feature plugin activated (v${version})`,
        });
        changed = true;
      } catch (err) {
        ctx.dispose();
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Failed to activate feature plugin ${id}@${version}:`, err);
        loadErrors.set(id, message);
        diagnostics.record({
          pluginId: id,
          category: 'lifecycle',
          level: 'error',
          message: `Feature plugin activation failed: ${message}`,
          meta: { errorCode: 'feature_load_failed' },
        });
        changed = true;
      }
    }
  }

  if (!hydrated) {
    hydrated = true;
    changed = true;
  }
  if (changed) emit();
}

function scheduleReconcile() {
  syncQueue = syncQueue
    .then(() => reconcileInstalledFeaturePlugins())
    .catch((err) => {
      console.error('Feature plugin reconciliation failed:', err);
    });
}

function ensureStarted() {
  if (import.meta.env.MODE === 'app-store' || !isTauriApp() || started) return;
  started = true;
  void import('./pluginHost')
    .then(async ({ getNativePluginRuntime }) => {
      const runtime = getNativePluginRuntime();
      runtime.subscribe(() => {
        scheduleReconcile();
      });
      await runtime.refresh().catch(() => {});
      scheduleReconcile();
    })
    .catch(() => {
      hydrated = true;
      emit();
    });
}

/** Reactive hook exposing installed & dynamically loaded `.plipx` UI feature plugins. */
export function useActiveFeaturePlugins(): ActiveFeaturePluginsSnapshot {
  const [snapshot, setSnapshot] = useState<ActiveFeaturePluginsSnapshot>(() =>
    isExternalFeaturePluginsMode() ? cachedSnapshot : EMPTY_SNAPSHOT,
  );

  useEffect(() => {
    if (!isExternalFeaturePluginsMode()) return;
    const onChange = () => setSnapshot(cachedSnapshot);
    listeners.add(onChange);
    ensureStarted();
    setSnapshot(cachedSnapshot);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return isExternalFeaturePluginsMode() ? snapshot : EMPTY_SNAPSHOT;
}
