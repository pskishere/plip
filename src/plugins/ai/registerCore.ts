import { createElement, type ComponentProps, type ComponentType } from 'react';
import { loadAgentConversations } from '../../core/plugins/hostAiSdk';
import type { PlipPluginContext } from '../../core/plugins/hostSdk';
import type { BookMeta } from '../../types/book';
import type { PlipAgentDrawer } from './components/PlipAgentDrawer';
import { createConversationSearchToolProvider } from './conversationSearch';
import { registerAiTranslations, translate } from './i18n';
import {
  createReadingMemoryKnowledgeProvider,
  createReadingMemoryToolProvider,
  defaultReadingMemoryStore,
} from './readingMemory';
import { defaultLibraryWikiStore } from './wiki/wikiStore';
import {
  createLibraryWikiKnowledgeProvider,
  createLibraryWikiToolProvider,
} from './wiki/wikiTools';

export interface AiPluginRegistrationDeps {
  loadReaderDrawers: Parameters<PlipPluginContext['registerReaderDrawer']>[0];
  KnowledgeBaseSettingsComponent: ComponentType<{ books: BookMeta[] }>;
  AgentOverlayComponent?: ComponentType<ComponentProps<typeof PlipAgentDrawer>>;
}

/**
 * Shared runtime registration for the AI Assistant feature plugin, used by both
 * built-in lazy registration (`plugin.ts`) and standalone `.plipx` CJS
 * packaging (`packageEntry.tsx`) so slot metadata and props never drift.
 */
export function registerAiPluginCore(
  ctx: PlipPluginContext,
  {
    loadReaderDrawers,
    KnowledgeBaseSettingsComponent,
    AgentOverlayComponent,
  }: AiPluginRegistrationDeps,
): void {
  registerAiTranslations(ctx);
  ctx.registerReaderDrawer(loadReaderDrawers, { panels: ['ai'] });
  ctx.registerKnowledgeProvider(
    createReadingMemoryKnowledgeProvider(defaultReadingMemoryStore),
  );
  ctx.registerKnowledgeProvider(
    createLibraryWikiKnowledgeProvider(defaultLibraryWikiStore),
  );
  // `registerAgentToolProvider` keys by `pluginId`, so compose all AI plugin tool
  // providers into a single registration to avoid overwriting earlier tools.
  const readingMemoryToolProvider = createReadingMemoryToolProvider(defaultReadingMemoryStore);
  const libraryWikiToolProvider = createLibraryWikiToolProvider(defaultLibraryWikiStore);
  const conversationSearchToolProvider = createConversationSearchToolProvider(() =>
    loadAgentConversations(),
  );
  ctx.registerAgentTools(async <TTool>() => {
    const [memoryTools, wikiTools, conversationTools] = await Promise.all([
      readingMemoryToolProvider.load<TTool>(),
      libraryWikiToolProvider.load<TTool>(),
      conversationSearchToolProvider.load<TTool>(),
    ]);
    return [...memoryTools, ...wikiTools, ...conversationTools];
  });
  ctx.registerSettingsSection({
    id: 'ai.knowledge-base',
    page: 'library',
    order: 10,
    pluginName: 'AI 助手',
    render: (sectionCtx) => createElement(KnowledgeBaseSettingsComponent, { books: sectionCtx.books }),
  });
  if (AgentOverlayComponent) {
    ctx.registerHostOverlay({
      id: 'ai.agent-drawer',
      order: 10,
      pluginName: () => translate('AI 助手'),
      variant: (overlayCtx) => (overlayCtx.agentOverlay?.pageOpen ? 'page' : 'drawer'),
      when: (overlayCtx) => Boolean(overlayCtx.agentOverlay?.mounted),
      getResetKey: (overlayCtx) =>
        `${overlayCtx.activeTab}:${overlayCtx.agentOverlay?.open ? 'open' : 'closed'}`,
      onClose: (overlayCtx) => {
        if (overlayCtx.agentOverlay?.pageOpen) {
          overlayCtx.agentOverlay.onExitPage?.();
        } else {
          overlayCtx.agentOverlay?.onClose();
        }
      },
      renderFallback: (overlayCtx, failed) =>
        overlayCtx.agentOverlay?.renderFallback?.(failed) ?? null,
      render: (overlayCtx) => {
        const agent = overlayCtx.agentOverlay;
        if (!agent) return null;
        return createElement(AgentOverlayComponent, {
          open: agent.open,
          embeddedHost: agent.embeddedHost,
          onClose: agent.onClose,
          pageContext: agent.pageContext,
          launchPayload: agent.launchPayload,
          onConsumeLaunch: agent.onConsumeLaunch,
          books: agent.books,
          annotations: agent.annotations,
          dailyStats: agent.dailyStats,
          readerSettings: agent.readerSettings,
          aiSettings: agent.aiSettings,
          onOpenAiSettings: agent.onOpenAiSettings,
          onUpdateReaderSettings: agent.onUpdateReaderSettings,
          onOpenBook: agent.onOpenBook,
          onOpenWebUrl: agent.onOpenWebUrl,
          onStartListening: agent.onStartListening,
          onToggleAudioPlay: agent.onToggleAudioPlay,
          onSetAudioRate: agent.onSetAudioRate,
          onSetEdgeVoice: agent.onSetEdgeVoice,
          onSetAudioEngine: agent.onSetAudioEngine,
          onSetLocalVoice: agent.onSetLocalVoice,
          onSetSleepTimer: agent.onSetSleepTimer,
          onImportBook: agent.onImportBook,
          onImportWebArticle: agent.onImportWebArticle,
          onAnnotationsMutated: agent.onAnnotationsMutated,
          onToast: agent.onToast,
        });
      },
    });
  }
}
