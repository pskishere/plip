import { getDesktopComputeJobsStore, saveDesktopComputeJobsStore } from '../storage/db';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../native/tauriBridge';
import {
  desktopComputeJobId,
  findDesktopComputeJobForBook,
  isClaimableDesktopJob,
  listDesktopComputeJobsForBook,
  normalizeDesktopComputeJobStore,
  upsertDesktopComputeJob,
  type DesktopComputeJob,
  type DesktopComputeJobKind,
  type DesktopComputeJobStatus,
  type DesktopComputeJobStore,
  type DesktopComputeOrigin,
} from './desktopComputeJobsCore';

export * from './desktopComputeJobsCore';

export const DESKTOP_JOBS_CHANGED_EVENT = 'plip:desktop-jobs-changed';

export function canRunDesktopComputeJobs(): boolean {
  return isTauriApp() && !isIosRuntime() && !isAndroidRuntime();
}

/**
 * Whether this device should hand a YouTube transcript job to the desktop
 * instead of doing the work itself. Phones can never download the video or
 * run the local recogniser, so they always delegate: when a desktop is
 * online the queue is answered right away, and with none in sight the job
 * waits in the cloud queue for the next time one opens the app.
 */
export function shouldDelegateYoutubeTranscript(): boolean {
  return isIosRuntime() || isAndroidRuntime();
}

export function currentComputeOrigin(): DesktopComputeOrigin {
  if (isIosRuntime()) return 'ios';
  if (isAndroidRuntime()) return 'android';
  if (isTauriApp()) return 'desktop';
  return 'web';
}

function notifyJobsChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(DESKTOP_JOBS_CHANGED_EVENT));
  }
}

export function requestCloudSyncWithJobEvent(
  type?: 'job.requested' | 'job.completed' | 'job.failed' | 'job.cancelled',
  payload?: Record<string, unknown>,
) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('plip:request-cloud-sync', {
      detail: {
        notifyPeers: true,
        ...(type ? { jobEvent: { type, payload: payload ?? {} } } : {}),
      },
    }),
  );
}

/**
 * Deterministic short ID for an audiobook offline pack so desktop & phone
 * reference the exact same cloud manifest and local directory.
 */
export function buildAudiobookPackId(params: {
  bookId: string;
  engine: 'local_zipvoice' | 'edge';
  voice: string;
  language?: string | null;
}): string {
  const key = `${params.bookId}|${params.engine}|${params.voice}|${params.language ?? 'source'}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i += 1) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `ab_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export async function loadDesktopComputeJobs(): Promise<DesktopComputeJobStore> {
  const raw = await getDesktopComputeJobsStore();
  return normalizeDesktopComputeJobStore(raw);
}

export async function enqueueDesktopYoutubeTranscriptJob(params: {
  bookId: string;
  bookTitle: string;
  videoId: string;
}): Promise<DesktopComputeJob> {
  const store = await loadDesktopComputeJobs();
  const now = Date.now();
  const id = desktopComputeJobId('youtube_transcript', params.bookId);
  const existing = store.jobs.find((job) => job.id === id);
  if (existing && (existing.status === 'pending' || existing.status === 'running')) {
    return existing;
  }
  const job: DesktopComputeJob = {
    id,
    kind: 'youtube_transcript',
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    videoId: params.videoId,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    requestedBy: currentComputeOrigin(),
  };
  const next = upsertDesktopComputeJob(store, job, now);
  await saveDesktopComputeJobsStore(next);
  notifyJobsChanged();
  requestCloudSyncWithJobEvent('job.requested', { jobId: job.id, kind: job.kind, bookId: job.bookId, requestedBy: currentComputeOrigin() });
  return job;
}

export async function enqueueDesktopBookTranslationJob(params: {
  bookId: string;
  bookTitle: string;
  targetLanguage: string;
  translationEngine?: string;
  totalChapters?: number;
}): Promise<DesktopComputeJob> {
  const store = await loadDesktopComputeJobs();
  const now = Date.now();
  const id = desktopComputeJobId('book_translation', params.bookId, params.targetLanguage);
  const existing = store.jobs.find((job) => job.id === id);
  if (existing && (existing.status === 'pending' || existing.status === 'running')) {
    return existing;
  }
  const job: DesktopComputeJob = {
    id,
    kind: 'book_translation',
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    targetLanguage: params.targetLanguage,
    translationEngine: params.translationEngine,
    completedChapters: 0,
    totalChapters: params.totalChapters,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    requestedBy: currentComputeOrigin(),
  };
  const next = upsertDesktopComputeJob(store, job, now);
  await saveDesktopComputeJobsStore(next);
  notifyJobsChanged();
  requestCloudSyncWithJobEvent('job.requested', { jobId: job.id, kind: job.kind, bookId: job.bookId, requestedBy: currentComputeOrigin() });
  return job;
}

export async function enqueueDesktopAudiobookPackJob(params: {
  bookId: string;
  bookTitle: string;
  engine: 'local_zipvoice' | 'edge';
  voice: string;
  voiceLabel: string;
  language: string | null;
  chapterIndices?: number[];
  totalChapters?: number;
}): Promise<DesktopComputeJob> {
  const store = await loadDesktopComputeJobs();
  const now = Date.now();
  const packId = buildAudiobookPackId({
    bookId: params.bookId,
    engine: params.engine,
    voice: params.voice,
    language: params.language,
  });
  const id = desktopComputeJobId('book_audiobook', params.bookId, packId);
  const existing = store.jobs.find((job) => job.id === id);
  if (existing && (existing.status === 'pending' || existing.status === 'running')) {
    return existing;
  }
  const job: DesktopComputeJob = {
    id,
    kind: 'book_audiobook',
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    audiobookPackId: packId,
    audiobookEngine: params.engine,
    audiobookVoice: params.voice,
    audiobookVoiceLabel: params.voiceLabel,
    audiobookLanguage: params.language,
    audiobookChapterIndices: params.chapterIndices?.length ? params.chapterIndices : undefined,
    completedChapters: 0,
    totalChapters: params.chapterIndices?.length || params.totalChapters,
    manifestAssetName: `plip-audiobook-v1-${packId}-manifest.json`,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    requestedBy: currentComputeOrigin(),
  };
  const next = upsertDesktopComputeJob(store, job, now);
  await saveDesktopComputeJobsStore(next);
  notifyJobsChanged();
  requestCloudSyncWithJobEvent('job.requested', { jobId: job.id, kind: job.kind, bookId: job.bookId, requestedBy: currentComputeOrigin() });
  return job;
}

export async function updateDesktopComputeJobStatus(
  jobId: string,
  patch: {
    status: DesktopComputeJobStatus;
    cueCount?: number;
    completedChapters?: number;
    totalChapters?: number;
    totalBytes?: number;
    manifestAssetName?: string;
    claimedBy?: string;
    completedBy?: string;
    error?: string;
  },
): Promise<DesktopComputeJob | null> {
  const store = await loadDesktopComputeJobs();
  const existing = store.jobs.find((job) => job.id === jobId);
  if (!existing) return null;
  const now = Math.max(Date.now(), existing.updatedAt + 1);
  const updated: DesktopComputeJob = {
    ...existing,
    status: patch.status,
    updatedAt: now,
    ...(patch.cueCount !== undefined ? { cueCount: patch.cueCount } : {}),
    ...(patch.completedChapters !== undefined ? { completedChapters: patch.completedChapters } : {}),
    ...(patch.totalChapters !== undefined ? { totalChapters: patch.totalChapters } : {}),
    ...(patch.totalBytes !== undefined ? { totalBytes: patch.totalBytes } : {}),
    ...(patch.manifestAssetName !== undefined ? { manifestAssetName: patch.manifestAssetName } : {}),
    ...(patch.claimedBy !== undefined ? { claimedBy: patch.claimedBy } : {}),
    ...(patch.completedBy !== undefined ? { completedBy: patch.completedBy } : {}),
    error: patch.status === 'failed' ? patch.error : undefined,
  };
  const next = upsertDesktopComputeJob(store, updated, now);
  await saveDesktopComputeJobsStore(next);
  notifyJobsChanged();
  return updated;
}

export async function cancelDesktopComputeJob(jobId: string): Promise<DesktopComputeJob | null> {
  const updated = await updateDesktopComputeJobStatus(jobId, {
    status: 'cancelled',
    claimedBy: '',
  });
  if (updated) {
    requestCloudSyncWithJobEvent('job.cancelled', {
      jobId: updated.id,
      kind: updated.kind,
      bookId: updated.bookId,
    });
  }
  return updated;
}

export async function retryDesktopComputeJob(jobId: string): Promise<DesktopComputeJob | null> {
  const updated = await updateDesktopComputeJobStatus(jobId, {
    status: 'pending',
    claimedBy: '',
    error: undefined,
  });
  if (updated) {
    requestCloudSyncWithJobEvent('job.requested', {
      jobId: updated.id,
      kind: updated.kind,
      bookId: updated.bookId,
    });
  }
  return updated;
}

export async function getDesktopComputeJobForBook(
  bookId: string,
  kind: DesktopComputeJobKind = 'youtube_transcript',
  qualifier?: string,
): Promise<DesktopComputeJob | undefined> {
  const store = await loadDesktopComputeJobs();
  return findDesktopComputeJobForBook(store, bookId, kind, qualifier);
}

export async function getDesktopComputeJobsForBook(
  bookId: string,
  kind?: DesktopComputeJobKind,
): Promise<DesktopComputeJob[]> {
  const store = await loadDesktopComputeJobs();
  return listDesktopComputeJobsForBook(store, bookId, kind);
}

export async function listClaimableDesktopComputeJobs(localDeviceId?: string): Promise<DesktopComputeJob[]> {
  const store = await loadDesktopComputeJobs();
  const now = Date.now();
  return store.jobs
    .filter((job) => isClaimableDesktopJob(job, now, localDeviceId))
    .sort((a, b) => a.createdAt - b.createdAt);
}

function isFinishedJob(job: DesktopComputeJob): boolean {
  return job.status === 'done' || job.status === 'failed' || job.status === 'cancelled';
}

/**
 * Takes a finished job out of the list on every device. Active jobs can't be
 * removed — they have to be cancelled first.
 */
export async function removeDesktopComputeJob(jobId: string): Promise<boolean> {
  const store = await loadDesktopComputeJobs();
  const job = store.jobs.find((entry) => entry.id === jobId);
  if (!job || !isFinishedJob(job)) return false;
  const now = Date.now();
  const removedAt = Math.max(now, job.updatedAt);
  const next = normalizeDesktopComputeJobStore(
    {
      updatedAt: removedAt,
      jobs: store.jobs.filter((entry) => entry.id !== jobId),
      removedJobs: { ...(store.removedJobs ?? {}), [jobId]: removedAt },
    },
    now,
  );
  await saveDesktopComputeJobsStore(next);
  notifyJobsChanged();
  requestCloudSyncWithJobEvent();
  return true;
}

/** Clears every finished job record; active jobs are left alone. */
export async function clearFinishedDesktopComputeJobs(): Promise<number> {
  const store = await loadDesktopComputeJobs();
  const finished = store.jobs.filter(isFinishedJob);
  if (finished.length === 0) return 0;
  const now = Date.now();
  const removedJobs = { ...(store.removedJobs ?? {}) };
  let newest = now;
  for (const job of finished) {
    const removedAt = Math.max(now, job.updatedAt);
    removedJobs[job.id] = removedAt;
    newest = Math.max(newest, removedAt);
  }
  const next = normalizeDesktopComputeJobStore(
    {
      updatedAt: newest,
      jobs: store.jobs.filter((job) => !isFinishedJob(job)),
      removedJobs,
    },
    now,
  );
  await saveDesktopComputeJobsStore(next);
  notifyJobsChanged();
  requestCloudSyncWithJobEvent();
  return finished.length;
}
