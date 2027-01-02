export const DESKTOP_COMPUTE_JOBS_KEY = 'desktop_compute_jobs_v1';

export type DesktopComputeJobKind = 'youtube_transcript' | 'youtube_download' | 'book_translation' | 'book_audiobook';
export type DesktopComputeJobStatus = 'pending' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
export type DesktopComputeOrigin = 'ios' | 'android' | 'web' | 'desktop';

export interface DesktopComputeJob {
  id: string;
  kind: DesktopComputeJobKind;
  bookId: string;
  bookTitle: string;
  status: DesktopComputeJobStatus;
  createdAt: number;
  updatedAt: number;
  requestedBy?: DesktopComputeOrigin;
  /** Optional user-preferred desktop device id when the job was queued. */
  preferredDesktop?: string;
  claimedBy?: string;
  leaseExpiresAt?: number;
  completedBy?: string;
  error?: string;
  // youtube_transcript
  videoId?: string;
  cueCount?: number;
  // book_translation
  targetLanguage?: string;
  translationEngine?: string;
  translationModel?: string;
  translationGlossaryCount?: number;
  translationPackId?: string;
  // book_audiobook
  audiobookPackId?: string;
  audiobookEngine?: 'local_zipvoice' | 'edge';
  audiobookVoice?: string;
  audiobookVoiceLabel?: string;
  audiobookLanguage?: string | null;
  audiobookQuality?: string;
  audiobookModelVariant?: string;
  audiobookChapterIndices?: number[];
  totalBytes?: number;
  manifestAssetName?: string;
  // shared chapter progress (translation & audiobook)
  completedChapters?: number;
  totalChapters?: number;
}

export interface DesktopComputeJobStore {
  updatedAt: number;
  jobs: DesktopComputeJob[];
  /** Jobs the reader removed from the list, keyed by id with the removal time. */
  removedJobs?: Record<string, number>;
}

const MAX_STORED_JOBS = 60;
const MAX_REMOVED_JOBS = 120;
const REMOVED_JOB_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const FINISHED_JOB_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const JOB_LEASE_MS = 4 * 60 * 1000;
const STALE_RUNNING_JOB_MS = 5 * 60 * 1000;
export const JOB_LEASE_RENEW_INTERVAL_MS = 60 * 1000;
const VALID_KINDS = new Set<DesktopComputeJobKind>([
  'youtube_transcript',
  'youtube_download',
  'book_translation',
  'book_audiobook',
]);
const JOB_STATUS_RANK: Record<DesktopComputeJobStatus, number> = {
  pending: 1,
  paused: 2,
  running: 3,
  failed: 4,
  cancelled: 5,
  done: 6,
};

function compareDesktopJobPrecedence(a: DesktopComputeJob, b: DesktopComputeJob): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  const statusDiff = JOB_STATUS_RANK[a.status] - JOB_STATUS_RANK[b.status];
  if (statusDiff !== 0) return statusDiff;
  const completedDiff = (a.completedChapters ?? -1) - (b.completedChapters ?? -1);
  if (completedDiff !== 0) return completedDiff;
  const aClaimed = a.claimedBy ?? '';
  const bClaimed = b.claimedBy ?? '';
  if (aClaimed !== bClaimed) return aClaimed > bClaimed ? 1 : -1;
  return (a.leaseExpiresAt ?? 0) - (b.leaseExpiresAt ?? 0);
}

export function desktopComputeJobId(
  kind: DesktopComputeJobKind,
  bookId: string,
  qualifier?: string,
): string {
  return qualifier ? `${kind}:${bookId}:${qualifier}` : `${kind}:${bookId}`;
}

export function normalizeDesktopComputeJobStore(
  raw: unknown,
  now = Date.now(),
): DesktopComputeJobStore {
  const input = raw && typeof raw === 'object' ? (raw as Partial<DesktopComputeJobStore>) : null;
  const rawJobs = Array.isArray(input?.jobs) ? input.jobs : [];
  const removedJobs = new Map<string, number>();
  const rawRemoved = input?.removedJobs && typeof input.removedJobs === 'object'
    ? input.removedJobs as Record<string, unknown>
    : {};
  for (const [id, at] of Object.entries(rawRemoved)) {
    if (!id || typeof at !== 'number' || !Number.isFinite(at)) continue;
    if (now - at > REMOVED_JOB_TTL_MS) continue;
    removedJobs.set(id, at);
  }
  const byId = new Map<string, DesktopComputeJob>();
  for (const item of rawJobs) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<DesktopComputeJob>;
    if (
      typeof candidate.id !== 'string' || !candidate.id ||
      typeof candidate.kind !== 'string' || !VALID_KINDS.has(candidate.kind as DesktopComputeJobKind) ||
      typeof candidate.bookId !== 'string' || !candidate.bookId ||
      !['pending', 'running', 'paused', 'done', 'failed', 'cancelled'].includes(String(candidate.status))
    ) {
      continue;
    }
    if (
      (candidate.kind === 'youtube_transcript' || candidate.kind === 'youtube_download')
      && (typeof candidate.videoId !== 'string' || !candidate.videoId)
    ) {
      continue;
    }
    if (candidate.kind === 'book_translation' && (typeof candidate.targetLanguage !== 'string' || !candidate.targetLanguage)) {
      continue;
    }
    if (candidate.kind === 'book_audiobook' && (typeof candidate.audiobookPackId !== 'string' || !candidate.audiobookPackId)) {
      continue;
    }
    const createdAt = typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
      ? candidate.createdAt
      : now;
    const updatedAt = typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
      ? Math.max(createdAt, candidate.updatedAt)
      : createdAt;
    if (
      (candidate.status === 'done' || candidate.status === 'failed' || candidate.status === 'cancelled') &&
      candidate.kind !== 'book_audiobook' &&
      now - updatedAt > FINISHED_JOB_TTL_MS
    ) {
      continue;
    }
    const normalized: DesktopComputeJob = {
      id: candidate.id,
      kind: candidate.kind as DesktopComputeJobKind,
      bookId: candidate.bookId,
      bookTitle: typeof candidate.bookTitle === 'string' ? candidate.bookTitle : '',
      status: candidate.status as DesktopComputeJobStatus,
      createdAt,
      updatedAt,
      ...(candidate.requestedBy ? { requestedBy: candidate.requestedBy } : {}),
      ...(typeof candidate.preferredDesktop === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(candidate.preferredDesktop.trim())
        ? { preferredDesktop: candidate.preferredDesktop.trim() }
        : {}),
      ...(typeof candidate.claimedBy === 'string' && candidate.claimedBy ? { claimedBy: candidate.claimedBy } : {}),
      ...(typeof candidate.leaseExpiresAt === 'number' && Number.isFinite(candidate.leaseExpiresAt)
        ? { leaseExpiresAt: candidate.leaseExpiresAt }
        : {}),
      ...(candidate.completedBy ? { completedBy: candidate.completedBy } : {}),
      ...(typeof candidate.error === 'string' && candidate.error ? { error: candidate.error } : {}),
      ...(typeof candidate.videoId === 'string' && candidate.videoId ? { videoId: candidate.videoId } : {}),
      ...(typeof candidate.cueCount === 'number' ? { cueCount: candidate.cueCount } : {}),
      ...(typeof candidate.targetLanguage === 'string' && candidate.targetLanguage
        ? { targetLanguage: candidate.targetLanguage }
        : {}),
      ...(typeof candidate.translationEngine === 'string' && candidate.translationEngine
        ? { translationEngine: candidate.translationEngine }
        : {}),
      ...(typeof candidate.translationModel === 'string' && candidate.translationModel
        ? { translationModel: candidate.translationModel.slice(0, 80) }
        : {}),
      ...(typeof candidate.translationGlossaryCount === 'number' && Number.isFinite(candidate.translationGlossaryCount) && candidate.translationGlossaryCount >= 0
        ? { translationGlossaryCount: Math.floor(candidate.translationGlossaryCount) }
        : {}),
      ...(typeof candidate.translationPackId === 'string' && candidate.translationPackId
        ? { translationPackId: candidate.translationPackId.slice(0, 64) }
        : {}),
      ...(typeof candidate.audiobookPackId === 'string' && candidate.audiobookPackId
        ? { audiobookPackId: candidate.audiobookPackId }
        : {}),
      ...(candidate.audiobookEngine === 'local_zipvoice' || candidate.audiobookEngine === 'edge'
        ? { audiobookEngine: candidate.audiobookEngine }
        : {}),
      ...(typeof candidate.audiobookVoice === 'string' && candidate.audiobookVoice
        ? { audiobookVoice: candidate.audiobookVoice }
        : {}),
      ...(typeof candidate.audiobookVoiceLabel === 'string' && candidate.audiobookVoiceLabel
        ? { audiobookVoiceLabel: candidate.audiobookVoiceLabel }
        : {}),
      ...(candidate.audiobookLanguage !== undefined
        ? { audiobookLanguage: candidate.audiobookLanguage }
        : {}),
      ...(typeof candidate.audiobookQuality === 'string' && candidate.audiobookQuality
        ? { audiobookQuality: candidate.audiobookQuality.slice(0, 24) }
        : {}),
      ...(typeof candidate.audiobookModelVariant === 'string' && candidate.audiobookModelVariant
        ? { audiobookModelVariant: candidate.audiobookModelVariant.slice(0, 24) }
        : {}),
      ...(Array.isArray(candidate.audiobookChapterIndices)
        ? {
            audiobookChapterIndices: candidate.audiobookChapterIndices.filter(
              (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0,
            ),
          }
        : {}),
      ...(typeof candidate.totalBytes === 'number' && Number.isFinite(candidate.totalBytes)
        ? { totalBytes: candidate.totalBytes }
        : {}),
      ...(typeof candidate.manifestAssetName === 'string' && candidate.manifestAssetName
        ? { manifestAssetName: candidate.manifestAssetName }
        : {}),
      ...(typeof candidate.completedChapters === 'number' && Number.isFinite(candidate.completedChapters)
        ? { completedChapters: candidate.completedChapters }
        : {}),
      ...(typeof candidate.totalChapters === 'number' && Number.isFinite(candidate.totalChapters)
        ? { totalChapters: candidate.totalChapters }
        : {}),
    };
    const existing = byId.get(normalized.id);
    if (!existing || compareDesktopJobPrecedence(normalized, existing) > 0) {
      byId.set(normalized.id, normalized);
    }
  }
  for (const [id, removedAt] of Array.from(removedJobs.entries())) {
    const job = byId.get(id);
    if (!job) continue;
    // A removal hides the record until the same job is genuinely started again
    // (a newer request), so clearing finished jobs doesn't come back on sync.
    if (job.status === 'pending' && job.updatedAt > removedAt) {
      removedJobs.delete(id);
    } else {
      byId.delete(id);
    }
  }
  const jobs = Array.from(byId.values())
    .sort((a, b) => compareDesktopJobPrecedence(b, a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, MAX_STORED_JOBS);
  const maxJobUpdated = jobs.reduce((max, job) => Math.max(max, job.updatedAt), 0);
  const storeUpdated = typeof input?.updatedAt === 'number' && Number.isFinite(input.updatedAt)
    ? Math.max(input.updatedAt, maxJobUpdated)
    : maxJobUpdated;
  const keptRemoved = Array.from(removedJobs.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_REMOVED_JOBS);
  return {
    updatedAt: storeUpdated,
    jobs,
    ...(keptRemoved.length ? { removedJobs: Object.fromEntries(keptRemoved) } : {}),
  };
}

export function mergeDesktopComputeJobStores(
  a: unknown,
  b: unknown,
  now = Date.now(),
): DesktopComputeJobStore {
  const left = normalizeDesktopComputeJobStore(a, now);
  const right = normalizeDesktopComputeJobStore(b, now);
  const removedJobs: Record<string, number> = { ...(left.removedJobs ?? {}) };
  for (const [id, at] of Object.entries(right.removedJobs ?? {})) {
    removedJobs[id] = Math.max(removedJobs[id] ?? 0, at);
  }
  return normalizeDesktopComputeJobStore(
    {
      updatedAt: Math.max(left.updatedAt, right.updatedAt),
      jobs: [...left.jobs, ...right.jobs],
      ...(Object.keys(removedJobs).length ? { removedJobs } : {}),
    },
    now,
  );
}

export function upsertDesktopComputeJob(
  store: DesktopComputeJobStore,
  job: DesktopComputeJob,
  now = Date.now(),
): DesktopComputeJobStore {
  return normalizeDesktopComputeJobStore(
    {
      updatedAt: Math.max(store.updatedAt, job.updatedAt, now),
      jobs: [...store.jobs.filter((entry) => entry.id !== job.id), job],
      ...(store.removedJobs && Object.keys(store.removedJobs).length
        ? { removedJobs: store.removedJobs }
        : {}),
    },
    now,
  );
}

export function findDesktopComputeJobForBook(
  store: DesktopComputeJobStore,
  bookId: string,
  kind: DesktopComputeJobKind = 'youtube_transcript',
  qualifier?: string,
): DesktopComputeJob | undefined {
  if (qualifier) {
    const id = desktopComputeJobId(kind, bookId, qualifier);
    return store.jobs.find((job) => job.id === id);
  }
  const exact = store.jobs.find((job) => job.id === desktopComputeJobId(kind, bookId));
  if (exact) return exact;
  return store.jobs.find((job) => job.bookId === bookId && job.kind === kind);
}

/**
 * Hide these jobs on every device. A pending row comes back only when its
 * request is newer than the removal, which is a person asking again.
 */
export function rememberRemovedDesktopJobs(
  store: DesktopComputeJobStore,
  jobIds: readonly string[],
  removedAt: number,
): DesktopComputeJobStore {
  const removedJobs = { ...(store.removedJobs ?? {}) };
  for (const id of jobIds) {
    if (!id) continue;
    removedJobs[id] = Math.max(removedAt, removedJobs[id] ?? 0);
  }
  return normalizeDesktopComputeJobStore({
    updatedAt: Math.max(store.updatedAt, removedAt),
    jobs: store.jobs,
    ...(Object.keys(removedJobs).length ? { removedJobs } : {}),
  }, removedAt);
}

export function listDesktopComputeJobsForBook(
  store: DesktopComputeJobStore,
  bookId: string,
  kind?: DesktopComputeJobKind,
): DesktopComputeJob[] {
  return store.jobs.filter((job) => job.bookId === bookId && (!kind || job.kind === kind));
}

export function isClaimableDesktopJob(
  job: DesktopComputeJob,
  now = Date.now(),
  localDeviceId?: string,
): boolean {
  if (job.status === 'pending') return true;
  if (job.status === 'running') {
    if (localDeviceId && job.claimedBy === localDeviceId) return true;
    if (typeof job.leaseExpiresAt === 'number' && Number.isFinite(job.leaseExpiresAt)) {
      return job.leaseExpiresAt <= now;
    }
    return now - job.updatedAt > STALE_RUNNING_JOB_MS;
  }
  return false;
}
