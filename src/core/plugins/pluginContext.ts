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
  registerHostOverlay,
  registerKnowledgeProvider,
  registerReaderBlockDecorator,
  registerReaderTheme,
  registerReaderToolbarItem,
  registerSettingsSection,
  registerWorkspacePage,
  type HostCommandContribution,
  type HostOverlayContribution,
  type KnowledgeProviderContribution,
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

export interface PluginPermissionGrant {
  readonly allowPrivate?: boolean;
  readonly capabilities?: ReadonlySet<string>;
}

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
  readonly sdkVersion: typeof PLIP_PLUGIN_API_VERSION;
  readonly pluginId: string;
  readonly canAccessPrivate: boolean;
  readonly hasCapability: (capability: string) => boolean;
  readonly events: ScopedHostEvents;
  readonly registerReaderDrawer: (
    load: ReaderDrawerProvider['load'],
    options?: { readonly panels?: ReaderDrawerProvider['panels'] },
  ) => () => void;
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
  readonly registerHostOverlay: (
    overlay: Omit<HostOverlayContribution, 'pluginId'>,
  ) => () => void;
  readonly registerKnowledgeProvider: (
    provider: Omit<KnowledgeProviderContribution, 'pluginId'>,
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
  options?: { eventBus?: HostEventBus; grant?: PluginPermissionGrant },
): PlipPluginContext {
  if (!pluginId) throw new Error('PluginContext requires a non-empty pluginId');
  const eventBus = options?.eventBus ?? plipHostEvents;
  const effectiveAllowPrivate = options?.grant?.allowPrivate === true;
  const grantedCapabilities = options?.grant?.capabilities
    ? new Set(options.grant.capabilities)
    : null;
  const disposers: Array<() => void> = [];
  let disposed = false;

  const assertCapability = (capability: string): void => {
    if (grantedCapabilities && !grantedCapabilities.has(capability)) {
      throw new Error(`Plugin "${pluginId}" is not granted capability "${capability}"`);
    }
  };

  const clampPrivacy = (requested?: 'all' | 'public-only'): 'all' | 'public-only' =>
    effectiveAllowPrivate && requested === 'all' ? 'all' : 'public-only';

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
      track(
        eventBus.on(event, handler, {
          allowPrivate: effectiveAllowPrivate && subscribeOptions?.allowPrivate === true,
        }),
      ),
    once: (event, handler, subscribeOptions) =>
      track(
        eventBus.once(event, handler, {
          allowPrivate: effectiveAllowPrivate && subscribeOptions?.allowPrivate === true,
        }),
      ),
  });

  const ctx: PlipPluginContext = {
    apiVersion: PLIP_PLUGIN_API_VERSION,
    sdkVersion: PLIP_PLUGIN_API_VERSION,
    pluginId,
    canAccessPrivate: effectiveAllowPrivate,
    hasCapability: (capability) => (grantedCapabilities ? grantedCapabilities.has(capability) : false),
    events,
    registerReaderDrawer: (load, drawerOptions) => {
      assertCapability('reader-drawer');
      return track(
        registerReaderDrawerProvider({
          pluginId,
          ...(drawerOptions?.panels ? { panels: [...drawerOptions.panels] } : {}),
          load,
        }),
      );
    },
    registerReaderToolbar: (item) =>
      track(
        registerReaderToolbarItem({
          ...item,
          pluginId,
          privacy: clampPrivacy(item.privacy),
        }),
      ),
    registerSelectionActions: (getActions) => {
      const guardedGetActions: SelectionActionProvider['getActions'] = effectiveAllowPrivate
        ? getActions
        : (context) => {
            if (context.isPrivate) return [];
            return getActions(context).map((action) =>
              action ? { ...action, privacy: 'public-only' as const } : action,
            );
          };
      return track(registerSelectionActionProvider({ pluginId, getActions: guardedGetActions }));
    },
    registerSettingsSection: (section) =>
      track(registerSettingsSection({ ...section, pluginId })),
    registerWorkspacePage: (page) =>
      track(
        registerWorkspacePage({
          ...page,
          pluginId,
          allowPrivate: effectiveAllowPrivate && page.allowPrivate === true,
        }),
      ),
    registerHostOverlay: (overlay) =>
      track(
        registerHostOverlay({
          ...overlay,
          pluginId,
          allowPrivate: effectiveAllowPrivate && overlay.allowPrivate === true,
        }),
      ),
    registerKnowledgeProvider: (provider) => {
      assertCapability('rag-knowledge');
      return track(
        registerKnowledgeProvider({
          ...provider,
          pluginId,
          privacy: clampPrivacy(provider.privacy),
        }),
      );
    },
    registerAgentTools: (load) => {
      assertCapability('agent-tools');
      const guardedLoad: AgentToolProvider['load'] = effectiveAllowPrivate
        ? load
        : async <TTool>() => {
            const loaded = await load<TTool>();
            return loaded.map((item) => ({
              ...item,
              privacy: 'public-only' as const,
            }));
          };
      return track(registerAgentToolProvider({ pluginId, load: guardedLoad }));
    },
    registerCommand: (command) =>
      track(
        registerHostCommand({
          ...command,
          pluginId,
          privacy: clampPrivacy(command.privacy),
        }),
      ),
    registerReaderTheme: (theme) =>
      track(registerReaderTheme({ ...theme, pluginId })),
    registerReaderBlockDecorator: (decorator) =>
      track(
        registerReaderBlockDecorator({
          ...decorator,
          pluginId,
          privacy: clampPrivacy(decorator.privacy),
        }),
      ),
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
