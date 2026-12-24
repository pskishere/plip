import type { Message } from '../../lib/i18n';
import type { BuiltinPluginDefinition } from '../../core/plugins/builtinPlugins';
import { registerReaderDrawerProvider } from '../../components/reader/readerDrawerSlot';
import { Bot } from '../../components/icons/IconfontIcons';

const AI_PLUGIN_ID = 'feature.ai';

/**
 * `feature.ai` contribution manifest: AI tab / agent drawer and command entry.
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
  activate: () =>
    registerReaderDrawerProvider({
      pluginId: AI_PLUGIN_ID,
      load: () => import('./readerDrawers').then((module) => module.aiReaderDrawers),
    }),
};
