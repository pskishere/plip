import { registerAgentToolProvider, type AgentToolProvider } from './agentTools';
import {
  plipHostEvents,
  type HostEventBus,
  type HostEventHandler,
  type HostEventName,
  type HostEventSubscribeOptions,
} from './hostEvents';
import {
  registerHostCommand,
  registerReaderBlockDecorator,
  registerReaderTheme,
  registerReaderToolbarItem,
  registerSettingsSection,
  registerWorkspacePage,
  type HostCommandContribution,
  type ReaderBlockDecoratorContribution,
  type ReaderThemeContribution,
  type ReaderToolbarContribution,
  type SettingsSectionContribution,
  type WorkspacePageContribution,
} from './hostSlots';
import {
  registerBookParser,
  type BookParserContribution,
} from '../../lib/parsers/parserRegistry';
import {
  registerLanguagePack,
  registerPluginTranslations,
  translatePlugin,
  type LanguagePackRegistration,
  type PluginTranslationBundle,
} from '../../lib/i18n';
import {
  registerSelectionActionProvider,
  type SelectionActionProvider,
} from './selectionActions';
import {
  registerReaderDrawerProvider,
  type ReaderDrawerProvider,
} from '../../components/reader/readerDrawerSlot';

export const PLIP_PLUGIN_API_VERSION = 1 as const;

export interface ScopedHostEvents {
  on: <K extends HostEventName>(
    event: K,
    handler: HostEventHandler<K>,
    options?: HostEventSubscribeOptions,
  ) => () => void;
  once: <K extends HostEventName>(
    event: K,
    handler: HostEventHandler<K>,
    options?: HostEventSubscribeOptions,
  ) => () => void;
}

/**
 * Versioned host activation context passed to every built-in and external feature plugin's
 * `activate(ctx)`. Every slot registration and event subscription is automatically tracked
 * and cleanly disposed in LIFO order when the plugin is disabled, updated, or uninstalled.
 */
export interface PlipPluginContext {
  readonly apiVersion: typeof PLIP_PLUGIN_API_VERSION;
  readonly pluginId: string;
  readonly events: ScopedHostEvents;
  readonly registerReaderDrawer: (load: ReaderDrawerProvider['load']) => () => void;
  readonly registerReaderToolbar: (
    item: Omit<ReaderToolbarContribution, 'pluginId'>,
  ) => () => void;
  readonly registerSelectionActions: (
    getActions: SelectionActionProvider['getActions'],
  ) => () => void;
  readonly registerSettingsSection: (
    section: Omit<SettingsSectionContribution, 'pluginId'>,
  ) => () => void;
  readonly registerWorkspacePage: (
    page: Omit<WorkspacePageContribution, 'pluginId'>,
  ) => () => void;
  readonly registerAgentTools: (load: AgentToolProvider['load']) => () => void;
  readonly registerCommand: (
    command: Omit<HostCommandContribution, 'pluginId'>,
  ) => () => void;
  readonly registerReaderTheme: (
    theme: Omit<ReaderThemeContribution, 'pluginId'>,
  ) => () => void;
  readonly registerReaderBlockDecorator: (
    decorator: Omit<ReaderBlockDecoratorContribution, 'pluginId'>,
  ) => () => void;
  readonly registerBookParser: (
    parser: Omit<BookParserContribution, 'pluginId'>,
  ) => () => void;
  readonly registerTranslations: (bundle: PluginTranslationBundle) => () => void;
  readonly registerLanguagePack: (pack: LanguagePackRegistration) => () => void;
  readonly t: (
    message: string,
    values?: Record<string, string | number | boolean | null | undefined>,
  ) => string;
  readonly onDispose: (cleanup: () => void) => () => void;
  readonly dispose: () => void;
}

export function createPluginContext(
  pluginId: string,
  options?: { eventBus?: HostEventBus },
): PlipPluginContext {
  if (!pluginId) throw new Error('PluginContext requires a non-empty pluginId');
  const eventBus = options?.eventBus ?? plipHostEvents;
  const disposers: Array<() => void> = [];
  let disposed = false;

  const track = (cleanup: () => void): (() => void) => {
    if (disposed) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup failures after disposal.
      }
      return () => {};
    }
    let active = true;
    const wrapped = () => {
      if (!active) return;
      active = false;
      const idx = disposers.indexOf(wrapped);
      if (idx >= 0) disposers.splice(idx, 1);
      cleanup();
    };
    disposers.push(wrapped);
    return wrapped;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop();
      if (!fn) continue;
      try {
        fn();
      } catch (error) {
        console.error(`[PluginContext:${pluginId}] dispose error:`, error);
      }
    }
  };

  const events: ScopedHostEvents = Object.freeze<ScopedHostEvents>({
    on: (event, handler, subscribeOptions) =>
      track(eventBus.on(event, handler, { allowPrivate: subscribeOptions?.allowPrivate === true })),
    once: (event, handler, subscribeOptions) =>
      track(eventBus.once(event, handler, { allowPrivate: subscribeOptions?.allowPrivate === true })),
  });

  const ctx: PlipPluginContext = {
    apiVersion: PLIP_PLUGIN_API_VERSION,
    pluginId,
    events,
    registerReaderDrawer: (load) =>
      track(registerReaderDrawerProvider({ pluginId, load })),
    registerReaderToolbar: (item) =>
      track(registerReaderToolbarItem({ ...item, pluginId })),
    registerSelectionActions: (getActions) =>
      track(registerSelectionActionProvider({ pluginId, getActions })),
    registerSettingsSection: (section) =>
      track(registerSettingsSection({ ...section, pluginId })),
    registerWorkspacePage: (page) =>
      track(registerWorkspacePage({ ...page, pluginId })),
    registerAgentTools: (load) =>
      track(registerAgentToolProvider({ pluginId, load })),
    registerCommand: (command) =>
      track(registerHostCommand({ ...command, pluginId })),
    registerReaderTheme: (theme) =>
      track(registerReaderTheme({ ...theme, pluginId })),
    registerReaderBlockDecorator: (decorator) =>
      track(registerReaderBlockDecorator({ ...decorator, pluginId })),
    registerBookParser: (parser) =>
      track(registerBookParser({ ...parser, pluginId })),
    registerTranslations: (bundle) =>
      track(registerPluginTranslations(pluginId, bundle)),
    registerLanguagePack: (pack) =>
      track(registerLanguagePack(pack)),
    t: (message, values) => translatePlugin(pluginId, message, values),
    onDispose: (cleanup) => track(cleanup),
    dispose,
  };
  return Object.freeze(ctx);
}
