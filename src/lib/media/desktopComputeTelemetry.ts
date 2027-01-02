import { missingChatField } from '../ai/modelSettings';
import { localModelCoordinator } from '../native/localModelResourceGuard';
import {
  getLocalMtStatus,
  getLocalTtsStatus,
  getNativeDeviceResourceSnapshot,
  subscribeLocalMtProgress,
  subscribeLocalTtsProgress,
} from '../native/tauriBridge';
import { getAiSettings } from '../storage/db';
import {
  setLocalPresenceComputeBase,
  setLocalWorkloadCount,
  type PeerReadyModel,
} from './deviceEventBus';

const TELEMETRY_REFRESH_INTERVAL_MS = 40_000;
const GIB = 1024 * 1024 * 1024;

function isWorkerManagedWorkloadId(id: string): boolean {
  return id.startsWith('desktop-translation:') || id.startsWith('desktop-audiobook:');
}

function countNonWorkerLocalWorkloads(): number {
  let count = 0;
  for (const id of localModelCoordinator.getActiveWorkloadIds()) {
    if (!isWorkerManagedWorkloadId(id)) count += 1;
  }
  return count;
}

/**
 * Periodically sample this desktop's live hardware capacity, CPU idleness,
 * local workload count, and installed models, attaching a compact summary to
 * outgoing `device.presence` announcements so mobile/web clients and peer
 * desktops can pick the fastest idle desktop automatically.
 */
export function startDesktopComputeTelemetry(): () => void {
  if (typeof window === 'undefined') return () => {};
  let disposed = false;
  let inFlight = false;

  const syncLocalModelWorkloads = () => {
    if (disposed) return;
    setLocalWorkloadCount('local_models', countNonWorkerLocalWorkloads());
  };

  const refresh = async () => {
    if (disposed || inFlight) return;
    inFlight = true;
    try {
      const [hw, mtStatus, ttsStatus, aiSettings] = await Promise.all([
        getNativeDeviceResourceSnapshot().catch(() => null),
        getLocalMtStatus().catch(() => null),
        getLocalTtsStatus().catch(() => null),
        getAiSettings().catch(() => undefined),
      ]);
      if (disposed) return;

      const readyModels: PeerReadyModel[] = ['local_mt'];
      if (mtStatus?.supported && mtStatus.ready) {
        readyModels.push('hy_mt');
      }
      if (aiSettings && missingChatField(aiSettings) === null) {
        readyModels.push('llm');
      }
      if (ttsStatus?.supported && ttsStatus.runtimeReady) {
        const variants = ttsStatus.installedVariants ?? [];
        if (variants.length > 0) {
          if (variants.includes('fp32') || variants.includes('compact')) {
            readyModels.push('tts_fp32');
          }
          if (variants.includes('qwen3')) {
            readyModels.push('tts_qwen3');
          }
        } else if (ttsStatus.ready) {
          readyModels.push(ttsStatus.modelVariant === 'qwen3' ? 'tts_qwen3' : 'tts_fp32');
        }
      }

      const totalRamGb =
        typeof hw?.totalMemoryBytes === 'number' && hw.totalMemoryBytes > 0
          ? Math.round((hw.totalMemoryBytes / GIB) * 10) / 10
          : undefined;
      const availRamGb =
        typeof hw?.availableMemoryBytes === 'number' && hw.availableMemoryBytes >= 0
          ? Math.round((hw.availableMemoryBytes / GIB) * 10) / 10
          : undefined;
      const cpuCores =
        typeof hw?.cpuCores === 'number' && hw.cpuCores > 0
          ? Math.floor(hw.cpuCores)
          : undefined;
      const cpuLoad =
        typeof hw?.cpuLoad === 'number' && Number.isFinite(hw.cpuLoad)
          ? hw.cpuLoad
          : undefined;
      const gpuAccel = typeof hw?.hasGpuAccel === 'boolean' ? hw.hasGpuAccel : undefined;

      setLocalPresenceComputeBase({
        ...(totalRamGb !== undefined ? { totalRamGb } : {}),
        ...(availRamGb !== undefined ? { availRamGb } : {}),
        ...(cpuCores !== undefined ? { cpuCores } : {}),
        ...(cpuLoad !== undefined ? { cpuLoad } : {}),
        ...(gpuAccel !== undefined ? { gpuAccel } : {}),
        readyModels,
      });
    } finally {
      inFlight = false;
    }
  };

  syncLocalModelWorkloads();
  void refresh();

  const unsubWorkloads = localModelCoordinator.subscribeWorkloads(() => {
    syncLocalModelWorkloads();
  });

  const intervalId = window.setInterval(() => {
    void refresh();
  }, TELEMETRY_REFRESH_INTERVAL_MS);

  const onRefreshEvent = () => {
    void refresh();
  };
  window.addEventListener('focus', onRefreshEvent);
  window.addEventListener('plip:library-synced', onRefreshEvent);
  window.addEventListener('plip:translation-defaults-changed', onRefreshEvent);

  let unlistenTts: (() => void) | undefined;
  let unlistenMt: (() => void) | undefined;
  void subscribeLocalTtsProgress((progress) => {
    if (progress.stage === 'done' || progress.progress >= 1) {
      void refresh();
    }
  })
    .then((fn) => {
      if (disposed) fn();
      else unlistenTts = fn;
    })
    .catch(() => {});
  void subscribeLocalMtProgress((progress) => {
    if (progress.stage === 'done' || progress.progress >= 1) {
      void refresh();
    }
  })
    .then((fn) => {
      if (disposed) fn();
      else unlistenMt = fn;
    })
    .catch(() => {});

  return () => {
    disposed = true;
    unsubWorkloads();
    unlistenTts?.();
    unlistenMt?.();
    window.clearInterval(intervalId);
    window.removeEventListener('focus', onRefreshEvent);
    window.removeEventListener('plip:library-synced', onRefreshEvent);
    window.removeEventListener('plip:translation-defaults-changed', onRefreshEvent);
    setLocalWorkloadCount('local_models', 0);
    setLocalPresenceComputeBase(null);
  };
}
