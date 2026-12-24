import { deferredTab } from '../../components/common/deferredTab';

export const [PlipAgentDrawer, agentTabFallback] = deferredTab(() =>
  import('../../components/agent/PlipAgentDrawer').then((module) => ({
    default: module.PlipAgentDrawer,
  })),
);
