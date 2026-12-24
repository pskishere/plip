import { createElement } from 'react';
import type { PlipPluginContext } from '../../core/plugins/pluginContext';
import { aiReaderDrawers } from './readerDrawers';
import { registerAiTranslations } from './i18n';
import { PlipAgentDrawer } from './components/PlipAgentDrawer';
import { AiCompanionDrawer } from './components/AiCompanionDrawer';
import { KnowledgeBaseSettings } from './components/KnowledgeBaseSettings';

/**
 * Standalone `.plipx` entry for the AI Assistant feature plugin (`plip.ai`).
 * Uses static imports inside the bundle so the compiled CJS output stays free of `import()`.
 */
export function activate(ctx: PlipPluginContext): void {
  registerAiTranslations(ctx);
  ctx.registerReaderDrawer(async () => aiReaderDrawers);
  ctx.registerSettingsSection({
    id: 'ai.knowledge-base',
    page: 'library',
    order: 10,
    pluginName: 'AI 助手',
    render: (sectionCtx) => createElement(KnowledgeBaseSettings, { books: sectionCtx.books }),
  });
}

export { PlipAgentDrawer, AiCompanionDrawer, KnowledgeBaseSettings };
