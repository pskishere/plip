import type { PlipPluginContext } from '../../core/plugins/pluginContext';
import { aiReaderDrawers } from './readerDrawers';
import { registerAiPluginCore } from './registerCore';
import { PlipAgentDrawer } from './components/PlipAgentDrawer';
import { AiCompanionDrawer } from './components/AiCompanionDrawer';
import { KnowledgeBaseSettings } from './components/KnowledgeBaseSettings';

/**
 * Standalone `.plipx` entry for the AI Assistant feature plugin (`plip.ai`).
 * Uses static imports inside the bundle so the compiled CJS output stays free of `import()`.
 */
export function activate(ctx: PlipPluginContext): void {
  registerAiPluginCore(ctx, {
    loadReaderDrawers: async () => aiReaderDrawers,
    KnowledgeBaseSettingsComponent: KnowledgeBaseSettings,
    AgentOverlayComponent: PlipAgentDrawer,
  });
}

export { PlipAgentDrawer, AiCompanionDrawer, KnowledgeBaseSettings };
