import { createElement, lazy } from 'react';
import type { Message } from '../../lib/i18n';
import type { BuiltinPluginDefinition } from '../../core/plugins/builtinPlugins';
import { Bot } from '../../components/icons/IconfontIcons';
import { registerAiTranslations } from './i18n';

const AI_PLUGIN_ID = 'feature.ai';

const LazyKnowledgeBaseSettings = lazy(() =>
  import('./components/KnowledgeBaseSettings').then((module) => ({
    default: module.KnowledgeBaseSettings,
  })),
);

/**
 * `feature.ai` contribution manifest: AI tab / agent drawer, companion drawer,
 * command entry, and Knowledge Base settings section.
 * Private-book guards, key storage and the reading session stay in the host.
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
    registerAiTranslations(ctx);
    ctx.registerReaderDrawer(() =>
      import('./readerDrawers').then((module) => module.aiReaderDrawers),
    );
    ctx.registerSettingsSection({
      id: 'ai.knowledge-base',
      page: 'library',
      order: 10,
      pluginName: 'AI 助手',
      render: (sectionCtx) => createElement(LazyKnowledgeBaseSettings, { books: sectionCtx.books }),
    });
  },
};
