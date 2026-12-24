import { useEffect, useState, type ReactElement } from 'react';
import type { AiChatMessage, AiSettings, Annotation, BookMeta, Bookmark, ChapterData } from '../../types/book';
import type { ActivePanel } from './readerParts';

export interface ReaderPendingAiQuote {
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
export type ReaderDrawerLayer = 'panel' | 'overlay';

export interface ReaderDrawerContribution {
  readonly id: string;
  readonly layer: ReaderDrawerLayer;
  /** Return the drawer element when it should be open, otherwise `null`. */
  readonly render: (session: ReaderDrawerSession) => ReactElement | null;
}

export interface ReaderDrawerProvider {
  readonly pluginId: string;
  /** Lazy so drawer code ships in the plugin's own chunk, not the startup bundle. */
  readonly load: () => Promise<ReadonlyArray<ReaderDrawerContribution>>;
}

export interface LoadedReaderDrawer extends ReaderDrawerContribution {
  readonly pluginId: string;
}

const providers = new Map<string, ReaderDrawerProvider>();
const loaded = new Map<string, Promise<ReadonlyArray<ReaderDrawerContribution>>>();
const providerListeners = new Set<() => void>();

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

export interface LoadReaderDrawersOptions {
  /** When set, only providers whose plugin is currently enabled are loaded. */
  isPluginEnabled?: (pluginId: string) => boolean;
  /** Keep healthy plugin drawers working if one provider chunk fails to load. */
  isolateFailures?: boolean;
}

/** Load registered providers (cached per provider) and validate unique drawer ids. */
export async function loadReaderDrawers(
  options?: LoadReaderDrawersOptions,
): Promise<ReadonlyArray<LoadedReaderDrawer>> {
  const isEnabled = options?.isPluginEnabled;
  const entries = [...providers.values()]
    .filter((provider) => (isEnabled ? isEnabled(provider.pluginId) : true))
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId));

  const loadOne = async (provider: ReaderDrawerProvider) => {
    let pending = loaded.get(provider.pluginId);
    if (!pending) {
      pending = provider.load();
      loaded.set(provider.pluginId, pending);
      pending.catch(() => loaded.delete(provider.pluginId));
    }
    const drawers = await pending;
    return drawers.map((drawer) => ({ ...drawer, pluginId: provider.pluginId }));
  };

  let results: Array<Array<LoadedReaderDrawer>>;
  if (options?.isolateFailures) {
    const settled = await Promise.allSettled(entries.map(loadOne));
    results = [];
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i]!;
      if (outcome.status === 'fulfilled') {
        results.push(outcome.value);
      } else {
        console.error(`Could not load reader drawers for ${entries[i]!.pluginId}`, outcome.reason);
      }
    }
  } else {
    results = await Promise.all(entries.map(loadOne));
  }

  const seen = new Set<string>();
  const all = results.flat();
  for (const drawer of all) {
    if (seen.has(drawer.id)) throw new Error(`Duplicate reader drawer id: ${drawer.id}`);
    seen.add(drawer.id);
  }
  return Object.freeze(all);
}

const EMPTY: ReadonlyArray<LoadedReaderDrawer> = Object.freeze([]);

/** Reader hook: loads drawers only for enabled plugins and isolates per-plugin load failures. */
export function useReaderDrawers(
  isPluginEnabled: (pluginId: string) => boolean,
): ReadonlyArray<LoadedReaderDrawer> {
  const [drawers, setDrawers] = useState(EMPTY);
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
    let alive = true;
    const enabledIds = new Set(enabledKey ? enabledKey.split('\0') : []);
    loadReaderDrawers({
      isPluginEnabled: (pluginId) => enabledIds.has(pluginId),
      isolateFailures: true,
    }).then(
      (next) => { if (alive) setDrawers(next); },
      (error) => console.error('Could not load reader drawers', error),
    );
    return () => { alive = false; };
  }, [enabledKey, providerVersion]);
  return drawers.filter((drawer) => isPluginEnabled(drawer.pluginId));
}
