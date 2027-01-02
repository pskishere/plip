/**
 * Headless pure-TypeScript subset of the canonical Host SDK (`@plip-host/sdk`, API v1).
 *
 * Re-exported in full by `hostSdk.ts` and mapped to the exact same `@plip-host/sdk`
 * specifier by `scripts/build-feature-plugins.mjs`. Splitting pure-TS host APIs
 * from `.tsx` React UI primitives keeps non-UI plugin modules (`i18n`, `ragService`,
 * `webRagIndex`, `agentEngine`, etc.) directly runnable in Node `--test` without
 * pulling `.tsx` UI components or bloating lazy AI chunks.
 */
import {
  queryKnowledgeProviders,
  registerHostCommand,
  registerHostOverlay,
  registerKnowledgeProvider,
  registerReaderBlockDecorator,
  registerReaderTheme,
  registerReaderToolbarItem,
  registerSettingsSection,
  registerWorkspacePage,
  resolveHostOverlays,
  resolveKnowledgeProviders,
  useHostOverlays,
  useKnowledgeProviders,
} from './hostSlots';
import { registerAgentToolProvider } from './agentTools';
import { registerSelectionActionProvider } from './selectionActions';
import { PLIP_PLUGIN_API_VERSION } from './pluginContext';
import { registerReaderDrawerProvider } from '../../components/reader/readerDrawerSlot';
import { registerBookParser } from '../../lib/parsers/parserRegistry';
import { registerLanguagePack, registerPluginTranslations } from '../../lib/i18n';
import { getAllAnnotations, getAllBooks } from '../../lib/storage/db';
import type { Annotation } from '../../types/book';

export const HOST_SDK_VERSION = PLIP_PLUGIN_API_VERSION;

// Events & Slots
export { plipHostEvents as events } from './hostEvents';
export const slots = Object.freeze({
  registerSettingsSection,
  registerWorkspacePage,
  registerHostOverlay,
  registerKnowledgeProvider,
  registerReaderToolbarItem,
  registerReaderTheme,
  registerReaderBlockDecorator,
  registerHostCommand,
  registerReaderDrawerProvider,
  registerSelectionActionProvider,
  registerAgentToolProvider,
  registerBookParser,
  registerLanguagePack,
  registerPluginTranslations,
});
export {
  queryKnowledgeProviders,
  resolveHostOverlays,
  resolveKnowledgeProviders,
  useHostOverlays,
  useKnowledgeProviders,
};

// Plugin runtime context & types
export type { PlipPluginContext, PluginPermissionGrant } from './pluginContext';
export type {
  AgentPluginToolHost,
  AgentToolContribution,
  AgentToolMeta,
  AgentToolRiskLevel,
  ComposeAgentToolsResult,
} from './agentTools';
export type { ReaderDrawerContribution, ReaderDrawerSession } from '../../components/reader/readerDrawerSlot';
export type {
  HostCommandContribution,
  HostOverlayContext,
  HostOverlayContribution,
  KnowledgeProviderContribution,
  KnowledgeQuery,
  KnowledgeSnippet,
  KnowledgeSnippetKind,
  ReaderBlockDecoratorContribution,
  ReaderThemeContribution,
  ReaderToolbarContribution,
  SettingsSectionContribution,
  WorkspacePageContribution,
} from './hostSlots';
export type { PluginAiHints } from './sourceProtocol';

// i18n
export {
  formatDate,
  formatNumber,
  localizeLabel,
  localizePluginLabel,
  registerLanguagePack,
  registerPluginTranslations,
  translate,
  translatePlugin,
  useLanguageOptions,
  useLocale,
  type CountedMessage,
  type LanguagePackRegistration,
  type Locale,
  type Message,
  type PluginTranslationBundle,
} from '../../lib/i18n';
export { formatBookAuthor } from '../../lib/i18n/libraryLabels';

// Declarative UI spec parser & validator (pure TS)
export {
  MAX_UI_NODE_COUNT,
  MAX_UI_TREE_DEPTH,
  PLIP_UI_SPEC_VERSION,
  isSafePublicHttpsUrl,
  parsePlipUiSpec,
  type PlipUiAction,
  type PlipUiNode,
  type PlipUiParseResult,
  type PlipUiSpec,
} from './declarativeUi';

// Annotations, Storage, Utils, Native & Web link helpers
export {
  DEFAULT_AI_SETTINGS,
  READER_PAPER,
  READER_THEMES,
  type Annotation,
} from '../../types/book';
export { HIGHLIGHT_COLORS, HIGHLIGHT_STYLES } from '../../lib/annotations/highlightMarks';
export {
  formatNotesAsMarkdown,
  getAiSettings,
  getAllBooks,
  getAllChaptersForBook,
  getBookChapter,
  getBookTranslationPreferences,
  getDefaultTranslationPreferences,
  getTtsSettings,
  saveAnnotation,
  saveBookTranslationPreferences,
  searchAllBooksText,
} from '../../lib/storage/db';
export {
  downloadTextFile,
  formatCharCount,
  formatDuration,
  getLocalDateKey,
  uid,
} from '../../lib/utils';
export { chapterTitle } from '../../lib/utils/chapterTitles';
export {
  hasMacOverlayTitlebar,
  isTauriApp,
  saveNativeTextFile,
} from '../../lib/native/tauriBridge';
export { localizeNativeError } from '../../lib/native/localizedErrors';
export { triggerHaptic } from '../../lib/native/haptics';
export {
  handleExternalLinkClick,
  openExternalUrl,
} from '../../lib/web/siteLinks';

/**
 * Privacy-safe read-only helper for knowledge providers: returns annotations belonging
 * strictly to non-private books (`book.isPrivate !== true`), optionally scoped to `bookIds`.
 */
export async function getPublicAnnotationsForKnowledge(
  bookIds?: ReadonlyArray<string>,
): Promise<Array<{ annotation: Annotation; bookTitle: string }>> {
  if (bookIds && bookIds.length === 0) return [];
  const requestedBookIds = bookIds ? new Set(bookIds) : null;
  const [books, annotations] = await Promise.all([
    getAllBooks(),
    getAllAnnotations(),
  ]);
  const publicBookTitles = new Map<string, string>();
  for (const book of books) {
    if (book.isPrivate === true) continue;
    if (requestedBookIds && !requestedBookIds.has(book.id)) continue;
    publicBookTitles.set(book.id, book.title);
  }
  if (publicBookTitles.size === 0) return [];
  const results: Array<{ annotation: Annotation; bookTitle: string }> = [];
  for (const annotation of annotations) {
    const bookTitle = publicBookTitles.get(annotation.bookId);
    if (bookTitle === undefined) continue;
    results.push({ annotation, bookTitle });
  }
  return results;
}
