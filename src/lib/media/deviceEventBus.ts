import { translate } from '../i18n';
import { useCallback, useSyncExternalStore } from 'react';
import { sha256Hex } from '../bytes';

type DeviceBusEventType =
  | 'device.presence'
  | 'job.requested'
  | 'job.progress'
  | 'job.completed'
  | 'job.failed'
  | 'job.cancelled'
  | 'library.updated'
  | 'translate.request'
  | 'translate.response'
  | 'tts.request'
  | 'tts.response';

type DeviceRole = 'desktop' | 'mobile' | 'web';

export interface DeviceBusEvent {
  type: DeviceBusEventType;
  device: string;
  ts: number;
  payload: Record<string, unknown>;
}

interface PresenceLanEncrypted {
  iv: string;
  ct: string;
}

export type PeerReadyModel = 'hy_mt' | 'llm' | 'local_mt' | 'tts_fp32' | 'tts_qwen3';

export interface PeerComputeMetrics {
  /** Total system RAM in GiB (rounded to 0.1). */
  totalRamGb?: number;
  /** Currently available RAM in GiB (rounded to 0.1). */
  availRamGb?: number;
  /** Logical CPU cores. */
  cpuCores?: number;
  /** Normalized CPU load in [0, 2] (0 = idle, 1 = 100% busy, >1 = saturated). */
  cpuLoad?: number;
  /** Active Plip compute workloads running on this desktop. */
  activeWorkloads: number;
  /** Whether hardware GPU acceleration (e.g. Apple Silicon Metal) is available. */
  gpuAccel?: boolean;
  /** Ready translation/speech models on this desktop. */
  readyModels?: PeerReadyModel[];
}

export interface OnlinePeerDevice {
  device: string;
  name?: string;
  role: DeviceRole;
  platform?: string;
  capabilities: string[];
  lanEncrypted?: PresenceLanEncrypted;
  compute?: PeerComputeMetrics;
  lastSeenAt: number;
}

export interface LiveJobProgress {
  jobId: string;
  stage: string;
  progress: number;
  message?: string;
  bookId?: string;
  packId?: string;
  language?: string | null;
  availableChapters?: string;
  completedChapters?: number;
  totalChapters?: number;
  totalBytes?: number;
  fromSelf?: boolean;
  updatedAt: number;
}

interface DeviceBusSnapshot {
  connected: boolean;
  channelId: string | null;
  peers: OnlinePeerDevice[];
  onlineDesktopCount: number;
  hasOnlineDesktop: boolean;
  hasLiveTranslationDesktop: boolean;
  hasLiveTtsDesktop: boolean;
  jobProgress: Record<string, LiveJobProgress>;
}

export const DEVICE_BUS_EVENT = 'plip:device-event';
export const DEVICE_BUS_RECONNECTED_EVENT = 'plip:device-bus-reconnected';

/** How many book ids one removal notice carries. The bus body limit is 4 KiB. */
const BOOK_REMOVAL_BATCH = 40;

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
function bookRemovalPayloads(ids: readonly unknown[]): { bookIds: string[] }[] {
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
const WS_PING_INTERVAL_MS = 25_000;
const WS_PONG_TIMEOUT_MS = 10_000;
const MAX_LAN_ENCRYPTED_FIELD_CHARS = 1024;

/** Parse a positive monotonic SSE event id (from `MessageEvent.lastEventId` or `id:` lines). */
function parseSseEventId(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,15}$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

const VALID_READY_MODELS = new Set<PeerReadyModel>([
  'hy_mt',
  'llm',
  'local_mt',
  'tts_fp32',
  'tts_qwen3',
]);

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function quantizeCpuLoad(value: number): number {
  const clamped = Math.max(0, Math.min(2, value));
  return Math.round(clamped * 20) / 20;
}

/** Validate compact hardware & workload metrics carried on desktop `device.presence`. */
function parsePresenceCompute(raw: unknown): PeerComputeMetrics | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const activeWorkloads =
    typeof obj.activeWorkloads === 'number' && Number.isFinite(obj.activeWorkloads) && obj.activeWorkloads >= 0
      ? Math.min(99, Math.floor(obj.activeWorkloads))
      : 0;
  const totalRamGb =
    typeof obj.totalRamGb === 'number' && Number.isFinite(obj.totalRamGb) && obj.totalRamGb > 0 && obj.totalRamGb <= 4096
      ? roundOneDecimal(obj.totalRamGb)
      : undefined;
  const availRamGb =
    typeof obj.availRamGb === 'number' && Number.isFinite(obj.availRamGb) && obj.availRamGb >= 0 && obj.availRamGb <= 4096
      ? roundOneDecimal(obj.availRamGb)
      : undefined;
  const cpuCores =
    typeof obj.cpuCores === 'number' && Number.isFinite(obj.cpuCores) && obj.cpuCores >= 1 && obj.cpuCores <= 512
      ? Math.floor(obj.cpuCores)
      : undefined;
  const cpuLoad =
    typeof obj.cpuLoad === 'number' && Number.isFinite(obj.cpuLoad) && obj.cpuLoad >= 0
      ? quantizeCpuLoad(obj.cpuLoad)
      : undefined;
  const gpuAccel = typeof obj.gpuAccel === 'boolean' ? obj.gpuAccel : undefined;
  let readyModels: PeerReadyModel[] | undefined;
  if (Array.isArray(obj.readyModels)) {
    const deduped = Array.from(
      new Set(
        obj.readyModels.filter(
          (item): item is PeerReadyModel =>
            typeof item === 'string' && VALID_READY_MODELS.has(item as PeerReadyModel),
        ),
      ),
    ).sort();
    readyModels = deduped;
  }
  const hasAnyField =
    totalRamGb !== undefined
    || availRamGb !== undefined
    || cpuCores !== undefined
    || cpuLoad !== undefined
    || gpuAccel !== undefined
    || readyModels !== undefined
    || typeof obj.activeWorkloads === 'number';
  if (!hasAnyField) return undefined;
  return {
    ...(totalRamGb !== undefined ? { totalRamGb } : {}),
    ...(availRamGb !== undefined ? { availRamGb } : {}),
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(cpuLoad !== undefined ? { cpuLoad } : {}),
    activeWorkloads,
    ...(gpuAccel !== undefined ? { gpuAccel } : {}),
    ...(readyModels !== undefined ? { readyModels } : {}),
  };
}

/** Validate an encrypted LAN endpoint envelope carried on `device.presence`. */
function parsePresenceLanEncrypted(raw: unknown): PresenceLanEncrypted | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as { iv?: unknown; ct?: unknown };
  if (
    typeof obj.iv !== 'string' ||
    typeof obj.ct !== 'string' ||
    obj.iv.length === 0 ||
    obj.iv.length > MAX_LAN_ENCRYPTED_FIELD_CHARS ||
    obj.ct.length === 0 ||
    obj.ct.length > MAX_LAN_ENCRYPTED_FIELD_CHARS
  ) {
    return undefined;
  }
  return { iv: obj.iv, ct: obj.ct };
}

/** Build the SSE stream URL, attaching `lastEventId` on reconnects when available. */
function buildDeviceEventStreamUrl(
  origin: string,
  channelId: string,
  deviceId: string,
  sinceEventId = 0,
): string {
  const wsHint = typeof WebSocket !== 'undefined' ? '&accept=ws' : '';
  const base = `${origin}/api/device-events/stream?channel=${encodeURIComponent(channelId)}&device=${encodeURIComponent(deviceId)}${wsHint}`;
  const cleanId = parseSseEventId(sinceEventId);
  return cleanId > 0 ? `${base}&lastEventId=${cleanId}` : base;
}

function buildDeviceEventWsUrl(
  origin: string,
  channelId: string,
  deviceId: string,
  sinceEventId = 0,
  path = '/api/device-events/ws',
): string {
  const wsOrigin = origin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const base = `${wsOrigin}${path}?channel=${encodeURIComponent(channelId)}&device=${encodeURIComponent(deviceId)}`;
  const cleanId = parseSseEventId(sinceEventId);
  return cleanId > 0 ? `${base}&lastEventId=${cleanId}` : base;
}

function resolveDeviceBusOrigin(): string {
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    if (
      host === 'plip.ycheung.cn' ||
      (window.location.protocol === 'https:' &&
        host !== 'tauri.localhost' &&
        window.location.pathname.startsWith('/app'))
    ) {
      return window.location.origin;
    }
  }
  return 'https://plip.ycheung.cn';
}

async function deriveDeviceChannelId(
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

/** Legacy random names this app invented before reading the real hardware/OS name. */
const GENERATED_DEVICE_NAME =
  /^(?:我的设备|移动设备|桌面设备|我的裝置|行動裝置|桌面裝置|マイデバイス|My device) \d{2}$/i;

function isGeneratedDeviceName(name: string): boolean {
  const trimmed = name.trim();
  if (GENERATED_DEVICE_NAME.test(trimmed)) return true;
  return new RegExp(`^${translate('我的设备').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d{2}$`, 'i').test(trimmed);
}

function cleanHardwareDeviceName(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  let name = raw.replace(/\s+/g, ' ').trim();
  if (name.toLowerCase().endsWith('.local')) {
    name = name.slice(0, -6).trim();
  }
  if (!name || isGeneratedDeviceName(name)) return '';
  if (/^(?:localhost|unknown|k|wv|mobile|linux|android)$/i.test(name)) return '';
  return name.slice(0, 40).trim();
}

function readAndroidNativeDeviceName(): string {
  if (typeof window === 'undefined') return '';
  try {
    const bridge = (window as Window & {
      __plipMobileNative?: { getDeviceName?: () => string };
    }).__plipMobileNative;
    return cleanHardwareDeviceName(bridge?.getDeviceName?.());
  } catch {
    return '';
  }
}

/**
 * The phone model in an Android user agent, when the browser still sends one.
 *
 * "Pixel 9" and "SM-S928B" count. The frozen token "K" does not.
 */
function phoneModelFromUserAgent(ua: string): string {
  const match = ua.match(/\bAndroid\s+[\d.]+;\s*([^;)]+)/i);
  if (!match) return '';
  return cleanHardwareDeviceName(match[1].replace(/\s+Build\/.+$/i, ''));
}

type ModelClientHints = {
  getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }>;
};

function clientHintModel(): Promise<string> {
  if (typeof navigator === 'undefined') return Promise.resolve('');
  const hints = (navigator as Navigator & { userAgentData?: ModelClientHints }).userAgentData;
  if (!hints?.getHighEntropyValues) return Promise.resolve('');
  return hints.getHighEntropyValues(['model'])
    .then((data) => cleanHardwareDeviceName(data?.model))
    .catch(() => '');
}

async function readNativeHardwareDeviceName(): Promise<string> {
  const androidBridge = readAndroidNativeDeviceName();
  if (androidBridge) return androidBridge;
  try {
    const { getNativeDeviceResourceSnapshot, isTauriApp } = await import('../native/tauriBridge');
    if (isTauriApp()) {
      const snap = await getNativeDeviceResourceSnapshot();
      const nativeName = cleanHardwareDeviceName(snap?.deviceName);
      if (nativeName) return nativeName;
    }
  } catch {
    // Fall through to browser hints.
  }
  const hinted = await clientHintModel();
  if (hinted) return hinted;
  return typeof navigator === 'undefined' ? '' : phoneModelFromUserAgent(navigator.userAgent);
}

function readStoredDeviceName(): string {
  if (typeof window === 'undefined') return '';
  try {
    const raw = window.localStorage.getItem(DEVICE_NAME_STORAGE_KEY);
    const cleaned = cleanHardwareDeviceName(raw);
    if (raw && !cleaned) {
      window.localStorage.removeItem(DEVICE_NAME_STORAGE_KEY);
    }
    return cleaned;
  } catch {
    return '';
  }
}

function storeDeviceName(name: string): void {
  if (typeof window === 'undefined') return;
  const cleaned = cleanHardwareDeviceName(name);
  if (!cleaned) return;
  try {
    window.localStorage.setItem(DEVICE_NAME_STORAGE_KEY, cleaned);
  } catch {
    // The name can still be announced for this session.
  }
}

/**
 * Hardware/OS name for this device, so other devices can show who is online.
 * Never invents random suffixes — when no hardware name is available yet (e.g.
 * plain browser), returns empty so receivers display the clean platform label.
 */
function getOrCreateDeviceName(): string {
  const androidBridge = readAndroidNativeDeviceName();
  if (androidBridge) {
    storeDeviceName(androidBridge);
    return androidBridge;
  }
  const existing = readStoredDeviceName();
  if (existing) return existing;
  const model = typeof navigator === 'undefined' ? '' : phoneModelFromUserAgent(navigator.userAgent);
  if (model) {
    storeDeviceName(model);
    return model;
  }
  return '';
}

/**
 * Resolve the real hardware / OS-assigned device name asynchronously (via native
 * Tauri bridge on macOS/Windows/iOS/Android/Linux or browser client hints).
 *
 * Returns whether the stored name changed, so presence can be announced again.
 */
async function preferDeviceModelName(): Promise<boolean> {
  const hardwareName = await readNativeHardwareDeviceName();
  if (!hardwareName) return false;
  const existing = readStoredDeviceName();
  if (existing === hardwareName) return false;
  storeDeviceName(hardwareName);
  return true;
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
let webSocket: WebSocket | null = null;
const wsCapableOrigins = new Map<string, string>(); // origin -> ws pathname
let presenceTimer: number | null = null;
let pruneTimer: number | null = null;
let wsPingTimer: number | null = null;
let wsPongTimer: number | null = null;
let wsLastActivityAt = 0;
let lifecycleCleanup: (() => void) | null = null;
let nativeKeepaliveCleanup: (() => void) | null = null;
let connectSeq = 0;
let hasOpenedTransport = false;
let lastPresenceSentAt = 0;
let lastEventId = 0;
let localPresenceLanEncrypted: PresenceLanEncrypted | null = null;
let localPresenceComputeBase: Omit<PeerComputeMetrics, 'activeWorkloads'> | null = null;
const localWorkloadCounts = new Map<string, number>();
let computePresenceDebounceTimer: number | null = null;

export function shouldPauseDeviceBusWhenHidden(
  _config: Pick<BusConfig, 'role' | 'platform'>,
): boolean {
  // Desktop, native mobile, and web clients all stay connected when hidden
  // (minimized / switched tab / backgrounded) so devices remain online and can
  // keep calling desktop models without dropping out. Only genuine tab unload
  // (`pagehide` with `!persisted`) tears down a web session.
  return false;
}

function shouldPauseWhenHidden(config: Pick<BusConfig, 'role' | 'platform'>): boolean {
  return shouldPauseDeviceBusWhenHidden(config);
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
  hasLiveTranslationDesktop: false,
  hasLiveTtsDesktop: false,
  jobProgress: {},
};

function sameCapabilities(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameLanEncrypted(
  a: PresenceLanEncrypted | undefined,
  b: PresenceLanEncrypted | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.iv === b.iv && a.ct === b.ct;
}

function sameCompute(
  a: PeerComputeMetrics | undefined,
  b: PeerComputeMetrics | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.activeWorkloads !== b.activeWorkloads ||
    a.totalRamGb !== b.totalRamGb ||
    a.availRamGb !== b.availRamGb ||
    a.cpuCores !== b.cpuCores ||
    a.cpuLoad !== b.cpuLoad ||
    a.gpuAccel !== b.gpuAccel
  ) {
    return false;
  }
  const ma = a.readyModels;
  const mb = b.readyModels;
  if (ma === mb) return true;
  if (!ma || !mb || ma.length !== mb.length) return false;
  for (let i = 0; i < ma.length; i += 1) {
    if (ma[i] !== mb[i]) return false;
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
      !sameCapabilities(pa.capabilities, pb.capabilities) ||
      !sameLanEncrypted(pa.lanEncrypted, pb.lanEncrypted) ||
      !sameCompute(pa.compute, pb.compute)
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
  const hasLiveTranslationDesktop = peers.some(
    (p) => p.role === 'desktop' && p.capabilities.includes('live_translation'),
  );
  const hasLiveTtsDesktop = peers.some(
    (p) => p.role === 'desktop' && p.capabilities.includes('live_tts'),
  );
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
    hasLiveTranslationDesktop,
    hasLiveTtsDesktop,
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

/** Shared channel secret currently in use, for end-to-end encrypted peer RPC. */
export function getActiveDeviceBusSecret(): string | null {
  return activeConfig?.secret?.trim() || null;
}

/** Whether a device event bus session is currently active and online. */
export function isDeviceBusActive(): boolean {
  return Boolean(activeConfig && !isNavigatorOffline());
}

/**
 * Ensure the device bus transport is connected before issuing a live desktop
 * model request. Resolves immediately when already connected; otherwise wakes
 * any reconnecting transport and waits up to `timeoutMs`.
 */
export function ensureDeviceBusConnected(
  timeoutMs = 3_500,
  signal?: AbortSignal,
): Promise<boolean> {
  if (snapshot.connected) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  if (!activeConfig || isNavigatorOffline()) return Promise.resolve(false);
  if (typeof window === 'undefined') return Promise.resolve(false);

  const seq = connectSeq;
  if (activeChannelId && !isTransportOpenOrConnecting()) {
    clearReconnectTimer();
    openTransport(seq);
  }
  if (snapshot.connected) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const unsubscribe = subscribeDeviceBus(() => {
      if (seq !== connectSeq) {
        finish(false);
        return;
      }
      if (snapshot.connected) finish(true);
    });
    const timer = window.setTimeout(() => finish(snapshot.connected), Math.max(0, timeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (snapshot.connected) finish(true);
  });
}

/**
 * Attach or clear this device's encrypted LAN endpoint blob on outgoing
 * `device.presence` announcements. Re-announces immediately when connected.
 */
export function setLocalPresenceLanEncrypted(
  lanEncrypted: PresenceLanEncrypted | null,
): void {
  const normalized = lanEncrypted ? (parsePresenceLanEncrypted(lanEncrypted) ?? null) : null;
  if (sameLanEncrypted(localPresenceLanEncrypted ?? undefined, normalized ?? undefined)) {
    return;
  }
  localPresenceLanEncrypted = normalized;
  if (activeConfig && activeChannelId && snapshot.connected && !isNavigatorOffline()) {
    sendPresence(true);
  }
}

function totalLocalWorkloadCount(): number {
  let total = 0;
  for (const count of localWorkloadCounts.values()) {
    if (count > 0) total += count;
  }
  return Math.min(99, total);
}

/** Return this desktop's currently published hardware & workload metrics. */
export function getLocalPresenceCompute(): PeerComputeMetrics | null {
  const activeWorkloads = totalLocalWorkloadCount();
  if (!localPresenceComputeBase && activeWorkloads === 0) return null;
  return {
    ...(localPresenceComputeBase ?? {}),
    activeWorkloads,
  };
}

function scheduleComputePresenceAnnouncement(delayMs = 1_200): void {
  if (typeof window === 'undefined') return;
  if (!activeConfig || activeConfig.role !== 'desktop' || !activeChannelId || !snapshot.connected || isNavigatorOffline()) {
    return;
  }
  if (computePresenceDebounceTimer != null) return;
  computePresenceDebounceTimer = window.setTimeout(() => {
    computePresenceDebounceTimer = null;
    if (activeConfig?.role === 'desktop' && activeChannelId && snapshot.connected && !isNavigatorOffline()) {
      sendPresence(true);
    }
  }, delayMs);
}

/**
 * Update this desktop's hardware & model-readiness telemetry attached to
 * outgoing `device.presence` packets.
 */
export function setLocalPresenceComputeBase(
  base: Omit<PeerComputeMetrics, 'activeWorkloads'> | null,
): void {
  const prev = getLocalPresenceCompute();
  const parsed = base ? parsePresenceCompute({ ...base, activeWorkloads: 0 }) : undefined;
  if (parsed) {
    const { activeWorkloads: _ignored, ...rest } = parsed;
    localPresenceComputeBase = rest;
  } else {
    localPresenceComputeBase = null;
  }
  const next = getLocalPresenceCompute();
  if (sameCompute(prev ?? undefined, next ?? undefined)) return;

  const readyModelsChanged =
    JSON.stringify(prev?.readyModels ?? null) !== JSON.stringify(next?.readyModels ?? null);
  const firstTelemetry = !prev && Boolean(next);
  const loadJump =
    typeof prev?.cpuLoad === 'number' && typeof next?.cpuLoad === 'number'
      ? Math.abs(prev.cpuLoad - next.cpuLoad) >= 0.25
      : prev?.cpuLoad !== next?.cpuLoad;
  const memJump =
    typeof prev?.availRamGb === 'number' && typeof next?.availRamGb === 'number'
      ? Math.abs(prev.availRamGb - next.availRamGb) >= 2.0
      : false;

  if (firstTelemetry || readyModelsChanged) {
    scheduleComputePresenceAnnouncement(500);
  } else if ((loadJump || memJump) && Date.now() - lastPresenceSentAt >= 15_000) {
    scheduleComputePresenceAnnouncement(1_200);
  }
}

/** Set the live workload count for a named desktop subsystem (e.g. `worker_jobs`, `local_models`). */
export function setLocalWorkloadCount(source: string, count: number): void {
  const normalized = Number.isFinite(count) && count > 0 ? Math.min(99, Math.floor(count)) : 0;
  const prevTotal = totalLocalWorkloadCount();
  if (normalized === 0) {
    localWorkloadCounts.delete(source);
  } else {
    localWorkloadCounts.set(source, normalized);
  }
  const nextTotal = totalLocalWorkloadCount();
  if (nextTotal !== prevTotal) {
    scheduleComputePresenceAnnouncement(1_200);
  }
}

/** Increment or decrement the live workload count for a named desktop subsystem (e.g. live RPC). */
export function adjustLocalWorkloadCount(source: string, delta: number): void {
  const current = localWorkloadCounts.get(source) ?? 0;
  setLocalWorkloadCount(source, Math.max(0, current + delta));
}

/** Build a synthetic `OnlinePeerDevice` representing this desktop for multi-desktop self-ranking. */
export function getSelfDesktopPeerDescriptor(): OnlinePeerDevice | null {
  if (!activeConfig || activeConfig.role !== 'desktop') return null;
  const device = activeDeviceId || getOrCreateDeviceId();
  const compute = getLocalPresenceCompute();
  return {
    device,
    name: getOrCreateDeviceName() || undefined,
    role: 'desktop',
    platform: activeConfig.platform,
    capabilities: activeConfig.capabilities,
    ...(localPresenceLanEncrypted ? { lanEncrypted: localPresenceLanEncrypted } : {}),
    ...(compute ? { compute } : {}),
    lastSeenAt: Date.now(),
  };
}

/**
 * How a device is named in the list of online devices.
 *
 * A reader recognises "iPhone" and "Mac" more readily than an id, so the
 * platform leads and the name they gave the device follows.
 */
export function peerPlatformLabel(peer: OnlinePeerDevice): string {
  return peer.platform === 'ios'
    ? (peer.name && /^iPad\b/i.test(peer.name) ? 'iPad' : translate('iPhone'))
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
}

export function peerDisplayName(peer: OnlinePeerDevice): string {
  const platform = peerPlatformLabel(peer);
  if (peer.name && peer.name !== platform) return `${peer.name}（${platform}）`;
  return platform;
}

export function useDeviceBusState(): DeviceBusSnapshot {
  return useSyncExternalStore(subscribeDeviceBus, getDeviceBusSnapshot, getDeviceBusSnapshot);
}

function getHasOnlineDesktopSnapshot(): boolean {
  return snapshot.hasOnlineDesktop;
}

function getHasLiveTranslationDesktopSnapshot(): boolean {
  return snapshot.hasLiveTranslationDesktop;
}

function getHasLiveTtsDesktopSnapshot(): boolean {
  return snapshot.hasLiveTtsDesktop;
}

/** Subscribes only to whether any desktop peer is online — avoids re-rendering on job progress ticks. */
export function useHasOnlineDesktop(): boolean {
  return useSyncExternalStore(
    subscribeDeviceBus,
    getHasOnlineDesktopSnapshot,
    getHasOnlineDesktopSnapshot,
  );
}

/** Subscribes only to whether an online desktop peer supports real-time viewport translation. */
export function useHasLiveTranslationDesktop(): boolean {
  return useSyncExternalStore(
    subscribeDeviceBus,
    getHasLiveTranslationDesktopSnapshot,
    getHasLiveTranslationDesktopSnapshot,
  );
}

/** Subscribes only to whether an online desktop peer supports real-time single-sentence TTS. */
export function useHasLiveTtsDesktop(): boolean {
  return useSyncExternalStore(
    subscribeDeviceBus,
    getHasLiveTtsDesktopSnapshot,
    getHasLiveTtsDesktopSnapshot,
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

/** Return active live audiobook progress entries (typically from remote desktop peers) for a book. */
export function getLiveAudiobookProgressForBook(
  bookId: string,
  language: string | null,
): LiveJobProgress[] {
  const now = Date.now();
  const matches: LiveJobProgress[] = [];
  for (const entry of progressMap.values()) {
    if (now - entry.updatedAt > JOB_PROGRESS_STALE_MS) continue;
    if (entry.bookId !== bookId || !entry.packId) continue;
    if ((entry.language ?? null) !== (language ?? null)) continue;
    matches.push(entry);
  }
  matches.sort((a, b) => b.updatedAt - a.updatedAt);
  return matches;
}

const CHAPTER_RANGES_PATTERN = /^[0-9,-]{1,400}$/;

function parseNonNegInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

function upsertJobProgress(
  jobId: string,
  payload: Record<string, unknown>,
  fromSelf = false,
): boolean {
  const stage = typeof payload?.stage === 'string' ? payload.stage : 'running';
  const progress = typeof payload?.progress === 'number' ? Math.max(0, Math.min(1, payload.progress)) : 0;
  const message = typeof payload?.message === 'string' ? payload.message : undefined;
  const now = Date.now();
  const existing = progressMap.get(jobId);

  const bookId =
    typeof payload?.bookId === 'string' && payload.bookId.length > 0 && payload.bookId.length <= 140
      ? payload.bookId
      : existing?.bookId;
  const packId =
    typeof payload?.packId === 'string' && payload.packId.length >= 4 && payload.packId.length <= 80
      ? payload.packId
      : existing?.packId;
  const language =
    payload && Object.prototype.hasOwnProperty.call(payload, 'language')
      ? (typeof payload.language === 'string' && payload.language.length <= 24 ? payload.language : null)
      : existing?.language;
  const availableChapters =
    typeof payload?.availableChapters === 'string' && CHAPTER_RANGES_PATTERN.test(payload.availableChapters)
      ? payload.availableChapters
      : existing?.availableChapters;
  const completedChapters = parseNonNegInt(payload?.completedChapters) ?? existing?.completedChapters;
  const totalChapters = parseNonNegInt(payload?.totalChapters) ?? existing?.totalChapters;
  const totalBytes = parseNonNegInt(payload?.totalBytes) ?? existing?.totalBytes;
  const effectiveFromSelf = fromSelf || (existing?.fromSelf === true && !payload?.bookId);

  if (
    existing &&
    existing.stage === stage &&
    existing.progress === progress &&
    existing.message === message &&
    existing.bookId === bookId &&
    existing.packId === packId &&
    existing.language === language &&
    existing.availableChapters === availableChapters &&
    existing.completedChapters === completedChapters &&
    existing.totalChapters === totalChapters &&
    existing.totalBytes === totalBytes &&
    existing.fromSelf === effectiveFromSelf
  ) {
    existing.updatedAt = now;
    return false;
  }
  progressMap.set(jobId, {
    jobId,
    stage,
    progress,
    message,
    ...(bookId !== undefined ? { bookId } : {}),
    ...(packId !== undefined ? { packId } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(availableChapters !== undefined ? { availableChapters } : {}),
    ...(completedChapters !== undefined ? { completedChapters } : {}),
    ...(totalChapters !== undefined ? { totalChapters } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(effectiveFromSelf ? { fromSelf: true } : {}),
    updatedAt: now,
  });
  return true;
}

/**
 * Drop live progress entries for jobs whose synced store status is already
 * terminal or paused so a syncing placeholder clears as soon as the store lands.
 */
export function pruneLiveJobProgress(
  jobs: ReadonlyArray<{ id: string; status: string }>,
): void {
  let changed = false;
  for (const job of jobs) {
    if (job.status === 'pending' || job.status === 'running') continue;
    if (progressMap.delete(job.id)) changed = true;
  }
  if (changed) rebuildSnapshot(snapshot.connected);
}

function applyLocalJobProgressEvent(
  type: DeviceBusEventType,
  payload: Record<string, unknown>,
) {
  if (type === 'job.progress') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId && upsertJobProgress(jobId, payload, true)) {
      rebuildSnapshot(snapshot.connected);
    }
  } else if (type === 'job.completed') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId) {
      // Keep a syncing indicator until the follow-up cloud sync lands the `done`
      // record locally; deleting progress immediately would fall back to `pending`
      // ("等待处理") on the phone.
      if (upsertJobProgress(jobId, {
        stage: 'syncing',
        progress: 1,
        message: translate('桌面端已完成，正在同步到本机'),
      }, true)) {
        rebuildSnapshot(snapshot.connected);
      }
    }
  } else if (type === 'job.failed' || type === 'job.cancelled') {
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
    if (res.ok && type === 'device.presence' && payload.online !== false) {
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        void import('../native/tauriBridge')
          .then(({ markNativeDeviceBusPresenceSent }) => markNativeDeviceBusPresenceSent())
          .catch(() => {});
      }
    }
    return res.ok;
  } catch {
    return false;
  }
}

function syncNativeRelayConfig(): void {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  const config = activeConfig;
  const channelId = activeChannelId;
  const deviceId = activeDeviceId;
  const secret = config?.secret?.trim() ?? '';
  if (!config || config.role !== 'mobile' || !channelId || !deviceId || !secret) {
    void import('../native/tauriBridge')
      .then(({ setNativeDeviceBusConfig }) => setNativeDeviceBusConfig(null))
      .catch(() => {});
    return;
  }
  const deviceName = getOrCreateDeviceName();
  const origin = config.origin || resolveDeviceBusOrigin();
  void import('../native/tauriBridge')
    .then(({ setNativeDeviceBusConfig }) =>
      setNativeDeviceBusConfig({
        origin,
        channelId,
        deviceId,
        secret,
        role: config.role,
        platform: config.platform,
        capabilities: config.capabilities,
        ...(deviceName ? { name: deviceName } : {}),
      }),
    )
    .catch(() => {});
}

function sendPresence(online = true) {
  if (!activeConfig) return;
  lastPresenceSentAt = online ? Date.now() : 0;
  const deviceName = getOrCreateDeviceName();
  const payload: Record<string, unknown> = {
    online,
    role: activeConfig.role,
    platform: activeConfig.platform,
    capabilities: activeConfig.capabilities,
  };
  if (deviceName) {
    payload.name = deviceName;
  }
  if (online && localPresenceLanEncrypted) {
    payload.lanEncrypted = localPresenceLanEncrypted;
  }
  if (online && activeConfig.role === 'desktop') {
    const compute = getLocalPresenceCompute();
    if (compute) {
      payload.compute = compute;
    }
  }
  void emitDeviceEvent('device.presence', payload);
}

function sendPresenceIfDue(minIntervalMs: number) {
  if (!activeConfig || isNavigatorOffline()) return;
  if (shouldPauseWhenHidden(activeConfig) && isDocumentHidden()) return;
  if (Date.now() - lastPresenceSentAt < minIntervalMs) return;
  sendPresence(true);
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
      const name = cleanHardwareDeviceName(typeof payload?.name === 'string' ? payload.name : '') || undefined;
      const platform = typeof payload?.platform === 'string' ? payload.platform : undefined;
      const capabilities = Array.isArray(payload?.capabilities)
        ? payload.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      const lanEncrypted = parsePresenceLanEncrypted(payload?.lanEncrypted);
      const compute = role === 'desktop' ? parsePresenceCompute(payload?.compute) : undefined;
      const now = Date.now();
      const existing = peersMap.get(device);
      if (
        existing &&
        existing.name === name &&
        existing.role === role &&
        existing.platform === platform &&
        sameCapabilities(existing.capabilities, capabilities) &&
        sameLanEncrypted(existing.lanEncrypted, lanEncrypted) &&
        sameCompute(existing.compute, compute)
      ) {
        existing.lastSeenAt = now;
      } else {
        peersMap.set(device, {
          device,
          name,
          role,
          platform,
          capabilities,
          ...(lanEncrypted ? { lanEncrypted } : {}),
          ...(compute ? { compute } : {}),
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
  } else if (type === 'job.completed') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId) {
      // Keep a syncing indicator until the follow-up cloud sync lands the `done`
      // record locally; deleting progress immediately would fall back to `pending`
      // ("等待处理") on the phone.
      if (upsertJobProgress(jobId, {
        stage: 'syncing',
        progress: 1,
        message: translate('桌面端已完成，正在同步到本机'),
      })) {
        rebuildSnapshot(snapshot.connected);
      }
    }
  } else if (type === 'job.failed' || type === 'job.cancelled') {
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
    if (jobId && progressMap.delete(jobId)) {
      rebuildSnapshot(snapshot.connected);
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<DeviceBusEvent>(DEVICE_BUS_EVENT, { detail: event }));
  }
}

let reconnectTimer: number | null = null;
let reconnectAttempts = 0;

function clearReconnectTimer() {
  if (reconnectTimer != null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(seq: number) {
  if (seq !== connectSeq || reconnectTimer != null) return;
  if (isNavigatorOffline()) return;
  const delayMs = Math.min(30_000, 2_000 * Math.pow(2, Math.min(reconnectAttempts, 4)));
  reconnectAttempts += 1;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    if (seq !== connectSeq) return;
    openTransport(seq);
  }, delayMs);
}

function clearWsPingTimers() {
  if (wsPingTimer != null) {
    window.clearInterval(wsPingTimer);
    wsPingTimer = null;
  }
  if (wsPongTimer != null) {
    window.clearTimeout(wsPongTimer);
    wsPongTimer = null;
  }
}

function probeWebSocketHealth(seq: number, force = false) {
  if (seq !== connectSeq || isNavigatorOffline()) return;
  const ws = webSocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (!force && Date.now() - wsLastActivityAt < 12_000) return;
  if (wsPongTimer != null) return;
  try {
    ws.send('ping');
  } catch {
    teardownTransport(false);
    rebuildSnapshot(false);
    openTransport(seq);
    return;
  }
  wsPongTimer = window.setTimeout(() => {
    wsPongTimer = null;
    if (seq !== connectSeq || webSocket !== ws) return;
    // No pong or frame received: treat as a half-open mobile/NAT zombie socket
    // and immediately reconnect.
    teardownTransport(false);
    rebuildSnapshot(false);
    openTransport(seq);
  }, WS_PONG_TIMEOUT_MS);
}

function teardownTransport(sendOffline: boolean) {
  clearReconnectTimer();
  clearWsPingTimers();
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
  if (webSocket) {
    try {
      webSocket.close(1000, 'teardown');
    } catch {
      // ignore
    }
    webSocket = null;
  }
}

function isTransportOpenOrConnecting(): boolean {
  if (eventSource && eventSource.readyState !== EventSource.CLOSED) return true;
  if (
    webSocket &&
    (webSocket.readyState === WebSocket.OPEN || webSocket.readyState === WebSocket.CONNECTING)
  ) {
    return true;
  }
  return false;
}

function startTransportTimers(seq: number) {
  if (presenceTimer != null) window.clearInterval(presenceTimer);
  if (pruneTimer != null) window.clearInterval(pruneTimer);
  clearWsPingTimers();
  presenceTimer = window.setInterval(() => {
    if (seq !== connectSeq) return;
    sendPresenceIfDue(20_000);
  }, PRESENCE_INTERVAL_MS);

  pruneTimer = window.setInterval(() => {
    if (seq !== connectSeq) return;
    rebuildSnapshot(snapshot.connected);
  }, 30_000);

  if (webSocket) {
    wsPingTimer = window.setInterval(() => {
      if (seq !== connectSeq) return;
      probeWebSocketHealth(seq, false);
    }, WS_PING_INTERVAL_MS);
  }
}

function openWebSocketTransport(
  seq: number,
  origin: string,
  channelId: string,
  deviceId: string,
  wsPath: string,
) {
  if (seq !== connectSeq || typeof WebSocket === 'undefined') return;
  const wsUrl = buildDeviceEventWsUrl(origin, channelId, deviceId, lastEventId, wsPath);
  const ws = new WebSocket(wsUrl);
  webSocket = ws;
  let openedOnce = false;

  ws.onopen = () => {
    if (seq !== connectSeq || webSocket !== ws) return;
    openedOnce = true;
    wsLastActivityAt = Date.now();
    const reconnected = hasOpenedTransport;
    hasOpenedTransport = true;
    reconnectAttempts = 0;
    clearReconnectTimer();
    rebuildSnapshot(true);
    sendPresence(true);
    void preferDeviceModelName().then((changed) => {
      if (changed && seq === connectSeq) {
        syncNativeRelayConfig();
        sendPresence(true);
      }
    });
    if (reconnected && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(DEVICE_BUS_RECONNECTED_EVENT));
    }
  };

  ws.onmessage = (ev) => {
    if (seq !== connectSeq || webSocket !== ws || typeof ev.data !== 'string') return;
    wsLastActivityAt = Date.now();
    if (wsPongTimer != null) {
      window.clearTimeout(wsPongTimer);
      wsPongTimer = null;
    }
    if (ev.data === 'pong') return;
    try {
      const envelope = JSON.parse(ev.data) as { id?: number | string; event?: DeviceBusEvent } & Partial<DeviceBusEvent>;
      const parsedId = parseSseEventId(envelope.id);
      if (parsedId > lastEventId) lastEventId = parsedId;
      const eventObj = envelope.event && typeof envelope.event === 'object' ? envelope.event : (envelope as DeviceBusEvent);
      if (eventObj && typeof eventObj.type === 'string') {
        handleIncomingEvent(eventObj);
      }
    } catch {
      // ignore malformed event
    }
  };

  ws.onclose = () => {
    if (seq !== connectSeq || webSocket !== ws) return;
    if (!openedOnce) {
      wsCapableOrigins.delete(origin);
    }
    rebuildSnapshot(false);
    teardownTransport(false);
    scheduleReconnect(seq);
  };

  ws.onerror = () => {
    if (seq !== connectSeq || webSocket !== ws) return;
    if (!openedOnce) {
      wsCapableOrigins.delete(origin);
    }
  };

  startTransportTimers(seq);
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
  if (shouldPauseWhenHidden(config) && isDocumentHidden()) {
    teardownTransport(false);
    rebuildSnapshot(false);
    return;
  }
  if (isTransportOpenOrConnecting()) return;
  if (eventSource || webSocket) {
    teardownTransport(false);
  }

  const origin = config.origin || resolveDeviceBusOrigin();
  const cachedWsPath = wsCapableOrigins.get(origin);
  if (cachedWsPath && typeof WebSocket !== 'undefined') {
    openWebSocketTransport(seq, origin, channelId, deviceId, cachedWsPath);
    return;
  }

  const url = buildDeviceEventStreamUrl(origin, channelId, deviceId, lastEventId);
  const es = new EventSource(url);
  eventSource = es;
  let hadDrop = false;
  let upgradedToWs = false;

  es.onopen = () => {
    if (seq !== connectSeq || eventSource !== es || upgradedToWs) return;
    // Also treat re-opening after a background pause (`hasOpenedTransport`)
    // as a reconnect so missed `job.completed` events trigger a cloud sync pull.
    const reconnected = hadDrop || hasOpenedTransport;
    hasOpenedTransport = true;
    hadDrop = false;
    reconnectAttempts = 0;
    clearReconnectTimer();
    rebuildSnapshot(true);
    sendPresence(true);
    void preferDeviceModelName().then((changed) => {
      if (changed && seq === connectSeq) {
        syncNativeRelayConfig();
        sendPresence(true);
      }
    });
    if (reconnected && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(DEVICE_BUS_RECONNECTED_EVENT));
    }
  };

  es.addEventListener('plip-upgrade', (ev) => {
    if (seq !== connectSeq || eventSource !== es || typeof WebSocket === 'undefined') return;
    try {
      const data = JSON.parse((ev as MessageEvent).data) as { transport?: string; path?: string };
      if (data.transport === 'ws') {
        const wsPath =
          typeof data.path === 'string' && data.path.startsWith('/api/device-events/')
            ? data.path
            : '/api/device-events/ws';
        upgradedToWs = true;
        wsCapableOrigins.set(origin, wsPath);
        teardownTransport(false);
        openWebSocketTransport(seq, origin, channelId, deviceId, wsPath);
      }
    } catch {
      // ignore invalid upgrade hint
    }
  });

  es.onerror = () => {
    if (seq !== connectSeq || eventSource !== es || upgradedToWs) return;
    hadDrop = true;
    rebuildSnapshot(false);
    // When EventSource enters CLOSED (e.g. 4xx/5xx, CORS error, or iOS WebView
    // sleep wake), the browser stops auto-reconnecting permanently. Tear down
    // the dead instance and schedule a bounded exponential-backoff reconnect.
    if (es.readyState === EventSource.CLOSED) {
      teardownTransport(false);
      scheduleReconnect(seq);
    }
  };

  es.addEventListener('plip', (ev) => {
    if (seq !== connectSeq || eventSource !== es || upgradedToWs) return;
    try {
      const messageEvent = ev as MessageEvent;
      const parsed = JSON.parse(messageEvent.data) as DeviceBusEvent;
      const parsedId = parseSseEventId(messageEvent.lastEventId);
      if (parsedId > lastEventId) {
        lastEventId = parsedId;
      }
      handleIncomingEvent(parsed);
    } catch {
      // ignore malformed event
    }
  });

  startTransportTimers(seq);
}

function attachWebKeepalive(seq: number) {
  nativeKeepaliveCleanup?.();
  nativeKeepaliveCleanup = null;
  if (
    typeof window === 'undefined'
    || typeof Worker === 'undefined'
    || typeof Blob === 'undefined'
    || typeof URL === 'undefined'
    || typeof URL.createObjectURL !== 'function'
  ) {
    return;
  }
  let worker: Worker | null = null;
  let blobUrl: string | null = null;
  try {
    // Web Worker timers bypass Chrome/Safari background-tab timer throttling,
    // keeping WebSocket ping/pong and online presence alive in hidden tabs.
    const blob = new Blob(
      ['const id = setInterval(() => self.postMessage("tick"), 30000); self.addEventListener("close", () => clearInterval(id));'],
      { type: 'application/javascript' },
    );
    blobUrl = URL.createObjectURL(blob);
    worker = new Worker(blobUrl);
    worker.onmessage = () => {
      if (seq !== connectSeq || isNavigatorOffline()) return;
      if (!isTransportOpenOrConnecting()) {
        openTransport(seq);
        return;
      }
      probeWebSocketHealth(seq, false);
      sendPresenceIfDue(20_000);
    };
  } catch {
    if (blobUrl) {
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      blobUrl = null;
    }
    return;
  }
  nativeKeepaliveCleanup = () => {
    if (worker) {
      try { worker.terminate(); } catch { /* ignore */ }
      worker = null;
    }
    if (blobUrl) {
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      blobUrl = null;
    }
  };
}

function attachNativeKeepalive(seq: number, config: BusConfig) {
  nativeKeepaliveCleanup?.();
  nativeKeepaliveCleanup = null;
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  let disposed = false;
  let token: number | null = null;
  let unlistenTick: (() => void) | null = null;
  let unlistenResume: (() => void) | null = null;

  const reason =
    config.role === 'desktop'
      ? 'Plip desktop online presence'
      : translate('保持设备在线与后台模型连接');

  void import('../native/tauriBridge')
    .then(async ({
      beginNativeBackgroundActivity,
      endNativeBackgroundActivity,
      listenAppResumed,
      listenDesktopPresenceTick,
    }) => {
      if (disposed || seq !== connectSeq) return;
      const acquired = await beginNativeBackgroundActivity(reason, {
        allowIdleSleep: true,
      });
      if (disposed || seq !== connectSeq) {
        if (acquired != null) void endNativeBackgroundActivity(acquired);
        return;
      }
      token = acquired;
      const [disposeTick, disposeResume] = await Promise.all([
        listenDesktopPresenceTick(() => {
          if (disposed || seq !== connectSeq) return;
          if (isNavigatorOffline()) return;
          if (!isTransportOpenOrConnecting()) {
            openTransport(seq);
            return;
          }
          probeWebSocketHealth(seq, false);
          sendPresenceIfDue(20_000);
        }),
        listenAppResumed(() => {
          if (disposed || seq !== connectSeq) return;
          if (isNavigatorOffline()) return;
          if (!isTransportOpenOrConnecting()) {
            clearReconnectTimer();
            openTransport(seq);
            return;
          }
          probeWebSocketHealth(seq, true);
          sendPresenceIfDue(10_000);
        }),
      ]);
      if (disposed || seq !== connectSeq) {
        disposeTick();
        disposeResume();
        return;
      }
      unlistenTick = disposeTick;
      unlistenResume = disposeResume;
    })
    .catch(() => {});

  nativeKeepaliveCleanup = () => {
    disposed = true;
    unlistenTick?.();
    unlistenTick = null;
    unlistenResume?.();
    unlistenResume = null;
    if (token != null) {
      const release = token;
      token = null;
      void import('../native/tauriBridge')
        .then(({ endNativeBackgroundActivity }) => endNativeBackgroundActivity(release))
        .catch(() => {});
    }
  };
}

function attachLifecycleListeners(seq: number, config: BusConfig) {
  lifecycleCleanup?.();
  const pauseForBackground = () => {
    if (seq !== connectSeq) return;
    if (!shouldPauseWhenHidden(config)) return;
    teardownTransport(true);
    rebuildSnapshot(false);
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (seq !== connectSeq) return;
    if (!shouldPauseWhenHidden(config)) {
      if (config.role === 'web' && !event.persisted) {
        teardownTransport(true);
        rebuildSnapshot(false);
      }
      return;
    }
    teardownTransport(true);
    rebuildSnapshot(false);
  };
  const resumeIfActive = () => {
    if (seq !== connectSeq) return;
    if (shouldPauseWhenHidden(config) && isDocumentHidden()) return;
    if (!isTransportOpenOrConnecting()) {
      clearReconnectTimer();
      openTransport(seq);
    } else {
      probeWebSocketHealth(seq, false);
      sendPresenceIfDue(15_000);
    }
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
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', resumeIfActive);
  window.addEventListener('focus', resumeIfActive);
  window.addEventListener('online', resumeIfActive);
  window.addEventListener('offline', onOffline);

  lifecycleCleanup = () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', resumeIfActive);
    window.removeEventListener('focus', resumeIfActive);
    window.removeEventListener('online', resumeIfActive);
    window.removeEventListener('offline', onOffline);
  };
}

export function stopDeviceEventBus() {
  connectSeq += 1;
  hasOpenedTransport = false;
  lastPresenceSentAt = 0;
  lastEventId = 0;
  wsLastActivityAt = 0;
  localPresenceLanEncrypted = null;
  localPresenceComputeBase = null;
  localWorkloadCounts.clear();
  if (computePresenceDebounceTimer != null) {
    window.clearTimeout(computePresenceDebounceTimer);
    computePresenceDebounceTimer = null;
  }
  reconnectAttempts = 0;
  clearReconnectTimer();
  clearWsPingTimers();
  nativeKeepaliveCleanup?.();
  nativeKeepaliveCleanup = null;
  lifecycleCleanup?.();
  lifecycleCleanup = null;
  teardownTransport(true);
  activeConfig = null;
  activeChannelId = null;
  syncNativeRelayConfig();
  pendingEvents.length = 0;
  peersMap.clear();
  progressMap.clear();
  rebuildSnapshot(false);
}

export function startDeviceEventBus(config: BusConfig): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined' || !crypto?.subtle) {
    return () => {};
  }
  const sameConnection =
    activeConfig &&
    activeConfig.provider === config.provider &&
    activeConfig.accountId === config.accountId &&
    (activeConfig.secret ?? null) === (config.secret ?? null) &&
    activeConfig.role === config.role &&
    activeConfig.platform === config.platform &&
    activeConfig.origin === config.origin;
  if (sameConnection && (eventSource || webSocket || lifecycleCleanup)) {
    if (!sameCapabilities(activeConfig?.capabilities ?? [], config.capabilities ?? [])) {
      activeConfig = config;
      syncNativeRelayConfig();
      sendPresence(true);
    }
    return stopDeviceEventBus;
  }

  stopDeviceEventBus();
  activeConfig = config;
  activeDeviceId = getOrCreateDeviceId();
  const seq = ++connectSeq;

  void Promise.all([
    deriveDeviceChannelId(config.provider, config.accountId, config.secret),
    preferDeviceModelName().catch(() => false),
  ])
    .then(([channelId]) => {
      if (seq !== connectSeq) return;
      activeChannelId = channelId;
      syncNativeRelayConfig();
      attachLifecycleListeners(seq, config);
      if (config.role === 'desktop' || config.role === 'mobile') {
        attachNativeKeepalive(seq, config);
      } else {
        attachWebKeepalive(seq);
      }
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
