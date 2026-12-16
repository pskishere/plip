import { translate } from '../i18n';
import { useSyncExternalStore } from 'react';

export type DeviceBusEventType =
  | 'device.presence'
  | 'job.requested'
  | 'job.progress'
  | 'job.completed'
  | 'job.failed'
  | 'job.cancelled'
  | 'library.updated';

export type DeviceRole = 'desktop' | 'mobile' | 'web';

export interface DeviceBusEvent {
  type: DeviceBusEventType;
  device: string;
  ts: number;
  payload: Record<string, unknown>;
}

export interface OnlinePeerDevice {
  device: string;
  name?: string;
  role: DeviceRole;
  platform?: string;
  capabilities: string[];
  lastSeenAt: number;
}

export interface LiveJobProgress {
  jobId: string;
  stage: string;
  progress: number;
  message?: string;
  updatedAt: number;
}

export interface DeviceBusSnapshot {
  connected: boolean;
  channelId: string | null;
  peers: OnlinePeerDevice[];
  onlineDesktopCount: number;
  hasOnlineDesktop: boolean;
  jobProgress: Record<string, LiveJobProgress>;
}

export const DEVICE_BUS_EVENT = 'plip:device-event';

const DEVICE_ID_STORAGE_KEY = 'plip_device_id_v1';
const PRESENCE_INTERVAL_MS = 45_000;
const PRESENCE_STALE_MS = 110_000;
const JOB_PROGRESS_STALE_MS = 120_000;

export function resolveDeviceBusOrigin(): string {
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    if (host === 'plip.ycheung.cn') return window.location.origin;
  }
  return 'https://plip.ycheung.cn';
}

export async function deriveDeviceChannelId(
  provider: string,
  accountId: string,
  secret?: string | null,
): Promise<string> {
  const trimmedSecret = secret?.trim() ?? '';
  const normalized = trimmedSecret
    ? `plip-device-bus-v2:${provider.trim().toLowerCase()}:${accountId.trim().toLowerCase()}:${trimmedSecret}`
    : `plip-device-bus-v1:${provider.trim().toLowerCase()}:${accountId.trim().toLowerCase()}`;
  const data = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

const DEVICE_NAME_STORAGE_KEY = 'plip_device_name_v1';

/**
 * A name for this device, so the other devices can say who is online.
 *
 * The reader names a device the first time they use it, and the name is
 * kept with the device rather than with the account, so two phones of the
 * same person stay apart.
 */
export function getOrCreateDeviceName(): string {
  if (typeof window === 'undefined') return '';
  try {
    const existing = window.localStorage.getItem(DEVICE_NAME_STORAGE_KEY);
    if (existing && existing.trim()) return existing.trim().slice(0, 40);
    const generated = `${translate('我的设备')} ${String(Math.floor(Math.random() * 90) + 10)}`;
    window.localStorage.setItem(DEVICE_NAME_STORAGE_KEY, generated);
    return generated;
  } catch {
    return '';
  }
}

/** The name this device announces, with a fallback when it has none. */
export function activeDeviceName(): string {
  return getOrCreateDeviceName();
}

export function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return 'device_server';
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    const id = 'dev_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, id);
    return id;
  } catch {
    return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

interface BusConfig {
  provider: string;
  accountId: string;
  secret?: string | null;
  role: DeviceRole;
  platform: string;
  capabilities: string[];
  origin?: string;
}

let activeConfig: BusConfig | null = null;
let activeChannelId: string | null = null;
let activeDeviceId: string | null = null;
// Events raised while the channel is still being derived are replayed once it
// resolves, so a job announced right after connecting is never dropped.
const pendingEvents: { type: DeviceBusEventType; payload: Record<string, unknown> }[] = [];
const MAX_PENDING_EVENTS = 20;
let eventSource: EventSource | null = null;
let presenceTimer: number | null = null;
let pruneTimer: number | null = null;
let lifecycleCleanup: (() => void) | null = null;
let connectSeq = 0;

function shouldPauseWhenHidden(role: DeviceRole): boolean {
  // Desktop devices stay connected in the background so they can keep claiming
  // remote mobile compute jobs while minimized or in another desktop Space.
  return role !== 'desktop';
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

const peersMap = new Map<string, OnlinePeerDevice>();
const progressMap = new Map<string, LiveJobProgress>();
const listeners = new Set<() => void>();

let snapshot: DeviceBusSnapshot = {
  connected: false,
  channelId: null,
  peers: [],
  onlineDesktopCount: 0,
  hasOnlineDesktop: false,
  jobProgress: {},
};

function rebuildSnapshot(connected: boolean) {
  const now = Date.now();
  for (const [id, peer] of peersMap) {
    if (now - peer.lastSeenAt > PRESENCE_STALE_MS) peersMap.delete(id);
  }
  for (const [id, prog] of progressMap) {
    if (now - prog.updatedAt > JOB_PROGRESS_STALE_MS) progressMap.delete(id);
  }
  const peers = Array.from(peersMap.values());
  const onlineDesktopCount = peers.filter((p) => p.role === 'desktop').length;
  const jobProgress: Record<string, LiveJobProgress> = {};
  for (const [id, prog] of progressMap) {
    jobProgress[id] = prog;
  }
  snapshot = {
    connected,
    channelId: activeChannelId,
    peers,
    onlineDesktopCount,
    hasOnlineDesktop: onlineDesktopCount > 0,
    jobProgress,
  };
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // ignore subscriber failure
    }
  }
}

export function subscribeDeviceBus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getDeviceBusSnapshot(): DeviceBusSnapshot {
  return snapshot;
}

/**
 * How a device is named in the list of online devices.
 *
 * A reader recognises "iPhone" and "Mac" more readily than an id, so the
 * platform leads and the name they gave the device follows.
 */
export function peerDisplayName(peer: OnlinePeerDevice): string {
  const platform = peer.platform === 'ios'
    ? translate('iPhone')
    : peer.platform === 'android'
      ? translate('安卓手机')
      : peer.platform === 'macos'
        ? translate('Mac')
        : peer.platform === 'windows'
          ? translate('Windows 电脑')
          : peer.platform === 'mac' || peer.platform === 'ios-simulator'
            ? translate('模拟器')
            : peer.platform === 'desktop'
              ? translate('电脑')
              : translate('网页');
  if (peer.name && peer.name !== platform) return `${peer.name}（${platform}）`;
  return platform;
}

export function useDeviceBusState(): DeviceBusSnapshot {
  return useSyncExternalStore(subscribeDeviceBus, getDeviceBusSnapshot, getDeviceBusSnapshot);
}

export async function emitDeviceEvent(
  type: DeviceBusEventType,
  payload: Record<string, unknown> = {},
): Promise<boolean> {
  const channelId = activeChannelId;
  const deviceId = activeDeviceId;
  const config = activeConfig;
  if (!channelId || !deviceId || !config) {
    // The channel is derived asynchronously; keep the event until it resolves.
    if (config) {
      pendingEvents.push({ type, payload });
      if (pendingEvents.length > MAX_PENDING_EVENTS) pendingEvents.shift();
    }
    return false;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  const origin = config.origin || resolveDeviceBusOrigin();
  try {
    const res = await fetch(`${origin}/api/device-events/emit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: channelId,
        device: deviceId,
        type,
        payload,
      }),
      keepalive: type === 'device.presence' && payload.online === false,
    });
    return res.ok;
  } catch {
    return false;
  }
}

function sendPresence(online = true) {
  if (!activeConfig) return;
  void emitDeviceEvent('device.presence', {
    online,
    role: activeConfig.role,
    platform: activeConfig.platform,
    name: activeDeviceName(),
    capabilities: activeConfig.capabilities,
  });
}

function handleIncomingEvent(event: DeviceBusEvent) {
  if (!event || typeof event !== 'object') return;
  const { type, device, payload } = event;
  if (device === activeDeviceId) return;

  if (type === 'device.presence') {
    if (payload?.online === false) {
      peersMap.delete(device);
    } else {
      const role = payload?.role === 'desktop' || payload?.role === 'mobile' || payload?.role === 'web'
        ? payload.role
        : 'web';
      const capabilities = Array.isArray(payload?.capabilities)
        ? payload.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      peersMap.set(device, {
        device,
        name: typeof payload?.name === 'string' ? payload.name : undefined,
        role,
        platform: typeof payload?.platform === 'string' ? payload.platform : undefined,
        capabilities,
        lastSeenAt: Date.now(),
      });
    }
    rebuildSnapshot(snapshot.connected);
  } else if (type === 'job.progress') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId) {
      progressMap.set(jobId, {
        jobId,
        stage: typeof payload?.stage === 'string' ? payload.stage : 'running',
        progress: typeof payload?.progress === 'number' ? Math.max(0, Math.min(1, payload.progress)) : 0,
        message: typeof payload?.message === 'string' ? payload.message : undefined,
        updatedAt: Date.now(),
      });
      rebuildSnapshot(snapshot.connected);
    }
  } else if (type === 'job.completed' || type === 'job.failed' || type === 'job.cancelled') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId) {
      progressMap.delete(jobId);
      rebuildSnapshot(snapshot.connected);
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<DeviceBusEvent>(DEVICE_BUS_EVENT, { detail: event }));
  }
}

function teardownTransport(sendOffline: boolean) {
  if (sendOffline && activeChannelId && activeDeviceId && activeConfig) {
    sendPresence(false);
  }
  if (presenceTimer != null) {
    window.clearInterval(presenceTimer);
    presenceTimer = null;
  }
  if (pruneTimer != null) {
    window.clearInterval(pruneTimer);
    pruneTimer = null;
  }
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      // ignore
    }
    eventSource = null;
  }
}

function openTransport(seq: number) {
  if (seq !== connectSeq) return;
  const config = activeConfig;
  const channelId = activeChannelId;
  const deviceId = activeDeviceId;
  if (!config || !channelId || !deviceId) return;
  if (isNavigatorOffline()) {
    teardownTransport(false);
    rebuildSnapshot(false);
    return;
  }
  if (shouldPauseWhenHidden(config.role) && isDocumentHidden()) {
    teardownTransport(false);
    rebuildSnapshot(false);
    return;
  }
  if (eventSource) return;

  const origin = config.origin || resolveDeviceBusOrigin();
  const url = `${origin}/api/device-events/stream?channel=${encodeURIComponent(channelId)}&device=${encodeURIComponent(deviceId)}`;
  const es = new EventSource(url);
  eventSource = es;

  es.onopen = () => {
    if (seq !== connectSeq || eventSource !== es) return;
    rebuildSnapshot(true);
    sendPresence(true);
  };

  es.onerror = () => {
    if (seq !== connectSeq || eventSource !== es) return;
    rebuildSnapshot(false);
  };

  es.addEventListener('plip', (ev) => {
    if (seq !== connectSeq || eventSource !== es) return;
    try {
      const parsed = JSON.parse((ev as MessageEvent).data) as DeviceBusEvent;
      handleIncomingEvent(parsed);
    } catch {
      // ignore malformed event
    }
  });

  presenceTimer = window.setInterval(() => {
    if (seq !== connectSeq) return;
    if (shouldPauseWhenHidden(config.role) && isDocumentHidden()) return;
    sendPresence(true);
  }, PRESENCE_INTERVAL_MS);

  pruneTimer = window.setInterval(() => {
    if (seq !== connectSeq) return;
    rebuildSnapshot(snapshot.connected);
  }, 30_000);
}

function attachLifecycleListeners(seq: number, role: DeviceRole) {
  lifecycleCleanup?.();
  const pauseForBackground = () => {
    if (seq !== connectSeq) return;
    if (!shouldPauseWhenHidden(role)) return;
    teardownTransport(true);
    rebuildSnapshot(false);
  };
  const resumeIfActive = () => {
    if (seq !== connectSeq) return;
    if (shouldPauseWhenHidden(role) && isDocumentHidden()) return;
    openTransport(seq);
  };
  const onVisibilityChange = () => {
    if (isDocumentHidden()) pauseForBackground();
    else resumeIfActive();
  };
  const onOffline = () => {
    if (seq !== connectSeq) return;
    teardownTransport(false);
    rebuildSnapshot(false);
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  window.addEventListener('pagehide', pauseForBackground);
  window.addEventListener('pageshow', resumeIfActive);
  window.addEventListener('online', resumeIfActive);
  window.addEventListener('offline', onOffline);

  lifecycleCleanup = () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    window.removeEventListener('pagehide', pauseForBackground);
    window.removeEventListener('pageshow', resumeIfActive);
    window.removeEventListener('online', resumeIfActive);
    window.removeEventListener('offline', onOffline);
  };
}

export function stopDeviceEventBus() {
  connectSeq += 1;
  lifecycleCleanup?.();
  lifecycleCleanup = null;
  teardownTransport(true);
  activeConfig = null;
  activeChannelId = null;
  pendingEvents.length = 0;
  peersMap.clear();
  progressMap.clear();
  rebuildSnapshot(false);
}

export function startDeviceEventBus(config: BusConfig): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined' || !crypto?.subtle) {
    return () => {};
  }
  const sameConfig =
    activeConfig &&
    activeConfig.provider === config.provider &&
    activeConfig.accountId === config.accountId &&
    (activeConfig.secret ?? null) === (config.secret ?? null) &&
    activeConfig.role === config.role &&
    activeConfig.platform === config.platform &&
    activeConfig.origin === config.origin;
  if (sameConfig && (eventSource || lifecycleCleanup)) {
    return stopDeviceEventBus;
  }

  stopDeviceEventBus();
  activeConfig = config;
  activeDeviceId = getOrCreateDeviceId();
  const seq = ++connectSeq;

  void deriveDeviceChannelId(config.provider, config.accountId, config.secret)
    .then((channelId) => {
      if (seq !== connectSeq) return;
      activeChannelId = channelId;
      attachLifecycleListeners(seq, config.role);
      openTransport(seq);
      const queued = pendingEvents.splice(0, pendingEvents.length);
      for (const event of queued) {
        void emitDeviceEvent(event.type, event.payload);
      }
    })
    .catch(() => {
      if (seq === connectSeq) rebuildSnapshot(false);
    });

  return stopDeviceEventBus;
}
