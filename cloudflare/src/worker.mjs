// Cloudflare Workers entry point for Plip Control + Web Reader + Plugins.
// Runs 100% on Cloudflare Free Tier (Workers + Static Assets + D1 + SQLite Durable Objects).

import { createWorkerHandler } from './worker-core.mjs';

export { DeviceChannelDO } from './device-hub-do.mjs';

export default createWorkerHandler();
