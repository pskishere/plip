import { useSyncExternalStore } from 'react';
import type { DesktopComputeJob } from './desktopComputeJobsCore';
import type { OnlinePeerDevice, PeerComputeMetrics, PeerReadyModel } from './deviceEventBus';

const PREFERRED_DESKTOP_STORAGE_KEY = 'plip_preferred_desktop_v1';

export type DesktopComputeTaskKind =
  | 'live_translation'
  | 'live_tts'
  | 'book_translation'
  | 'book_audiobook'
  | 'youtube_transcript'
  | 'youtube_download'
  | 'any';

export interface DesktopComputeRequirement {
  kind: DesktopComputeTaskKind;
  /** Preferred/required TTS model variant (`'fp32' | 'qwen3' | 'compact'`). */
  ttsVariant?: string | null;
  /** Preferred/required translation engine (`'hy_mt' | 'llm' | 'local'`). */
  translationEngine?: string | null;
  /** Audiobook synthesis engine (`'local_zipvoice' | 'edge'`). */
  audiobookEngine?: 'local_zipvoice' | 'edge' | null;
  /** Private books cannot use cloud LLM translation. */
  isPrivate?: boolean;
}

export type DesktopModelMatch = 'ready' | 'unknown' | 'missing';

export interface RankedDesktopPeer {
  peer: OnlinePeerDevice;
  score: number;
  modelMatch: DesktopModelMatch;
  isPreferred: boolean;
}

export type DesktopLoadTone = 'idle' | 'busy' | 'high_load' | 'low_mem';

export interface DesktopComputeLoadSummary {
  tone: DesktopLoadTone;
  activeWorkloads: number;
  cpuLoadPercent?: number;
  availRamGb?: number;
  totalRamGb?: number;
  gpuAccel?: boolean;
}

const preferredListeners = new Set<() => void>();
let preferredDesktopCache: string | null | undefined;
let storageListenerAttached = false;

function readPreferredDesktopFromStorage(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PREFERRED_DESKTOP_STORAGE_KEY)?.trim() ?? '';
    return raw && /^[A-Za-z0-9_-]{4,64}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function notifyPreferredListeners(): void {
  for (const listener of preferredListeners) {
    try {
      listener();
    } catch {
      // ignore subscriber failure
    }
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (ev) => {
    if (ev.key !== PREFERRED_DESKTOP_STORAGE_KEY) return;
    const next = readPreferredDesktopFromStorage();
    if (next !== preferredDesktopCache) {
      preferredDesktopCache = next;
      notifyPreferredListeners();
    }
  });
}

/** Return the user's pinned desktop device id, or `null` for automatic hardware/idleness routing. */
export function getPreferredDesktopDeviceId(): string | null {
  if (preferredDesktopCache === undefined) {
    preferredDesktopCache = readPreferredDesktopFromStorage();
  }
  return preferredDesktopCache;
}

/** Pin a preferred desktop device id, or pass `null` to restore automatic routing. */
export function setPreferredDesktopDeviceId(deviceId: string | null): void {
  const cleaned =
    typeof deviceId === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(deviceId.trim())
      ? deviceId.trim()
      : null;
  if (getPreferredDesktopDeviceId() === cleaned) return;
  preferredDesktopCache = cleaned;
  if (typeof window !== 'undefined') {
    try {
      if (cleaned) {
        window.localStorage.setItem(PREFERRED_DESKTOP_STORAGE_KEY, cleaned);
      } else {
        window.localStorage.removeItem(PREFERRED_DESKTOP_STORAGE_KEY);
      }
    } catch {
      // ignore storage quota errors
    }
  }
  notifyPreferredListeners();
}

export function subscribePreferredDesktop(listener: () => void): () => void {
  ensureStorageListener();
  preferredListeners.add(listener);
  return () => {
    preferredListeners.delete(listener);
  };
}

export function usePreferredDesktopDeviceId(): string | null {
  return useSyncExternalStore(
    subscribePreferredDesktop,
    getPreferredDesktopDeviceId,
    () => null,
  );
}

/** Convert a queued background job into a compute routing requirement. */
export function requirementForDesktopJob(
  job: Pick<DesktopComputeJob, 'kind' | 'translationEngine' | 'audiobookEngine' | 'audiobookModelVariant'>,
): DesktopComputeRequirement {
  if (job.kind === 'book_translation') {
    return {
      kind: 'book_translation',
      translationEngine: job.translationEngine ?? null,
    };
  }
  if (job.kind === 'book_audiobook') {
    return {
      kind: 'book_audiobook',
      audiobookEngine: job.audiobookEngine ?? null,
      ttsVariant: job.audiobookModelVariant ?? null,
    };
  }
  return { kind: job.kind };
}

function peerSupportsTaskCapability(
  peer: OnlinePeerDevice,
  requirement: DesktopComputeRequirement,
): boolean {
  if (peer.role !== 'desktop') return false;
  if (requirement.kind === 'any') return true;
  if (requirement.kind === 'live_translation' || requirement.kind === 'live_tts') {
    return peer.capabilities.includes(requirement.kind);
  }
  // Background job capabilities: accept peers that advertise the capability
  // or legacy desktop peers with an empty capability list.
  return peer.capabilities.length === 0 || peer.capabilities.includes(requirement.kind);
}

function evaluateModelMatch(
  readyModels: readonly PeerReadyModel[] | undefined,
  requirement: DesktopComputeRequirement,
): { match: DesktopModelMatch; bonus: number } {
  if (!readyModels) {
    return { match: 'unknown', bonus: 0 };
  }
  const has = (model: PeerReadyModel) => readyModels.includes(model);

  if (requirement.kind === 'live_tts' || (requirement.kind === 'book_audiobook' && requirement.audiobookEngine !== 'edge')) {
    const variant = requirement.ttsVariant;
    if (variant === 'qwen3') {
      return has('tts_qwen3')
        ? { match: 'ready', bonus: 200 }
        : { match: 'missing', bonus: -600 };
    }
    if (variant === 'fp32' || variant === 'compact') {
      return has('tts_fp32')
        ? { match: 'ready', bonus: 200 }
        : { match: 'missing', bonus: -600 };
    }
    // No specific variant requested: either local TTS model satisfies the task.
    if (has('tts_qwen3') || has('tts_fp32')) {
      return { match: 'ready', bonus: 200 };
    }
    return { match: 'missing', bonus: -600 };
  }

  if (requirement.kind === 'live_translation' || requirement.kind === 'book_translation') {
    const engine = requirement.translationEngine;
    if (engine === 'hy_mt') {
      return has('hy_mt')
        ? { match: 'ready', bonus: 200 }
        : { match: 'missing', bonus: -600 };
    }
    if (engine === 'llm') {
      return !requirement.isPrivate && has('llm')
        ? { match: 'ready', bonus: 200 }
        : { match: 'missing', bonus: -600 };
    }
    if (engine === 'local') {
      return has('local_mt')
        ? { match: 'ready', bonus: 40 }
        : { match: 'unknown', bonus: 0 };
    }
    // Automatic translation engine selection: Hy-MT > configured LLM > fallback local MT.
    if (has('hy_mt')) return { match: 'ready', bonus: 200 };
    if (!requirement.isPrivate && has('llm')) return { match: 'ready', bonus: 170 };
    if (has('local_mt')) return { match: 'ready', bonus: 20 };
    return { match: 'missing', bonus: -500 };
  }

  return { match: 'ready', bonus: 0 };
}

function isComputeHeavyTask(requirement: DesktopComputeRequirement): boolean {
  if (requirement.kind === 'youtube_download') return false;
  if (requirement.kind === 'book_audiobook' && requirement.audiobookEngine === 'edge') return false;
  if (requirement.kind === 'book_translation' && requirement.translationEngine === 'llm') return false;
  return true;
}

/**
 * Score an online desktop peer for a compute task, factoring in:
 * 1. User preferred desktop override (when capable of the requested model)
 * 2. Local model readiness (Hy-MT / LLM / ZipVoice FP32 / Qwen3)
 * 3. Live idleness (active Plip workloads + normalized OS CPU load)
 * 4. Hardware capacity (available RAM, total RAM, CPU cores, GPU acceleration)
 * 5. Direct LAN connectivity bonus
 */
export function scoreDesktopPeer(
  peer: OnlinePeerDevice,
  requirement: DesktopComputeRequirement = { kind: 'any' },
  preferredDeviceId: string | null = null,
): RankedDesktopPeer {
  const { match: modelMatch, bonus: modelBonus } = evaluateModelMatch(
    peer.compute?.readyModels,
    requirement,
  );
  const isPreferred = Boolean(preferredDeviceId && peer.device === preferredDeviceId);
  let score = modelBonus;

  if (isPreferred) {
    // User's pinned desktop wins whenever it can fulfill the requested model
    // (or model readiness is unknown); if it lacks the model, another desktop
    // that has the model installed is preferred instead of failing.
    score += modelMatch === 'missing' ? 50 : 1_000;
  }

  const compute = peer.compute;
  const heavy = isComputeHeavyTask(requirement);
  if (compute) {
    // 1. Live Plip workload idleness (strong preference for idle desktops).
    if (compute.activeWorkloads === 0) {
      score += 45;
    } else {
      score -= compute.activeWorkloads * (heavy ? 50 : 30);
    }

    // 2. Live OS CPU load idleness (0 = completely idle, 1 = 100% utilized, >1 = saturated).
    if (typeof compute.cpuLoad === 'number' && Number.isFinite(compute.cpuLoad)) {
      const clampedLoad = Math.max(0, Math.min(2, compute.cpuLoad));
      const idleFactor = Math.max(0, 1 - Math.min(1, clampedLoad));
      score += idleFactor * (heavy ? 60 : 35);
      if (clampedLoad >= 0.85) {
        const excess = Math.min(1, (clampedLoad - 0.85) / 0.35);
        score -= excess * (heavy ? 85 : 40);
      }
    }

    // 3. Available RAM + low-memory guard (prevents OOM/swap on heavy local models).
    if (typeof compute.availRamGb === 'number' && Number.isFinite(compute.availRamGb)) {
      score += Math.min(32, Math.max(0, compute.availRamGb)) * (heavy ? 2.5 : 1.0);
      if (heavy) {
        if (compute.availRamGb < 1.5) {
          score -= 130;
        } else if (compute.availRamGb < 3.0) {
          score -= 65;
        }
      }
    }

    // 4. Static hardware capacity (total RAM, CPU cores, Metal/GPU acceleration).
    if (typeof compute.totalRamGb === 'number' && Number.isFinite(compute.totalRamGb)) {
      score += Math.min(64, Math.max(0, compute.totalRamGb)) * (heavy ? 0.45 : 0.15);
    }
    if (typeof compute.cpuCores === 'number' && Number.isFinite(compute.cpuCores)) {
      score += Math.min(24, Math.max(0, compute.cpuCores)) * (heavy ? 1.2 : 0.4);
    }
    if (compute.gpuAccel) {
      score += heavy ? 22 : 5;
    }
  }

  // 5. Same-Wi-Fi direct LAN acceleration bonus (low latency, high throughput).
  if (peer.lanEncrypted) {
    score += requirement.kind === 'live_tts' ? 20 : 12;
  }

  return {
    peer,
    score: Math.round(score * 100) / 100,
    modelMatch,
    isPreferred,
  };
}

/**
 * Rank all eligible online desktop peers from best to worst for a task.
 * Tie-breaks deterministically by `peer.device` so multiple desktops agree on
 * the exact same ordering when coordinating background job claims.
 */
export function rankDesktopPeers(
  peers: readonly OnlinePeerDevice[],
  requirement: DesktopComputeRequirement = { kind: 'any' },
  preferredDeviceId: string | null = null,
): RankedDesktopPeer[] {
  return peers
    .filter((peer) => peerSupportsTaskCapability(peer, requirement))
    .map((peer) => scoreDesktopPeer(peer, requirement, preferredDeviceId))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.peer.device.localeCompare(b.peer.device);
    });
}

export function pickBestDesktopPeer(
  peers: readonly OnlinePeerDevice[],
  requirement: DesktopComputeRequirement = { kind: 'any' },
  preferredDeviceId: string | null = null,
): RankedDesktopPeer | null {
  return rankDesktopPeers(peers, requirement, preferredDeviceId)[0] ?? null;
}

const STANDBY_RANK_STEP_MS = 4_500;
const STANDBY_MAX_DELAY_MS = 12_000;

/**
 * Compute how long this desktop should wait before claiming a background job
 * when multiple desktops are online.
 *
 * - Rank 0 (best idle/hardware/preferred desktop) returns `0` and claims right away.
 * - Rank 1+ waits a staggered hot-standby window (`min(12s, rank * 4.5s)`) from
 *   when the job was first observed locally so Rank 0 can claim without contention,
 *   while still failing over automatically if Rank 0 stalls or cannot run the job.
 */
export function computeDesktopJobClaimDelayMs(
  job: Pick<
    DesktopComputeJob,
    'kind' | 'status' | 'claimedBy' | 'preferredDesktop' | 'translationEngine' | 'audiobookEngine' | 'audiobookModelVariant'
  >,
  selfPeer: OnlinePeerDevice | null,
  remotePeers: readonly OnlinePeerDevice[],
  firstSeenAt: number,
  now = Date.now(),
): number {
  if (!selfPeer) return 0;
  if (job.status === 'running' && job.claimedBy === selfPeer.device) return 0;
  const otherDesktops = remotePeers.filter(
    (peer) => peer.role === 'desktop' && peer.device !== selfPeer.device,
  );
  if (otherDesktops.length === 0) return 0;
  const ranked = rankDesktopPeers(
    [selfPeer, ...otherDesktops],
    requirementForDesktopJob(job),
    job.preferredDesktop ?? null,
  );
  const myRank = ranked.findIndex((entry) => entry.peer.device === selfPeer.device);
  if (myRank <= 0) return 0;
  const targetDelay = Math.min(STANDBY_MAX_DELAY_MS, myRank * STANDBY_RANK_STEP_MS);
  const elapsed = Math.max(0, now - firstSeenAt);
  return Math.max(0, targetDelay - elapsed);
}

/** Summarize a desktop peer's live compute health for compact UI display. */
export function describeDesktopComputeStatus(
  compute: PeerComputeMetrics | undefined,
): DesktopComputeLoadSummary | null {
  if (!compute) return null;
  const cpuLoadPercent =
    typeof compute.cpuLoad === 'number' && Number.isFinite(compute.cpuLoad)
      ? Math.min(200, Math.round(compute.cpuLoad * 100))
      : undefined;
  let tone: DesktopLoadTone = 'idle';
  if (compute.activeWorkloads > 0) {
    tone = 'busy';
  } else if (typeof compute.cpuLoad === 'number' && compute.cpuLoad >= 0.8) {
    tone = 'high_load';
  } else if (typeof compute.availRamGb === 'number' && compute.availRamGb < 2.5) {
    tone = 'low_mem';
  }
  return {
    tone,
    activeWorkloads: compute.activeWorkloads,
    ...(cpuLoadPercent !== undefined ? { cpuLoadPercent } : {}),
    ...(compute.availRamGb !== undefined ? { availRamGb: compute.availRamGb } : {}),
    ...(compute.totalRamGb !== undefined ? { totalRamGb: compute.totalRamGb } : {}),
    ...(compute.gpuAccel !== undefined ? { gpuAccel: compute.gpuAccel } : {}),
  };
}
