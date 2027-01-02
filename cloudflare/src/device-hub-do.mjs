// Cloudflare Durable Object binding class extending the platform `DurableObject` base class.

import { DurableObject } from 'cloudflare:workers';
import {
  DeviceChannelCore,
  deviceCorsHeaders,
  isValidChannel,
  isValidDevice,
  validateDeviceEventPayload,
} from './device-hub-core.mjs';

export {
  deviceCorsHeaders,
  isValidChannel,
  isValidDevice,
  validateDeviceEventPayload,
};

export class DeviceChannelDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new DeviceChannelCore(ctx, env);
  }

  fetch(request) {
    return this.core.fetch(request);
  }

  webSocketMessage(ws, message) {
    return this.core.webSocketMessage(ws, message);
  }

  webSocketClose(ws) {
    return this.core.webSocketClose(ws);
  }

  webSocketError(ws) {
    return this.core.webSocketError(ws);
  }
}
