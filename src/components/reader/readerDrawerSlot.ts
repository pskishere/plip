import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { AiChatMessage, AiSettings, Annotation, BookMeta, Bookmark, ChapterData } from '../../types/book';
import type { ActivePanel } from './readerParts';

interface ReaderPendingAiQuote {
  text: string;
  blockIndex: number;
  autoTrigger?: boolean;
  prompt?: string;
}

/**
 * `reader.drawer` extension point: the narrow reader session a plugin drawer sees.
 *
 * The reader stays the owner of state that other reader flows also drive (selection
 * toolbar, keyboard shortcuts, word lookup), and exposes it here read-only plus intent
 * callbacks. Plugins own the drawer UI and its wiring; the reader never imports plugins.
 */
export interface ReaderNoteExportTarget {
  readonly id: string;
  readonly name: string;
}

export interface ReaderDrawerSession {
  readonly book: BookMeta;
  readonly currentChapter: ChapterData | undefined;
  readonly activePanel: ActivePanel;
  /** AI is enabled and the book is not private. */
  readonly canUseAi: boolean;
  readonly notesEnabled: boolean;
  readonly aiSettings: AiSettings;
  readonly onOpenAiSettings: () => void;
  readonly openPanel: (panel: ActivePanel) => void;
  readonly togglePanel: (panel: ActivePanel) => void;
  readonly closePanel: () => void;
  readonly jumpTo: (chapterIndex: number, blockIndex: number) => void;
  readonly toast: (message: string) => void;

  /** Host-owned annotation / bookmark rows of this book (read-only view). */
  readonly annotations: Annotation[];
  readonly bookmarks: Bookmark[];
  readonly jumpToAnnotation: (annotation: Annotation) => void;
  /** Close any side panel and open the thought editor for an annotation. */
  readonly openThought: (annotation: Annotation) => void;
  /** Enabled external `export-target` plugins (empty for private books). */
  readonly noteExportTargets?: ReadonlyArray<ReaderNoteExportTarget>;
  readonly onExportNotesToPlugin?: (pluginId: string) => Promise<void>;

  readonly aiMessages: AiChatMessage[];
  /** Replace and persist the companion chat for this book. */
  readonly updateAiMessages: (next: AiChatMessage[]) => void;
  readonly pendingAiQuote: ReaderPendingAiQuote | null;
  readonly clearPendingAiQuote: () => void;
  /** Present only when Notes is enabled. */
  readonly saveAiAsThought?: (content: string, quote?: string, blockIndex?: number) => void;

  readonly thoughtAnnotation: Annotation | null;
  readonly thoughtIsDraft: boolean;
  readonly closeThought: () => void;
  readonly updateThoughtAnnotation: (updated: Annotation) => Promise<void>;
  readonly deleteAnnotation: (id: string) => Promise<void>;
  /** Present only when AI can be used for this book. */
  readonly askAiAboutQuote?: (quote: string, blockIndex: number) => void;
}

/**
 * - `panel`: rendered inside the reader's side-panel presence group (one panel at a time).
 * - `overlay`: rendered in its own presence layer above the page (e.g. thought editor).
 */
type ReaderDrawerLayer = 'panel' | 'overlay';

export interface ReaderDrawerContribution {
  readonly id: string;
  readonly layer: ReaderDrawerLayer;
  /** Return the drawer element when it should be open, otherwise `null`. */
  readonly render: (session: ReaderDrawerSession) => ReactElement | null;
}

export type ReaderDrawerPanelKind = ActivePanel | 'thought';

export interface ReaderDrawerProvider {
  readonly pluginId: string;
  /** Optional reader panels / overlays backed by this provider (used for targeted retry & fallback resolution). */
  readonly panels?: ReadonlyArray<ReaderDrawerPanelKind>;
  /** Lazy so drawer code ships in the plugin's own chunk, not the startup bundle. */
  readonly load: () => Promise<ReadonlyArray<ReaderDrawerContribution>>;
}

export interface LoadedReaderDrawer extends ReaderDrawerContribution {
  readonly pluginId: string;
}

const providers = new Map<string, ReaderDrawerProvider>();
const loaded = new Map<string, Promise<ReadonlyArray<ReaderDrawerContribution>>>();
const providerListeners = new Set<() => void>();
let retryEpoch = 0;

function notifyProviderListeners(): void {
  for (const listener of providerListeners) listener();
}

export function registerReaderDrawerProvider(provider: ReaderDrawerProvider): () => void {
  if (!provider.pluginId) throw new Error('Reader drawer provider is missing a pluginId');
  providers.set(provider.pluginId, provider);
  loaded.delete(provider.pluginId);
  notifyProviderListeners();
  return () => {
    if (providers.get(provider.pluginId) === provider) {
      providers.delete(provider.pluginId);
      loaded.delete(provider.pluginId);
      notifyProviderListeners();
    }
  };
}

/**
 * Resolve registered drawer provider plugin IDs whose declared `panels` include `panel`,
 * sorted deterministically by plugin ID.
 */
export function resolveDrawerPluginIdsForPanel(panel: ReaderDrawerPanelKind): string[] {
  const matched: string[] = [];
  for (const provider of providers.values()) {
    if (provider.panels?.includes(panel)) {
      matched.push(provider.pluginId);
    }
  }
  matched.sort((a, b) => a.localeCompare(b));
  return matched;
}

/**
 * Return the first failed drawer provider plugin ID whose declared `panels` include `panel`.
 */
export function resolveFailedDrawerPluginForPanel(
  failedPluginIds: ReadonlySet<string>,
  panel: ReaderDrawerPanelKind,
): string | undefined {
  if (failedPluginIds.size === 0) return undefined;
  return resolveDrawerPluginIdsForPanel(panel).find((pluginId) => failedPluginIds.has(pluginId));
}

/**
 * Evict cached load state for `pluginId` (if provided) and notify active reader
 * drawer hooks so failed or missing drawer chunks are retried immediately.
 */
function retryPluginDrawer(pluginId?: string): void {
  if (pluginId) {
    loaded.delete(pluginId);
  }
  retryEpoch += 1;
  notifyProviderListeners();
}

interface ReaderDrawerLoadResult {
  readonly drawers: ReadonlyArray<LoadedReaderDrawer>;
  readonly failedPluginIds: ReadonlySet<string>;
}

const EMPTY: ReadonlyArray<LoadedReaderDrawer> = Object.freeze([]);
const EMPTY_FAILED_IDS: ReadonlySet<string> = new Set<string>();

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/**
 * Load enabled registered providers (cached per successful/in-flight provider),
 * clear rejected promises so retries never get stuck, validate unique drawer ids,
 * and isolate per-plugin load failures.
 */
async function loadReaderDrawersWithStatus(
  isPluginEnabled: (pluginId: string) => boolean,
): Promise<ReaderDrawerLoadResult> {
  const entries = [...providers.values()]
    .filter((provider) => isPluginEnabled(provider.pluginId))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));

  const loadOne = async (provider: ReaderDrawerProvider): Promise<Array<LoadedReaderDrawer>> => {
    let pending = loaded.get(provider.pluginId);
    if (!pending) {
      let request: Promise<ReadonlyArray<ReaderDrawerContribution>>;
      try {
        request = Promise.resolve(provider.load());
      } catch (error) {
        request = Promise.reject(error);
      }
      pending = request;
      loaded.set(provider.pluginId, request);
      request.catch(() => {
        if (loaded.get(provider.pluginId) === request) {
          loaded.delete(provider.pluginId);
        }
      });
    }
    try {
      const drawers = await pending;
      if (providers.get(provider.pluginId) !== provider) {
        return [];
      }
      return drawers.map((drawer) => ({ ...drawer, pluginId: provider.pluginId }));
    } catch (error) {
      if (loaded.get(provider.pluginId) === pending) {
        loaded.delete(provider.pluginId);
      }
      throw error;
    }
  };

  const failed = new Set<string>();
  const settled = await Promise.allSettled(entries.map(loadOne));
  const results: Array<Array<LoadedReaderDrawer>> = [];
  for (let i = 0; i < settled.length; i += 1) {
    const entry = entries[i]!;
    const outcome = settled[i]!;
    if (providers.get(entry.pluginId) !== entry) continue;
    if (outcome.status === 'fulfilled') {
      results.push(outcome.value);
    } else {
      failed.add(entry.pluginId);
      const log = isBrowserOffline() ? console.warn : console.error;
      log(`Could not load reader drawers for ${entry.pluginId}`, outcome.reason);
    }
  }

  const seen = new Set<string>();
  const all = results.flat();
  for (const drawer of all) {
    if (seen.has(drawer.id)) throw new Error(`Duplicate reader drawer id: ${drawer.id}`);
    seen.add(drawer.id);
  }
  return {
    drawers: all.length === 0 ? EMPTY : Object.freeze(all),
    failedPluginIds: failed.size === 0 ? EMPTY_FAILED_IDS : failed,
  };
}

interface ReaderDrawerSlotSnapshot {
  readonly drawers: ReadonlyArray<LoadedReaderDrawer>;
  readonly failedPluginIds: ReadonlySet<string>;
  readonly loading: boolean;
}

interface ReaderDrawerSlotState extends ReaderDrawerSlotSnapshot {
  readonly retry: (pluginId?: string) => Promise<void>;
}

interface ReaderDrawerSlotController {
  getSnapshot(): ReaderDrawerSlotSnapshot;
  subscribe(listener: () => void): () => void;
  setEnabledPredicate(isPluginEnabled: (pluginId: string) => boolean): void;
  retry(pluginId?: string): Promise<ReaderDrawerLoadResult>;
  dispose(): void;
}

const INITIAL_SNAPSHOT: ReaderDrawerSlotSnapshot = Object.freeze({
  drawers: EMPTY,
  failedPluginIds: EMPTY_FAILED_IDS,
  loading: false,
});

function sameProviderList(
  a: ReadonlyArray<ReaderDrawerProvider>,
  b: ReadonlyArray<ReaderDrawerProvider>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Stateful controller for enabled reader drawer providers. Tracks failed plugin
 * IDs, supports explicit retries, and automatically retries when the browser
 * dispatches `'online'` while any enabled provider is in a failed state.
 */
function createReaderDrawerSlotController(
  isPluginEnabled: (pluginId: string) => boolean,
): ReaderDrawerSlotController {
  let isEnabled = isPluginEnabled;
  const onlineTarget = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
    ? window
    : null;
  const listeners = new Set<() => void>();
  let snapshot: ReaderDrawerSlotSnapshot = INITIAL_SNAPSHOT;
  let lastProviders: ReadonlyArray<ReaderDrawerProvider> = [];
  let lastRetryEpoch = retryEpoch;
  let runId = 0;
  let disposed = false;
  let onlineAttached = false;

  const getEnabledProviders = (): Array<ReaderDrawerProvider> =>
    [...providers.values()]
      .filter((provider) => isEnabled(provider.pluginId))
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));

  const emit = (next: ReaderDrawerSlotSnapshot) => {
    if (
      next.drawers === snapshot.drawers
      && next.failedPluginIds === snapshot.failedPluginIds
      && next.loading === snapshot.loading
    ) {
      return;
    }
    snapshot = Object.freeze(next);
    for (const listener of listeners) listener();
  };

  const onOnline = () => {
    if (disposed || snapshot.failedPluginIds.size === 0) return;
    void retry();
  };

  const syncOnlineListener = (failedCount: number) => {
    const shouldListen = !disposed && failedCount > 0 && Boolean(onlineTarget);
    if (shouldListen && !onlineAttached) {
      onlineTarget!.addEventListener('online', onOnline);
      onlineAttached = true;
    } else if (!shouldListen && onlineAttached) {
      onlineTarget!.removeEventListener('online', onOnline);
      onlineAttached = false;
    }
  };

  const load = async (): Promise<ReaderDrawerLoadResult> => {
    if (disposed) {
      return { drawers: EMPTY, failedPluginIds: EMPTY_FAILED_IDS };
    }
    const entries = getEnabledProviders();
    lastProviders = entries;
    lastRetryEpoch = retryEpoch;
    const enabledIds = new Set(entries.map((entry) => entry.pluginId));
    const currentRunId = ++runId;

    if (enabledIds.size === 0) {
      syncOnlineListener(0);
      emit({ drawers: EMPTY, failedPluginIds: EMPTY_FAILED_IDS, loading: false });
      return { drawers: EMPTY, failedPluginIds: EMPTY_FAILED_IDS };
    }

    const retainedDrawers = snapshot.drawers.filter((drawer) => enabledIds.has(drawer.pluginId));
    const retainedFailed = new Set<string>();
    for (const id of snapshot.failedPluginIds) {
      if (enabledIds.has(id)) retainedFailed.add(id);
    }
    emit({
      drawers: retainedDrawers.length === 0 ? EMPTY : retainedDrawers,
      failedPluginIds: retainedFailed.size === 0 ? EMPTY_FAILED_IDS : retainedFailed,
      loading: true,
    });

    try {
      const result = await loadReaderDrawersWithStatus((pluginId) => enabledIds.has(pluginId));
      if (disposed || currentRunId !== runId) return result;
      syncOnlineListener(result.failedPluginIds.size);
      emit({
        drawers: result.drawers,
        failedPluginIds: result.failedPluginIds,
        loading: false,
      });
      return result;
    } catch (error) {
      console.error('Could not load reader drawers', error);
      if (!disposed && currentRunId === runId) {
        syncOnlineListener(snapshot.failedPluginIds.size);
        emit({
          drawers: snapshot.drawers,
          failedPluginIds: snapshot.failedPluginIds,
          loading: false,
        });
      }
      return {
        drawers: snapshot.drawers,
        failedPluginIds: snapshot.failedPluginIds,
      };
    }
  };

  const retry = (pluginId?: string): Promise<ReaderDrawerLoadResult> => {
    if (disposed) {
      return Promise.resolve({ drawers: EMPTY, failedPluginIds: EMPTY_FAILED_IDS });
    }
    if (pluginId) {
      loaded.delete(pluginId);
    } else {
      for (const failedId of snapshot.failedPluginIds) {
        loaded.delete(failedId);
      }
    }
    return load();
  };

  const onProvidersChanged = () => {
    if (disposed) return;
    const nextEntries = getEnabledProviders();
    if (retryEpoch !== lastRetryEpoch || !sameProviderList(nextEntries, lastProviders)) {
      void load();
    }
  };

  providerListeners.add(onProvidersChanged);
  void load();

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setEnabledPredicate: (nextPredicate) => {
      if (disposed) return;
      isEnabled = nextPredicate;
      const nextEntries = getEnabledProviders();
      if (!sameProviderList(nextEntries, lastProviders)) {
        void load();
      }
    },
    retry,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      providerListeners.delete(onProvidersChanged);
      syncOnlineListener(0);
      listeners.clear();
    },
  };
}

/**
 * Reader hook: loads drawers for enabled plugins, isolates per-plugin load
 * failures, tracks failed plugin IDs, exposes `retry(pluginId?)`, and
 * automatically retries failed plugins when the browser returns online.
 */
export function useReaderDrawerSlotState(
  isPluginEnabled: (pluginId: string) => boolean,
): ReaderDrawerSlotState {
  const [snapshot, setSnapshot] = useState<ReaderDrawerSlotSnapshot>(INITIAL_SNAPSHOT);
  const controllerRef = useRef<ReaderDrawerSlotController | null>(null);
  const isPluginEnabledRef = useRef(isPluginEnabled);
  isPluginEnabledRef.current = isPluginEnabled;

  const [providerVersion, setProviderVersion] = useState(0);
  useEffect(() => {
    const onChange = () => setProviderVersion((v) => v + 1);
    providerListeners.add(onChange);
    return () => {
      providerListeners.delete(onChange);
    };
  }, []);

  const enabledKey = [...providers.keys()]
    .filter((pluginId) => isPluginEnabled(pluginId))
    .sort()
    .join('\0');

  useEffect(() => {
    const controller = createReaderDrawerSlotController(
      (pluginId) => isPluginEnabledRef.current(pluginId),
    );
    controllerRef.current = controller;
    setSnapshot(controller.getSnapshot());
    const unsubscribe = controller.subscribe(() => {
      setSnapshot(controller.getSnapshot());
    });
    return () => {
      unsubscribe();
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setEnabledPredicate((pluginId) => isPluginEnabledRef.current(pluginId));
  }, [enabledKey, providerVersion]);

  const retry = useCallback((pluginId?: string) => {
    if (controllerRef.current) {
      return controllerRef.current.retry(pluginId).then(() => undefined);
    }
    retryPluginDrawer(pluginId);
    return Promise.resolve();
  }, []);

  return useMemo(() => {
    const enabledIds = new Set(enabledKey ? enabledKey.split('\0') : []);
    const filteredDrawers = snapshot.drawers.filter((drawer) => enabledIds.has(drawer.pluginId));
    const filteredFailed = new Set<string>();
    for (const id of snapshot.failedPluginIds) {
      if (enabledIds.has(id)) filteredFailed.add(id);
    }
    return {
      drawers: filteredDrawers.length === 0 ? EMPTY : filteredDrawers,
      failedPluginIds: filteredFailed.size === 0 ? EMPTY_FAILED_IDS : filteredFailed,
      loading: snapshot.loading,
      retry,
    };
  }, [enabledKey, retry, snapshot]);
}
