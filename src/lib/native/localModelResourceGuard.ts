import { translate } from '../i18n';
import type { LocalTtsModelVariant } from '../../types/book';
import type { TranslationEngine } from '../ai/bookTranslation';

type LocalTranslationModelKind = 'hy_mt' | 'local';
type LocalModelWorkloadKind = 'translation' | 'audiobook';

interface DeviceResourceSnapshot {
  totalMemoryBytes: number | null;
  availableMemoryBytes: number | null;
  cpuCores: number;
  platform: 'macos' | 'windows' | 'ios' | 'android' | 'linux' | 'web' | 'other';
}

interface LocalConcurrencyDecision {
  allowConcurrent: boolean;
  reason: 'ok' | 'low_total_ram' | 'low_cpu_cores' | 'low_available_ram';
  requiredBytes: number;
  availableBytes: number | null;
  totalBytes: number | null;
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/**
 * Peak memory estimates grounded in real measurements from `local_tts/memory.rs`
 * and `local_mt.rs` (model weights + inference/KV-cache arena).
 */
const LOCAL_MT_PEAK_BYTES: Record<LocalTranslationModelKind, number> = {
  hy_mt: 1850 * MIB,
  local: 256 * MIB,
};

const LOCAL_TTS_PEAK_BYTES: Record<LocalTtsModelVariant, number> = {
  compact: 750 * MIB,
  fp32: 1100 * MIB,
  qwen3: 1350 * MIB,
};

const DESKTOP_HEADROOM_RESERVE_BYTES = 1024 * MIB;
const MOBILE_HEADROOM_RESERVE_BYTES = 512 * MIB;

/** Minimum logical CPU cores needed to keep audio & translation responsive concurrently. */
const MIN_CONCURRENT_CPU_CORES = 5;

export function isLocalTranslationEngine(engine: TranslationEngine | string | null | undefined): engine is LocalTranslationModelKind {
  return engine === 'hy_mt' || engine === 'local';
}

export function normalizeLocalTtsVariant(variant: string | null | undefined): LocalTtsModelVariant {
  if (variant === 'qwen3') return 'qwen3';
  return 'fp32';
}

function minTotalMemoryForConcurrent(
  translationEngine: LocalTranslationModelKind,
  ttsVariant: LocalTtsModelVariant,
  platform: DeviceResourceSnapshot['platform'],
): number {
  // Browsers clamp `navigator.deviceMemory` to 8 GB even on 32 GB machines, so
  // only treat <= 4 GB as unambiguously low total RAM in web fallback mode.
  if (platform === 'web') return 4 * GIB;
  if (translationEngine === 'hy_mt') return 8 * GIB;
  return ttsVariant === 'fp32' || ttsVariant === 'qwen3' ? 8 * GIB : 6 * GIB;
}

/**
 * Decides whether the current device can safely run a local translation model
 * and local ZipVoice speech synthesis at the same time.
 *
 * Uses both a static hardware floor (total RAM & logical CPU cores) and a live
 * available-memory budget (`mtPeak + ttsPeak + headroomReserve`).
 */
function evaluateLocalModelConcurrency(
  snapshot: DeviceResourceSnapshot | null | undefined,
  translationEngine: LocalTranslationModelKind,
  ttsVariant: LocalTtsModelVariant,
): LocalConcurrencyDecision {
  const isMobile = snapshot?.platform === 'ios' || snapshot?.platform === 'android';
  const reserveBytes = isMobile ? MOBILE_HEADROOM_RESERVE_BYTES : DESKTOP_HEADROOM_RESERVE_BYTES;
  const requiredBytes =
    LOCAL_MT_PEAK_BYTES[translationEngine] + LOCAL_TTS_PEAK_BYTES[ttsVariant] + reserveBytes;

  if (!snapshot) {
    return {
      allowConcurrent: true,
      reason: 'ok',
      requiredBytes,
      availableBytes: null,
      totalBytes: null,
    };
  }

  const totalBytes =
    typeof snapshot.totalMemoryBytes === 'number' && Number.isFinite(snapshot.totalMemoryBytes) && snapshot.totalMemoryBytes > 0
      ? snapshot.totalMemoryBytes
      : null;
  const availableBytes =
    typeof snapshot.availableMemoryBytes === 'number' && Number.isFinite(snapshot.availableMemoryBytes) && snapshot.availableMemoryBytes >= 0
      ? snapshot.availableMemoryBytes
      : null;
  const cpuCores =
    typeof snapshot.cpuCores === 'number' && Number.isFinite(snapshot.cpuCores) && snapshot.cpuCores > 0
      ? snapshot.cpuCores
      : 0;

  const totalFloor = minTotalMemoryForConcurrent(translationEngine, ttsVariant, snapshot.platform);
  if (totalBytes !== null && totalBytes <= totalFloor) {
    return {
      allowConcurrent: false,
      reason: 'low_total_ram',
      requiredBytes,
      availableBytes,
      totalBytes,
    };
  }

  if (cpuCores > 0 && cpuCores < MIN_CONCURRENT_CPU_CORES) {
    return {
      allowConcurrent: false,
      reason: 'low_cpu_cores',
      requiredBytes,
      availableBytes,
      totalBytes,
    };
  }

  if (availableBytes !== null && availableBytes < requiredBytes) {
    return {
      allowConcurrent: false,
      reason: 'low_available_ram',
      requiredBytes,
      availableBytes,
      totalBytes,
    };
  }

  return {
    allowConcurrent: true,
    reason: 'ok',
    requiredBytes,
    availableBytes,
    totalBytes,
  };
}

interface TranslationWorkloadRegistration {
  id: string;
  kind: 'translation';
  engine: LocalTranslationModelKind;
  pause: () => void | Promise<void>;
}

interface AudiobookWorkloadRegistration {
  id: string;
  kind: 'audiobook';
  variant: LocalTtsModelVariant;
  pause: () => void | Promise<void>;
}

type LocalWorkloadRegistration =
  | TranslationWorkloadRegistration
  | AudiobookWorkloadRegistration;

type ClaimLocalModelRequest =
  | {
      kind: 'translation';
      engine: LocalTranslationModelKind;
      onToast?: (message: string) => void;
    }
  | {
      kind: 'audiobook';
      variant: LocalTtsModelVariant;
      onToast?: (message: string) => void;
    };

interface ClaimLocalModelResult {
  yielded: boolean;
  decision: LocalConcurrencyDecision | null;
}

interface LocalModelCoordinatorDeps {
  getSnapshot: () => Promise<DeviceResourceSnapshot | null>;
  unloadTranslation: () => Promise<void>;
  unloadAudiobook: () => Promise<void>;
}

const TOAST_DEDUPE_MS = 2000;

interface CoordinatorState {
  workloads: Map<string, LocalWorkloadRegistration>;
  listeners: Set<() => void>;
  defaultToast: ((message: string) => void) | null;
  lastToastAt: Record<LocalModelWorkloadKind, number>;
  deps: LocalModelCoordinatorDeps;
}

function defaultToastText(startingKind: LocalModelWorkloadKind): string {
  return startingKind === 'audiobook'
    ? translate('设备硬件资源有限，已暂停本地翻译以优先运行离线听书')
    : translate('设备硬件资源有限，已暂停离线听书以优先运行本地翻译');
}

function createLocalModelCoordinator(
  deps: LocalModelCoordinatorDeps,
  sharedState?: CoordinatorState,
) {
  const state: CoordinatorState = sharedState ?? {
    workloads: new Map(),
    listeners: new Set(),
    defaultToast: null,
    lastToastAt: { translation: 0, audiobook: 0 },
    deps,
  };
  if (!(state.listeners instanceof Set)) {
    state.listeners = new Set();
  }
  state.deps = deps;

  function notifyWorkloadListeners() {
    for (const listener of state.listeners) {
      try {
        listener();
      } catch {
        // ignore subscriber failure
      }
    }
  }

  function setDefaultToast(handler: ((message: string) => void) | null) {
    state.defaultToast = handler;
  }

  function registerWorkload(registration: LocalWorkloadRegistration): () => void {
    state.workloads.set(registration.id, registration);
    notifyWorkloadListeners();
    return () => {
      if (state.workloads.get(registration.id) === registration) {
        state.workloads.delete(registration.id);
        notifyWorkloadListeners();
      }
    };
  }

  function unregisterWorkload(id: string) {
    if (state.workloads.delete(id)) {
      notifyWorkloadListeners();
    }
  }

  function getActiveWorkloadIds(): string[] {
    return Array.from(state.workloads.keys());
  }

  function subscribeWorkloads(listener: () => void): () => void {
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
    };
  }

  function getActiveWorkloads(kind: LocalModelWorkloadKind): LocalWorkloadRegistration[] {
    const matches: LocalWorkloadRegistration[] = [];
    for (const item of state.workloads.values()) {
      if (item.kind === kind) matches.push(item);
    }
    return matches;
  }

  async function claim(request: ClaimLocalModelRequest): Promise<ClaimLocalModelResult> {
    const oppositeKind: LocalModelWorkloadKind =
      request.kind === 'audiobook' ? 'translation' : 'audiobook';
    const initialConflicts = getActiveWorkloads(oppositeKind);
    if (initialConflicts.length === 0) {
      return { yielded: false, decision: null };
    }

    const translationEngine: LocalTranslationModelKind =
      request.kind === 'translation'
        ? request.engine
        : initialConflicts.some((item) => item.kind === 'translation' && item.engine === 'hy_mt')
          ? 'hy_mt'
          : 'local';

    const ttsVariant: LocalTtsModelVariant =
      request.kind === 'audiobook'
        ? request.variant
        : initialConflicts.some((item) => item.kind === 'audiobook' && item.variant === 'qwen3')
          ? 'qwen3'
          : initialConflicts.some((item) => item.kind === 'audiobook' && item.variant === 'fp32')
            ? 'fp32'
            : 'compact';

    const snapshot = await state.deps.getSnapshot().catch(() => null);
    const decision = evaluateLocalModelConcurrency(snapshot, translationEngine, ttsVariant);
    if (decision.allowConcurrent) {
      return { yielded: false, decision };
    }

    // Re-read after awaiting hardware probe in case the conflicting workload already ended.
    const activeConflicts = getActiveWorkloads(oppositeKind);
    if (activeConflicts.length === 0) {
      return { yielded: false, decision };
    }

    for (const item of activeConflicts) {
      state.workloads.delete(item.id);
    }
    notifyWorkloadListeners();

    await Promise.allSettled(activeConflicts.map((item) => Promise.resolve(item.pause())));

    if (oppositeKind === 'translation') {
      const hadHyMt = activeConflicts.some(
        (item) => item.kind === 'translation' && item.engine === 'hy_mt',
      );
      if (hadHyMt) {
        await state.deps.unloadTranslation().catch(() => {});
      }
    } else {
      await state.deps.unloadAudiobook().catch(() => {});
    }

    const now = Date.now();
    if (now - state.lastToastAt[request.kind] >= TOAST_DEDUPE_MS) {
      state.lastToastAt[request.kind] = now;
      const notify = request.onToast ?? state.defaultToast;
      if (notify) {
        notify(defaultToastText(request.kind));
      }
    }

    return { yielded: true, decision };
  }

  function hasActiveWorkloadPrefix(prefix: string): boolean {
    for (const id of state.workloads.keys()) {
      if (id.startsWith(prefix)) return true;
    }
    return false;
  }

  return {
    setDefaultToast,
    registerWorkload,
    unregisterWorkload,
    getActiveWorkloadIds,
    subscribeWorkloads,
    hasActiveWorkloadPrefix,
    claim,
  };
}

async function readDeviceResourceSnapshot(): Promise<DeviceResourceSnapshot | null> {
  try {
    const { getNativeDeviceResourceSnapshot, isTauriApp } = await import('./tauriBridge');
    if (isTauriApp()) {
      const native = await getNativeDeviceResourceSnapshot();
      if (native) return native;
    }
  } catch {
    // Fall back to web Navigator hints below.
  }

  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & { deviceMemory?: number };
  const totalMemoryBytes =
    typeof nav.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory) && nav.deviceMemory > 0
      ? Math.round(nav.deviceMemory * GIB)
      : null;
  const cpuCores =
    typeof navigator.hardwareConcurrency === 'number'
    && Number.isFinite(navigator.hardwareConcurrency)
    && navigator.hardwareConcurrency > 0
      ? Math.round(navigator.hardwareConcurrency)
      : 0;
  return {
    totalMemoryBytes,
    availableMemoryBytes: null,
    cpuCores,
    platform: 'web',
  };
}

const DEFAULT_COORDINATOR_DEPS: LocalModelCoordinatorDeps = {
  getSnapshot: readDeviceResourceSnapshot,
  unloadTranslation: async () => {
    const { cancelLocalMt } = await import('./tauriBridge');
    await cancelLocalMt({ unload: true });
  },
  unloadAudiobook: async () => {
    const { unloadLocalTts } = await import('./tauriBridge');
    await unloadLocalTts();
  },
};

const COORDINATOR_HOST_KEY = '__plipLocalModelCoordinatorState__';

function getSharedCoordinatorState(): CoordinatorState {
  const host = globalThis as Record<string, unknown>;
  const existing = host[COORDINATOR_HOST_KEY] as CoordinatorState | undefined;
  if (existing && existing.workloads instanceof Map) {
    existing.deps = DEFAULT_COORDINATOR_DEPS;
    return existing;
  }
  const created: CoordinatorState = {
    workloads: new Map(),
    listeners: new Set(),
    defaultToast: null,
    lastToastAt: { translation: 0, audiobook: 0 },
    deps: DEFAULT_COORDINATOR_DEPS,
  };
  host[COORDINATOR_HOST_KEY] = created;
  return created;
}

export const localModelCoordinator = createLocalModelCoordinator(
  DEFAULT_COORDINATOR_DEPS,
  getSharedCoordinatorState(),
);
