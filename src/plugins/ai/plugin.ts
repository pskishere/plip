import { createElement, lazy } from 'react';
import { localizeLabel, translate, type Message } from '../../lib/i18n';
import type { BuiltinPluginDefinition } from '../../core/plugins/builtinPlugins';
import type { PlipPluginContext } from '../../core/plugins/pluginContext';
import { Bot } from '../../components/icons/IconfontIcons';

const AI_PLUGIN_ID = 'feature.ai';
const READING_MEMORY_PROVIDER_ID = 'ai.reading-memory';
const LIBRARY_WIKI_PROVIDER_ID = 'ai.library-wiki';

function createLazyAiRegistrations(ctx: PlipPluginContext) {
  let translationsLoaded = false;
  const ensureTranslations = async () => {
    if (translationsLoaded) return;
    translationsLoaded = true;
    const { registerAiTranslations } = await import('./i18n');
    registerAiTranslations(ctx);
  };

  const LazyKnowledgeBaseSettings = lazy(async () => {
    const [, mod] = await Promise.all([
      ensureTranslations(),
      import('./components/KnowledgeBaseSettings'),
    ]);
    return { default: mod.KnowledgeBaseSettings };
  });

  const LazyPlipAgentDrawer = lazy(async () => {
    const [, mod] = await Promise.all([
      ensureTranslations(),
      import('./components/PlipAgentDrawer'),
    ]);
    return { default: mod.PlipAgentDrawer };
  });

  return { ensureTranslations, LazyKnowledgeBaseSettings, LazyPlipAgentDrawer };
}

/**
 * `feature.ai` contribution manifest: AI tab / agent drawer, companion drawer,
 * command entry, and Knowledge Base settings section.
 *
 * All heavy runtime pieces (AI i18n bundle, readingMemory + Zod schemas,
 * reader drawers, and UI components) load lazily on first use so the initial
 * startup chunk stays lean on Web & App Store builds.
 */
export const aiPlugin: BuiltinPluginDefinition<Message, typeof Bot> = {
  id: AI_PLUGIN_ID,
  prefKey: 'ai',
  version: '1.0.0',
  author: 'Plip',
  capabilities: ['ai-assistant', 'reader-drawer', 'rag-knowledge'],
  name: 'AI 助手',
  description: 'AI 对话、阅读问书与上下文解读；关闭后隐藏相关入口并保留模型配置。',
  icon: Bot,
  nav: [{ id: 'agent', label: 'AI', icon: Bot, order: 30, priority: 'primary' }],
  commands: [
    {
      id: 'agent',
      label: 'AI',
      icon: Bot,
      order: 10,
      accent: true,
      target: { tab: 'agent', preferReaderDrawer: true },
    },
  ],
  activate: (ctx) => {
    const { ensureTranslations, LazyKnowledgeBaseSettings, LazyPlipAgentDrawer } =
      createLazyAiRegistrations(ctx);

    ctx.registerReaderDrawer(
      async () => {
        const [, mod] = await Promise.all([
          ensureTranslations(),
          import('./readerDrawers'),
        ]);
        return mod.aiReaderDrawers;
      },
      { panels: ['ai'] },
    );

    ctx.registerKnowledgeProvider({
      id: READING_MEMORY_PROVIDER_ID,
      label: () => localizeLabel('阅读记忆'),
      order: 15,
      privacy: 'public-only',
      search: async (query) => {
        const [, { createReadingMemoryKnowledgeProvider, defaultReadingMemoryStore }] = await Promise.all([
          ensureTranslations(),
          import('./readingMemory'),
        ]);
        return createReadingMemoryKnowledgeProvider(defaultReadingMemoryStore).search(query);
      },
    });

    ctx.registerKnowledgeProvider({
      id: LIBRARY_WIKI_PROVIDER_ID,
      label: () => localizeLabel('书库 Wiki'),
      order: 65,
      privacy: 'public-only',
      search: async (query) => {
        const [, { createLibraryWikiKnowledgeProvider }, { defaultLibraryWikiStore }] = await Promise.all([
          ensureTranslations(),
          import('./wiki/wikiTools'),
          import('./wiki/wikiStore'),
        ]);
        return createLibraryWikiKnowledgeProvider(defaultLibraryWikiStore).search(query);
      },
    });

    ctx.registerAgentTools(async <TTool>() => {
      const [
        ,
        { createReadingMemoryToolProvider, defaultReadingMemoryStore },
        { createLibraryWikiToolProvider },
        { defaultLibraryWikiStore },
        { createConversationSearchToolProvider },
        { loadAgentConversations },
      ] = await Promise.all([
        ensureTranslations(),
        import('./readingMemory'),
        import('./wiki/wikiTools'),
        import('./wiki/wikiStore'),
        import('./conversationSearch'),
        import('../../core/plugins/hostAiSdk'),
      ]);
      const [memoryTools, wikiTools, conversationTools] = await Promise.all([
        createReadingMemoryToolProvider(defaultReadingMemoryStore).load<TTool>(),
        createLibraryWikiToolProvider(defaultLibraryWikiStore).load<TTool>(),
        createConversationSearchToolProvider(() => loadAgentConversations()).load<TTool>(),
      ]);
      return [...memoryTools, ...wikiTools, ...conversationTools];
    });

    ctx.registerSettingsSection({
      id: 'ai.knowledge-base',
      page: 'library',
      order: 10,
      pluginName: 'AI 助手',
      render: (sectionCtx) => createElement(LazyKnowledgeBaseSettings, { books: sectionCtx.books }),
    });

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
        return createElement(LazyPlipAgentDrawer, {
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
  },
};
