import { useEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import type {
  AiSettings,
  Annotation,
  BookBlock,
  BookMeta,
  DailyReadingStats,
  ReaderSettings,
  ReaderTheme,
} from '../../types/book';
import type { ActivePanel } from '../../components/reader/readerParts';
import type { AudioCommandResult, SleepTimerOption } from '../../hooks/useAudiobook';
import type {
  AgentBookImportHandler,
  AgentWebArticleImportHandler,
} from '../../lib/native/agentSourcePlugins';
import type { NavPriority } from './workspaceNav';

const EMPTY_SLOT_LIST: ReadonlyArray<never> = Object.freeze([]);

function useStableArray<T>(next: ReadonlyArray<T>): ReadonlyArray<T> {
  const ref = useRef<ReadonlyArray<T>>(EMPTY_SLOT_LIST);
  if (next.length === 0) {
    ref.current = EMPTY_SLOT_LIST;
    return EMPTY_SLOT_LIST;
  }
  const prev = ref.current;
  if (prev.length === next.length && prev.every((item, index) => item === next[index])) {
    return prev;
  }
  ref.current = next;
  return next;
}

export type PluginEnabledPredicate = (pluginId: string) => boolean;
export type SlotIconComponent = ComponentType<{ className?: string }>;

function compareOrdered(a: { order: number; id: string }, b: { order: number; id: string }): number {
  if (a.order !== b.order) return a.order - b.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function createRegistry<T extends { readonly id: string; readonly pluginId: string }>(label: string) {
  const items = new Map<string, T>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  return {
    register(item: T): () => void {
      if (!item.id) throw new Error(`${label} is missing an id`);
      if (!item.pluginId) throw new Error(`${label} (${item.id}) is missing a pluginId`);
      items.set(item.id, item);
      notify();
      return () => {
        if (items.get(item.id) === item) {
          items.delete(item.id);
          notify();
        }
      };
    },
    values(): T[] {
      return [...items.values()];
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// ============================================================================
// 1. `settings.section` slot
// ============================================================================

type SettingsPageId = 'tasks' | 'ai' | 'voice' | 'library' | 'plugins' | (string & {});

interface SettingsSectionContext {
  readonly page: SettingsPageId;
  readonly books: BookMeta[];
  readonly annotations: Annotation[];
  readonly isExternalFeatureMode: boolean;
}

export interface SettingsSectionContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly page: SettingsPageId;
  readonly order: number;
  /** Optional display name shown in PluginErrorBoundary if this section fails to render. */
  readonly pluginName?: string;
  readonly when?: (context: SettingsSectionContext) => boolean;
  readonly render: (context: SettingsSectionContext) => ReactElement | null;
}

const settingsSectionRegistry = createRegistry<SettingsSectionContribution>('SettingsSection');

export function registerSettingsSection(contribution: SettingsSectionContribution): () => void {
  return settingsSectionRegistry.register(contribution);
}

export function resolveSettingsSections(
  context: SettingsSectionContext,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<SettingsSectionContribution> {
  return settingsSectionRegistry
    .values()
    .filter((item) => {
      if (item.page !== context.page) return false;
      if (isPluginEnabled && !isPluginEnabled(item.pluginId)) return false;
      if (item.when) {
        try {
          if (!item.when(context)) return false;
        } catch {
          return false;
        }
      }
      return true;
    })
    .sort(compareOrdered);
}

export function useSettingsSections(
  context: SettingsSectionContext,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<SettingsSectionContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => settingsSectionRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveSettingsSections(context, isPluginEnabled));
}

// ============================================================================
// 2. `workspace.page` slot
// ============================================================================

interface WorkspacePageContext {
  readonly tabId: string;
  readonly active: boolean;
  readonly books: BookMeta[];
  readonly annotations: Annotation[];
  readonly privateLockRevision: number;
  readonly openBook: (book: BookMeta) => void;
  readonly openBookAtAnnotation?: (book: BookMeta, annotation: Annotation) => void;
  readonly askAiAboutNote?: (book: BookMeta, annotation: Annotation) => void;
  readonly updateAnnotation?: (updated: Annotation) => Promise<void>;
  readonly deleteAnnotation?: (id: string) => Promise<void>;
  readonly exportBookNotes?: (book: BookMeta) => void;
  readonly exportTargets?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly exportBookNotesToPlugin?: (pluginId: string, book: BookMeta) => Promise<void>;
  readonly toast: (message: string) => void;
  readonly navigateToTab: (tabId: string) => void;
}

export interface WorkspacePageContribution {
  readonly id: string;
  readonly pluginId: string;
  /** Unique workspace tab id used for navigation & hash routing (e.g. `notes` or `plugin:<id>`). */
  readonly tabId: string;
  readonly label: string | (() => string);
  readonly icon: SlotIconComponent;
  readonly order: number;
  readonly priority: NavPriority;
  /** When false (default), receives only non-private books/annotations. */
  readonly allowPrivate?: boolean;
  readonly render: (context: WorkspacePageContext) => ReactElement | null;
}

const workspacePageRegistry = createRegistry<WorkspacePageContribution>('WorkspacePage');

export function registerWorkspacePage(contribution: WorkspacePageContribution): () => void {
  return workspacePageRegistry.register(contribution);
}

export function resolveWorkspacePages(
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<WorkspacePageContribution> {
  return workspacePageRegistry
    .values()
    .filter((item) => (!isPluginEnabled || isPluginEnabled(item.pluginId)))
    .sort(compareOrdered);
}

export function useWorkspacePages(
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<WorkspacePageContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => workspacePageRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveWorkspacePages(isPluginEnabled));
}

// ============================================================================
// 3. `reader.toolbar` slot
// ============================================================================

type ReaderToolbarPlacement = 'dock' | 'mobile' | 'both';

export interface ReaderToolbarContext {
  readonly book: BookMeta;
  readonly isPrivate: boolean;
  readonly activePanel: ActivePanel;
  readonly settings: ReaderSettings;
  readonly pdfOriginalOpen: boolean;
  readonly openPanel: (panel: ActivePanel) => void;
  readonly togglePanel: (panel: ActivePanel) => void;
  readonly closePanel: () => void;
  readonly toast: (message: string) => void;
}

export interface ReaderToolbarContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly label: string | (() => string);
  readonly icon: SlotIconComponent;
  readonly order: number;
  readonly placement?: ReaderToolbarPlacement;
  readonly privacy?: 'all' | 'public-only';
  /** Convenience: when set, `isActive` automatically matches `activePanel === panelId`. */
  readonly panelId?: ActivePanel;
  readonly badge?: (context: ReaderToolbarContext) => number | undefined;
  readonly isActive?: (context: ReaderToolbarContext) => boolean;
  readonly when?: (context: ReaderToolbarContext) => boolean;
  readonly onSelect: (context: ReaderToolbarContext) => void;
}

const readerToolbarRegistry = createRegistry<ReaderToolbarContribution>('ReaderToolbarItem');

export function registerReaderToolbarItem(contribution: ReaderToolbarContribution): () => void {
  return readerToolbarRegistry.register(contribution);
}

export function resolveReaderToolbarItems(
  context: ReaderToolbarContext,
  isPluginEnabled?: PluginEnabledPredicate,
  placement: 'dock' | 'mobile' = 'dock',
): ReadonlyArray<ReaderToolbarContribution> {
  return readerToolbarRegistry
    .values()
    .filter((item) => {
      if (isPluginEnabled && !isPluginEnabled(item.pluginId)) return false;
      const itemPlacement = item.placement ?? 'both';
      if (itemPlacement !== 'both' && itemPlacement !== placement) return false;
      if ((item.privacy ?? 'public-only') === 'public-only' && context.isPrivate) return false;
      if (item.when) {
        try {
          if (!item.when(context)) return false;
        } catch {
          return false;
        }
      }
      return true;
    })
    .sort(compareOrdered);
}

export function useReaderToolbarItems(
  context: ReaderToolbarContext,
  isPluginEnabled?: PluginEnabledPredicate,
  placement: 'dock' | 'mobile' = 'dock',
): ReadonlyArray<ReaderToolbarContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => readerToolbarRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveReaderToolbarItems(context, isPluginEnabled, placement));
}

// ============================================================================
// 4. `host.command` slot (Global CommandPalette + Reader keyboard shortcuts)
// ============================================================================

type HostCommandScope = 'global' | 'reader' | 'shelf';

interface HostCommandContext {
  readonly scope: HostCommandScope;
  readonly isPrivate?: boolean;
  readonly activeBook?: BookMeta | null;
  readonly activePanel?: ActivePanel;
  readonly openPanel?: (panel: ActivePanel) => void;
  readonly togglePanel?: (panel: ActivePanel) => void;
  readonly navigateToTab?: (tabId: string) => void;
  readonly toast: (message: string) => void;
}

export interface HostCommandContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly scope: HostCommandScope;
  readonly label: string | (() => string);
  readonly icon: SlotIconComponent;
  readonly order: number;
  /** Optional single-key reader shortcut (lowercase, e.g. `'g'`) when `scope === 'reader'`. */
  readonly shortcut?: string;
  readonly accent?: boolean;
  readonly iconClassName?: string;
  readonly privacy?: 'all' | 'public-only';
  readonly when?: (context: HostCommandContext) => boolean;
  readonly execute: (context: HostCommandContext) => void | Promise<void>;
}

const hostCommandRegistry = createRegistry<HostCommandContribution>('HostCommand');

export function registerHostCommand(contribution: HostCommandContribution): () => void {
  return hostCommandRegistry.register(contribution);
}

export function resolveHostCommands(
  context: HostCommandContext,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<HostCommandContribution> {
  return hostCommandRegistry
    .values()
    .filter((item) => {
      if (item.scope !== context.scope) return false;
      if (isPluginEnabled && !isPluginEnabled(item.pluginId)) return false;
      if ((item.privacy ?? 'public-only') === 'public-only' && context.isPrivate) return false;
      if (item.when) {
        try {
          if (!item.when(context)) return false;
        } catch {
          return false;
        }
      }
      return true;
    })
    .sort(compareOrdered);
}

export function useHostCommands(
  context: HostCommandContext,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<HostCommandContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => hostCommandRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveHostCommands(context, isPluginEnabled));
}

// ============================================================================
// 5. `reader.theme` slot (Declarative XSS-safe paper & ink theme tokens)
// ============================================================================

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_RGBA_COLOR_RE =
  /^rgba?\(\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/;

function isSafeCssColorToken(value: string): boolean {
  const trimmed = value.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) || SAFE_RGBA_COLOR_RE.test(trimmed);
}

interface ReaderThemeTokens {
  readonly paper: string;
  readonly ink: string;
  readonly inkSoft?: string;
  readonly inkMuted?: string;
  readonly bg?: string;
  readonly surface?: string;
  readonly surfaceHover?: string;
  readonly surfaceMuted?: string;
  readonly border?: string;
  readonly quoteBg?: string;
  readonly codeBg?: string;
}

export interface ReaderThemeContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly label: string | (() => string);
  /** Underlying host paper mode (`light` / `sepia` / `dark`) for dark-mode selectors & fallback. */
  readonly base: ReaderTheme;
  readonly order: number;
  readonly tokens: ReaderThemeTokens;
}

const readerThemeRegistry = createRegistry<ReaderThemeContribution>('ReaderTheme');

function sanitizeThemeTokens(tokens: ReaderThemeTokens): ReaderThemeTokens {
  if (!isSafeCssColorToken(tokens.paper) || !isSafeCssColorToken(tokens.ink)) {
    throw new Error('ReaderTheme tokens.paper and tokens.ink must be valid hex or rgb/rgba colors');
  }
  const optional = (value?: string): string | undefined =>
    value && isSafeCssColorToken(value) ? value.trim() : undefined;
  return Object.freeze({
    paper: tokens.paper.trim(),
    ink: tokens.ink.trim(),
    ...(optional(tokens.inkSoft) ? { inkSoft: optional(tokens.inkSoft) } : {}),
    ...(optional(tokens.inkMuted) ? { inkMuted: optional(tokens.inkMuted) } : {}),
    ...(optional(tokens.bg) ? { bg: optional(tokens.bg) } : {}),
    ...(optional(tokens.surface) ? { surface: optional(tokens.surface) } : {}),
    ...(optional(tokens.surfaceHover) ? { surfaceHover: optional(tokens.surfaceHover) } : {}),
    ...(optional(tokens.surfaceMuted) ? { surfaceMuted: optional(tokens.surfaceMuted) } : {}),
    ...(optional(tokens.border) ? { border: optional(tokens.border) } : {}),
    ...(optional(tokens.quoteBg) ? { quoteBg: optional(tokens.quoteBg) } : {}),
    ...(optional(tokens.codeBg) ? { codeBg: optional(tokens.codeBg) } : {}),
  });
}

export function registerReaderTheme(contribution: ReaderThemeContribution): () => void {
  const sanitized: ReaderThemeContribution = Object.freeze({
    ...contribution,
    tokens: sanitizeThemeTokens(contribution.tokens),
  });
  return readerThemeRegistry.register(sanitized);
}

export function resolveReaderThemes(
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<ReaderThemeContribution> {
  return readerThemeRegistry
    .values()
    .filter((item) => (!isPluginEnabled || isPluginEnabled(item.pluginId)))
    .sort(compareOrdered);
}

export function readerThemeTokensToCssVars(tokens: ReaderThemeTokens): CSSProperties {
  const vars: Record<string, string> = {
    '--plip-paper': tokens.paper,
    '--plip-ink': tokens.ink,
  };
  if (tokens.inkSoft) vars['--plip-ink-soft'] = tokens.inkSoft;
  if (tokens.inkMuted) vars['--plip-ink-muted'] = tokens.inkMuted;
  if (tokens.bg) vars['--plip-bg'] = tokens.bg;
  if (tokens.surface) vars['--plip-surface'] = tokens.surface;
  if (tokens.surfaceHover) vars['--plip-surface-hover'] = tokens.surfaceHover;
  if (tokens.surfaceMuted) vars['--plip-surface-muted'] = tokens.surfaceMuted;
  if (tokens.border) vars['--plip-border'] = tokens.border;
  if (tokens.quoteBg) vars['--plip-quote-bg'] = tokens.quoteBg;
  if (tokens.codeBg) vars['--plip-code-bg'] = tokens.codeBg;
  return vars as CSSProperties;
}

export function useReaderThemes(
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<ReaderThemeContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => readerThemeRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveReaderThemes(isPluginEnabled));
}

// ============================================================================
// 6. `reader.block.decorator` slot (Privacy-guarded per-block visual extensions)
// ============================================================================

interface ReaderBlockDecoratorContext {
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly blockIndex: number;
  readonly blockType: BookBlock['type'];
  readonly plainText: string;
  readonly isPrivate: boolean;
}

export interface ReaderBlockDecoratorContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly order: number;
  /** Defaults to `'public-only'` so private book text is never passed to external decorators. */
  readonly privacy?: 'all' | 'public-only';
  readonly renderAfter?: (context: ReaderBlockDecoratorContext) => ReactElement | null;
}

const readerBlockDecoratorRegistry = createRegistry<ReaderBlockDecoratorContribution>(
  'ReaderBlockDecorator',
);

export function registerReaderBlockDecorator(
  contribution: ReaderBlockDecoratorContribution,
): () => void {
  return readerBlockDecoratorRegistry.register(contribution);
}

export function resolveReaderBlockDecorators(
  isPrivate: boolean,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<ReaderBlockDecoratorContribution> {
  return readerBlockDecoratorRegistry
    .values()
    .filter((item) => {
      if (isPluginEnabled && !isPluginEnabled(item.pluginId)) return false;
      if ((item.privacy ?? 'public-only') === 'public-only' && isPrivate) return false;
      return true;
    })
    .sort(compareOrdered);
}

export function useReaderBlockDecorators(
  isPrivate: boolean,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<ReaderBlockDecoratorContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => readerBlockDecoratorRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveReaderBlockDecorators(isPrivate, isPluginEnabled));
}

// ============================================================================
// 13. `host.overlay` slot (Global overlay/drawer/assistant shell slot)
// ============================================================================

export interface HostAgentPageContext {
  area: 'shelf' | 'notes' | 'profile' | 'reader';
  label: string;
  book?: BookMeta | null;
  chapterIndex?: number;
  chapterTitle?: string;
}

export interface HostAgentLaunchPayload {
  seq: number;
  prompt?: string;
  quote?: string;
  imageDataUrl?: string;
  bookId?: string;
  autoSend?: boolean;
}

export interface HostAgentOverlayBridge {
  readonly open: boolean;
  readonly mounted: boolean;
  readonly pageOpen: boolean;
  readonly embeddedHost: HTMLElement | null;
  readonly onClose: () => void;
  readonly onExitPage?: () => void;
  readonly renderFallback?: (failed: boolean) => ReactNode;
  readonly pageContext: HostAgentPageContext;
  readonly launchPayload?: HostAgentLaunchPayload | null;
  readonly onConsumeLaunch?: (seq: number) => void;
  readonly books: BookMeta[];
  readonly annotations: Annotation[];
  readonly dailyStats: DailyReadingStats[] | null;
  readonly readerSettings: ReaderSettings;
  readonly aiSettings: AiSettings;
  readonly onOpenAiSettings: (panel?: 'chat' | 'knowledge') => void;
  readonly onUpdateReaderSettings: (patch: Partial<ReaderSettings>) => void;
  readonly onOpenBook: (
    book: BookMeta,
    chapterIndex?: number,
    blockIndex?: number,
    textOffset?: number,
  ) => Promise<boolean>;
  readonly onOpenWebUrl?: (url: string) => Promise<boolean>;
  readonly onStartListening: (
    book: BookMeta,
    chapterIndex?: number,
  ) => Promise<AudioCommandResult>;
  readonly onToggleAudioPlay: () => Promise<AudioCommandResult>;
  readonly onSetAudioRate: (rate: number) => void;
  readonly onSetEdgeVoice: (voiceId: string) => void;
  readonly onSetAudioEngine?: (engine: 'edge' | 'local') => void;
  readonly onSetLocalVoice?: (voiceId: string, lang?: 'zh' | 'en' | 'ja' | 'ko') => void;
  readonly onSetSleepTimer: (minutes: SleepTimerOption) => void;
  readonly onImportBook?: AgentBookImportHandler;
  readonly onImportWebArticle?: AgentWebArticleImportHandler;
  readonly onAnnotationsMutated: () => Promise<void>;
  readonly onToast: (msg: string) => void;
}

export interface HostOverlayContext {
  readonly activeTab: string;
  readonly activeBookId?: string;
  readonly isPrivate: boolean;
  readonly isOverlayOpen: (overlayId: string) => boolean;
  readonly openOverlay: (overlayId: string) => void;
  readonly closeOverlay: (overlayId: string) => void;
  readonly toast: (message: string) => void;
  readonly agentOverlay?: HostAgentOverlayBridge;
  readonly extras?: Readonly<Record<string, unknown>>;
}

export type HostOverlayVariant = 'drawer' | 'page';

export interface HostOverlayContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly order: number;
  /** Optional display name shown in PluginErrorBoundary if this overlay fails to render. */
  readonly pluginName?: string | (() => string);
  /** Error-boundary presentation style; defaults to `'drawer'`. */
  readonly variant?: HostOverlayVariant | ((ctx: HostOverlayContext) => HostOverlayVariant);
  /** Defaults to false so private books never expose context to external overlays. */
  readonly allowPrivate?: boolean;
  readonly when?: (ctx: HostOverlayContext) => boolean;
  /** Optional error-boundary & DeferredView reset token contributor. */
  readonly getResetKey?: (ctx: HostOverlayContext) => string | number | boolean;
  /** Optional close handler invoked by PluginErrorBoundary; defaults to `ctx.closeOverlay(id)`. */
  readonly onClose?: (ctx: HostOverlayContext) => void;
  /** Optional loading / chunk-failure fallback rendered via DeferredView. */
  readonly renderFallback?: (ctx: HostOverlayContext, failed: boolean) => ReactNode;
  readonly render: (ctx: HostOverlayContext) => ReactElement | null;
}

const hostOverlayRegistry = createRegistry<HostOverlayContribution>('HostOverlay');

export function registerHostOverlay(contribution: HostOverlayContribution): () => void {
  return hostOverlayRegistry.register(contribution);
}

export function resolveHostOverlays(
  context: HostOverlayContext,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<HostOverlayContribution> {
  return hostOverlayRegistry
    .values()
    .filter((item) => {
      if (isPluginEnabled && !isPluginEnabled(item.pluginId)) return false;
      if (context.isPrivate && item.allowPrivate !== true) return false;
      if (item.when) {
        try {
          if (!item.when(context)) return false;
        } catch {
          return false;
        }
      }
      return true;
    })
    .sort(compareOrdered);
}

export function useHostOverlays(
  context: HostOverlayContext,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<HostOverlayContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => hostOverlayRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveHostOverlays(context, isPluginEnabled));
}

// ============================================================================
// 14. `knowledge.provider` slot (Extensible multi-source RAG/knowledge retrieval)
// ============================================================================

export type KnowledgeSnippetKind = 'note' | 'glossary' | 'vocabulary' | 'study' | 'custom';

export interface KnowledgeQuery {
  readonly query: string;
  readonly bookIds?: ReadonlyArray<string>;
  readonly limit?: number;
  readonly isPrivateContext?: boolean;
  readonly signal?: AbortSignal;
}

export interface KnowledgeSnippet {
  readonly id: string;
  readonly providerId: string;
  readonly kind: KnowledgeSnippetKind;
  readonly title: string;
  readonly content: string;
  readonly bookId?: string;
  readonly bookTitle?: string;
  readonly chapterIndex?: number;
  readonly chapterTitle?: string;
  readonly score?: number;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface KnowledgeProviderContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly label: string | (() => string);
  readonly order: number;
  /** Defaults to `'public-only'` so private context queries never hit untrusted providers. */
  readonly privacy?: 'all' | 'public-only';
  readonly search: (
    query: KnowledgeQuery,
  ) => Promise<ReadonlyArray<KnowledgeSnippet>> | ReadonlyArray<KnowledgeSnippet>;
}

const knowledgeProviderRegistry = createRegistry<KnowledgeProviderContribution>(
  'KnowledgeProvider',
);

export function registerKnowledgeProvider(
  contribution: KnowledgeProviderContribution,
): () => void {
  return knowledgeProviderRegistry.register(contribution);
}

export function resolveKnowledgeProviders(
  isPrivateContext = false,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<KnowledgeProviderContribution> {
  return knowledgeProviderRegistry
    .values()
    .filter((item) => {
      if (isPluginEnabled && !isPluginEnabled(item.pluginId)) return false;
      if (isPrivateContext && (item.privacy ?? 'public-only') === 'public-only') return false;
      return true;
    })
    .sort(compareOrdered);
}

export async function queryKnowledgeProviders(
  query: KnowledgeQuery,
  isPluginEnabled?: PluginEnabledPredicate,
): Promise<ReadonlyArray<KnowledgeSnippet>> {
  if (query.signal?.aborted) return EMPTY_SLOT_LIST;
  const providers = resolveKnowledgeProviders(Boolean(query.isPrivateContext), isPluginEnabled);
  if (providers.length === 0) return EMPTY_SLOT_LIST;

  const perProvider = await Promise.all(
    providers.map(async (provider): Promise<ReadonlyArray<KnowledgeSnippet>> => {
      if (query.signal?.aborted) return EMPTY_SLOT_LIST;
      try {
        const raw = await provider.search(query);
        if (!Array.isArray(raw)) return EMPTY_SLOT_LIST;
        const normalized: KnowledgeSnippet[] = [];
        for (const item of raw) {
          if (
            !item
            || typeof item !== 'object'
            || typeof item.id !== 'string'
            || typeof item.content !== 'string'
          ) {
            continue;
          }
          normalized.push({
            ...item,
            providerId: item.providerId || provider.id,
          });
        }
        return normalized;
      } catch (error) {
        console.error(`[KnowledgeProvider:${provider.id}] search failed:`, error);
        return EMPTY_SLOT_LIST;
      }
    }),
  );

  if (query.signal?.aborted) return EMPTY_SLOT_LIST;

  const merged = perProvider.flat();
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    const cap = Math.max(0, Math.floor(query.limit));
    return merged.slice(0, cap);
  }
  return merged;
}

export function useKnowledgeProviders(
  isPrivateContext = false,
  isPluginEnabled?: PluginEnabledPredicate,
): ReadonlyArray<KnowledgeProviderContribution> {
  const [, setVersion] = useState(0);
  useEffect(() => knowledgeProviderRegistry.subscribe(() => setVersion((v) => v + 1)), []);
  return useStableArray(resolveKnowledgeProviders(isPrivateContext, isPluginEnabled));
}
