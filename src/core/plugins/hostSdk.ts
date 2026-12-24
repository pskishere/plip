/**
 * Canonical versioned Host SDK (`@plip-host/sdk`, API v1) for Plip built-in and
 * external feature `.plipx` plugins.
 *
 * Uses static named re-exports so Vite/Rolldown tree-shakes unused symbols in Web &
 * App Store builds, while `scripts/build-feature-plugins.mjs` collapses every import
 * from this module into the single stable external specifier `@plip-host/sdk`.
 */
import {
  registerHostCommand,
  registerReaderBlockDecorator,
  registerReaderTheme,
  registerReaderToolbarItem,
  registerSettingsSection,
  registerWorkspacePage,
} from './hostSlots';
import { registerAgentToolProvider } from './agentTools';
import { registerSelectionActionProvider } from './selectionActions';
import { PLIP_PLUGIN_API_VERSION } from './pluginContext';
import { registerReaderDrawerProvider } from '../../components/reader/readerDrawerSlot';
import { registerBookParser } from '../../lib/parsers/parserRegistry';
import { registerLanguagePack, registerPluginTranslations } from '../../lib/i18n';

export const HOST_SDK_VERSION = PLIP_PLUGIN_API_VERSION;

// Events & Slots
export { plipHostEvents as events } from './hostEvents';
export const slots = Object.freeze({
  registerSettingsSection,
  registerWorkspacePage,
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

// Plugin runtime context & helpers
export { useBuiltinPlugins } from './builtinPluginsContext';
export type { PlipPluginContext } from './pluginContext';
export type { AgentPluginToolHost, AgentToolContribution } from './agentTools';
export type { ReaderDrawerContribution, ReaderDrawerSession } from '../../components/reader/readerDrawerSlot';
export type {
  HostCommandContribution,
  ReaderBlockDecoratorContribution,
  ReaderThemeContribution,
  ReaderToolbarContribution,
  SettingsSectionContribution,
  WorkspacePageContribution,
} from './hostSlots';

// i18n
export {
  formatDate,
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
  type Message,
  type PluginTranslationBundle,
} from '../../lib/i18n';
export { formatBookAuthor } from '../../lib/i18n/libraryLabels';

// UI primitives & tree-shakable icon exports
export {
  BookOpen,
  Check,
  Copy,
  Download,
  ExternalLink,
  Highlighter,
  Loader2,
  MessageSquare,
  Pencil,
  Search,
  Send,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from '../../components/icons/IconfontIcons';
export { BookCover } from '../../components/common/BookCover';
export { Drawer, DrawerCloseButton, DrawerHeader } from '../../components/common/Drawer';
export { MotionPresence } from '../../components/common/MotionPresence';
export {
  ReaderSlideDrawer,
  readerDrawerHeaderPadding,
} from '../../components/reader/ReaderSlideDrawer';
export { useExitTransition } from '../../hooks/useExitTransition';
export { useListTransition } from '../../hooks/useListTransition';

// Annotations, Storage, Utils & Native helpers
export { HIGHLIGHT_COLORS, HIGHLIGHT_STYLES } from '../../lib/annotations/highlightMarks';
export { formatNotesAsMarkdown } from '../../lib/storage/db';
export { downloadTextFile, uid } from '../../lib/utils';
export { chapterTitle } from '../../lib/utils/chapterTitles';
export { saveNativeTextFile } from '../../lib/native/tauriBridge';
export { triggerHaptic } from '../../lib/native/haptics';
