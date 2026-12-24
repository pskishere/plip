import { deferredTab } from '../../components/common/deferredTab';

/**
 * Public surface of the built-in AI plugin (`feature.ai`). The host imports only from
 * this entry; everything under `./components` is plugin-internal.
 */
export const [PlipAgentDrawer, agentTabFallback] = deferredTab(() =>
  import('./components/PlipAgentDrawer').then((module) => ({
    default: module.PlipAgentDrawer,
  })),
);

export { AiCompanionDrawer } from './components/AiCompanionDrawer';
export { KnowledgeBaseSettings } from './components/KnowledgeBaseSettings';
export type { ActivePageContext, AgentLaunchPayload } from './components/PlipAgentDrawer';
