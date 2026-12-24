import { translate } from '../i18n';
import { useCallback, useSyncExternalStore } from 'react';
import { sha256Hex } from '../bytes';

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
export const DEVICE_BUS_RECONNECTED_EVENT = 'plip:device-bus-reconnected';

/** How many book ids one removal notice carries. The bus body limit is 4 KiB. */
export const BOOK_REMOVAL_BATCH = 40;

const BOOK_ID_PATTERN = /^book_[A-Za-z0-9_-]{1,120}$/;

function cleanBookIds(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !BOOK_ID_PATTERN.test(id)) continue;
    if (ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

/**
 * Book ids on a `library.updated` notice. A notice that only says the library
 * changed has none. Ids that are not a shelf book are dropped, so the notice
 * cannot name a file path or a private key.
 */
export function removalBookIds(payload: unknown): string[] {
  const raw = payload && typeof payload === 'object' && 'bookIds' in payload
    ? (payload as { bookIds?: unknown }).bookIds
    : undefined;
  return cleanBookIds(raw, BOOK_REMOVAL_BATCH);
}

/** Split a delete into bus notices. Each notice is a list of book ids, nothing else. */
export function bookRemovalPayloads(ids: readonly unknown[]): { bookIds: string[] }[] {
  const clean = cleanBookIds(ids, 500);
  const payloads: { bookIds: string[] }[] = [];
  for (let index = 0; index < clean.length; index += BOOK_REMOVAL_BATCH) {
    payloads.push({ bookIds: clean.slice(index, index + BOOK_REMOVAL_BATCH) });
  }
  return payloads;
}

/** Tell other devices which books just left the shelf, before the snapshot sync. */
export function emitBookRemovals(ids: readonly unknown[]): void {
  for (const payload of bookRemovalPayloads(ids)) {
    void emitDeviceEvent('library.updated', payload);
  }
}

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
  return sha256Hex(normalized);
}

const DEVICE_NAME_STORAGE_KEY = 'plip_device_name_v1';

/** Names this app invented before it could read the phone model. */
const GENERATED_DEVICE_NAME = /^(?:我的设备|我的裝置|マイデバイス|My device) \d{2}$/;

export function isGeneratedDeviceName(name: string): boolean {
  const trimmed = name.trim();
  if (GENERATED_DEVICE_NAME.test(trimmed)) return true;
  return new RegExp(`^${translate('我的设备').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d{2}$`).test(trimmed);
}

/**
 * The phone model in an Android user agent, when the browser still sends one.
 *
 * "Pixel 9" and "SM-S928B" count. The frozen token "K" does not.
 */
export function phoneModelFromUserAgent(ua: string): string {
  const match = ua.match(/\bAndroid\s+[\d.]+;\s*([^;)]+)/i);
  if (!match) return '';
  const model = match[1].replace(/\s+Build\/.+$/i, '').trim();
  if (!model || model.length > 40) return '';
  if (/^(k|wv|mobile|linux|android)$/i.test(model)) return '';
  return model;
}

type ModelClientHints = {
  getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }>;
};

function clientHintModel(): Promise<string> {
  if (typeof navigator === 'undefined') return Promise.resolve('');
  const hints = (navigator as Navigator & { userAgentData?: ModelClientHints }).userAgentData;
  if (!hints?.getHighEntropyValues) return Promise.resolve('');
  return hints.getHighEntropyValues(['model'])
    .then((data) => {
      const model = typeof data?.model === 'string' ? data.model.trim() : '';
      if (!model || model.length > 40 || /^(k|wv)$/i.test(model)) return '';
      return model;
    })
    .catch(() => '');
}

function readStoredDeviceName(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(DEVICE_NAME_STORAGE_KEY)?.trim().slice(0, 40) ?? '';
  } catch {
    return '';
  }
}

function storeDeviceName(name: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DEVICE_NAME_STORAGE_KEY, name.slice(0, 40));
  } catch {
    // The name can still be announced for this session.
  }
}

/**
 * A name for this device, so the other devices can say who is online.
 *
 * A phone uses its model. Anything else keeps the name from the first launch,
 * so two computers of the same person stay apart.
 */
export function getOrCreateDeviceName(): string {
  const existing = readStoredDeviceName();
  const model = typeof navigator === 'undefined' ? '' : phoneModelFromUserAgent(navigator.userAgent);
  if (model && (!existing || isGeneratedDeviceName(existing))) {
    storeDeviceName(model);
    return model;
  }
  if (existing) return existing;
  const generated = `${translate('我的设备')} ${String(Math.floor(Math.random() * 90) + 10)}`;
  storeDeviceName(generated);
  return generated;
}

/**
 * Replace a generated name once the browser reveals the phone model.
 *
 * Returns whether the stored name changed, so presence can be sent again.
 */
export async function preferDeviceModelName(): Promise<boolean> {
  const model = await clientHintModel();
  if (!model) return false;
  const existing = readStoredDeviceName();
  const fromAgent = typeof navigator === 'undefined' ? '' : phoneModelFromUserAgent(navigator.userAgent);
  if (existing && existing !== model && !isGeneratedDeviceName(existing) && existing !== fromAgent) return false;
  if (existing === model) return false;
  storeDeviceName(model);
  return true;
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

function sameCapabilities(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function samePeers(a: readonly OnlinePeerDevice[], b: readonly OnlinePeerDevice[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i];
    const pb = b[i];
    if (
      pa.device !== pb.device ||
      pa.name !== pb.name ||
      pa.role !== pb.role ||
      pa.platform !== pb.platform ||
      !sameCapabilities(pa.capabilities, pb.capabilities)
    ) {
      return false;
    }
  }
  return true;
}

function sameJobProgress(
  prev: Readonly<Record<string, LiveJobProgress>>,
  next: ReadonlyMap<string, LiveJobProgress>,
): boolean {
  const prevKeys = Object.keys(prev);
  if (prevKeys.length !== next.size) return false;
  for (const id of prevKeys) {
    const a = prev[id];
    const b = next.get(id);
    if (!b || a.stage !== b.stage || a.progress !== b.progress || a.message !== b.message) {
      return false;
    }
  }
  return true;
}

function rebuildSnapshot(connected: boolean) {
  const now = Date.now();
  for (const [id, peer] of peersMap) {
    if (now - peer.lastSeenAt > PRESENCE_STALE_MS) peersMap.delete(id);
  }
  for (const [id, prog] of progressMap) {
    if (now - prog.updatedAt > JOB_PROGRESS_STALE_MS) progressMap.delete(id);
  }
  const peers = Array.from(peersMap.values());
  if (
    connected === snapshot.connected &&
    activeChannelId === snapshot.channelId &&
    samePeers(snapshot.peers, peers) &&
    sameJobProgress(snapshot.jobProgress, progressMap)
  ) {
    return;
  }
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

function getHasOnlineDesktopSnapshot(): boolean {
  return snapshot.hasOnlineDesktop;
}

/** Subscribes only to whether any desktop peer is online — avoids re-rendering on job progress ticks. */
export function useHasOnlineDesktop(): boolean {
  return useSyncExternalStore(
    subscribeDeviceBus,
    getHasOnlineDesktopSnapshot,
    getHasOnlineDesktopSnapshot,
  );
}

/** Subscribes only to a single job's live progress entry. */
export function useLiveJobProgress(jobId: string | null | undefined): LiveJobProgress | undefined {
  const getProgress = useCallback(
    () => (jobId ? snapshot.jobProgress[jobId] : undefined),
    [jobId],
  );
  return useSyncExternalStore(subscribeDeviceBus, getProgress, getProgress);
}

function upsertJobProgress(jobId: string, payload: Record<string, unknown>): boolean {
  const stage = typeof payload?.stage === 'string' ? payload.stage : 'running';
  const progress = typeof payload?.progress === 'number' ? Math.max(0, Math.min(1, payload.progress)) : 0;
  const message = typeof payload?.message === 'string' ? payload.message : undefined;
  const now = Date.now();
  const existing = progressMap.get(jobId);
  if (existing && existing.stage === stage && existing.progress === progress && existing.message === message) {
    existing.updatedAt = now;
    return false;
  }
  progressMap.set(jobId, {
    jobId,
    stage,
    progress,
    message,
    updatedAt: now,
  });
  return true;
}

function applyLocalJobProgressEvent(
  type: DeviceBusEventType,
  payload: Record<string, unknown>,
) {
  if (type === 'job.progress') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId && upsertJobProgress(jobId, payload)) {
      rebuildSnapshot(snapshot.connected);
    }
  } else if (type === 'job.completed' || type === 'job.failed' || type === 'job.cancelled') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId && progressMap.delete(jobId)) {
      rebuildSnapshot(snapshot.connected);
    }
  }
}

export async function emitDeviceEvent(
  type: DeviceBusEventType,
  payload: Record<string, unknown> = {},
): Promise<boolean> {
  // Mirror local progress/completion into this device's snapshot so desktop
  // trays and profile rows display smooth live progress even offline.
  applyLocalJobProgressEvent(type, payload);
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
    let changed = false;
    if (payload?.online === false) {
      changed = peersMap.delete(device);
    } else {
      const role = payload?.role === 'desktop' || payload?.role === 'mobile' || payload?.role === 'web'
        ? payload.role
        : 'web';
      const name = typeof payload?.name === 'string' ? payload.name : undefined;
      const platform = typeof payload?.platform === 'string' ? payload.platform : undefined;
      const capabilities = Array.isArray(payload?.capabilities)
        ? payload.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      const now = Date.now();
      const existing = peersMap.get(device);
      if (
        existing &&
        existing.name === name &&
        existing.role === role &&
        existing.platform === platform &&
        sameCapabilities(existing.capabilities, capabilities)
      ) {
        existing.lastSeenAt = now;
      } else {
        peersMap.set(device, {
          device,
          name,
          role,
          platform,
          capabilities,
          lastSeenAt: now,
        });
        changed = true;
      }
    }
    if (changed) rebuildSnapshot(snapshot.connected);
  } else if (type === 'job.progress') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId && upsertJobProgress(jobId, payload)) {
      rebuildSnapshot(snapshot.connected);
    }
  } else if (type === 'job.completed' || type === 'job.failed' || type === 'job.cancelled') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId && progressMap.delete(jobId)) {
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
  let hadDrop = false;

  es.onopen = () => {
    if (seq !== connectSeq || eventSource !== es) return;
    const reconnected = hadDrop;
    hadDrop = false;
    rebuildSnapshot(true);
    sendPresence(true);
    void preferDeviceModelName().then((changed) => {
      if (changed && seq === connectSeq) sendPresence(true);
    });
    if (reconnected && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(DEVICE_BUS_RECONNECTED_EVENT));
    }
  };

  es.onerror = () => {
    if (seq !== connectSeq || eventSource !== es) return;
    hadDrop = true;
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
