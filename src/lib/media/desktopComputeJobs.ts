import type { TranslationLanguage } from '../ai/bookTranslation';
import { cancelOfflineAudiobookBuild, deleteOfflineAudiobookPack } from '../audio/offlineAudiobook';
import { isCloudDriveConnected, useCloudDriveConnected } from '../cloudConnectionState';
import { IMAGE_SPREAD_FORMATS } from '../parsers/bookFormats';
import {
  getBook,
  getBookChapter,
  getChapterTranslation,
  getDesktopComputeJobsStore,
  saveDesktopComputeJobsStore,
} from '../storage/db';
import { emitDeviceEvent } from './deviceEventBus';
import { getPreferredDesktopDeviceId } from './desktopComputeRouting';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../native/tauriBridge';
import {
  desktopComputeJobId,
  findDesktopComputeJobForBook,
  isClaimableDesktopJob,
  JOB_LEASE_MS,
  listDesktopComputeJobsForBook,
  normalizeDesktopComputeJobStore,
  rememberRemovedDesktopJobs,
  upsertDesktopComputeJob,
  type DesktopComputeJob,
  type DesktopComputeJobKind,
  type DesktopComputeJobStatus,
  type DesktopComputeJobStore,
  type DesktopComputeOrigin,
} from './desktopComputeJobsCore';

export * from './desktopComputeJobsCore';
export { isCloudDriveConnected, useCloudDriveConnected };

export const DESKTOP_JOBS_CHANGED_EVENT = 'plip:desktop-jobs-changed';

export function canRunDesktopComputeJobs(): boolean {
  return isTauriApp() && !isIosRuntime() && !isAndroidRuntime();
}

/**
 * Whether this device should hand a YouTube transcript job to the desktop
 * instead of doing the work itself. Phones can never download the video or
 * run the local recogniser, so they delegate only when the cloud drive is
 * signed in: with a desktop online the queue is answered right away, and
 * otherwise the job waits in the cloud queue for the next time one opens.
 */
export function shouldDelegateYoutubeTranscript(): boolean {
  return (isIosRuntime() || isAndroidRuntime()) && isCloudDriveConnected();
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

function requestCloudSyncWithJobEvent(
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
  quality?: string | null;
}): string {
  const qualityPart =
    params.engine === 'local_zipvoice'
      ? `|q=${params.quality || 'balanced'}`
      : '';
  const key = `${params.bookId}|${params.engine}|${params.voice}|${params.language ?? 'source'}${qualityPart}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i += 1) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `ab_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

let jobStoreMutationQueue: Promise<unknown> = Promise.resolve();

function serializeJobStoreMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = jobStoreMutationQueue.then(fn, fn);
  jobStoreMutationQueue = next.then(() => undefined, () => undefined);
  return next;
}

export async function loadDesktopComputeJobs(): Promise<DesktopComputeJobStore> {
  const raw = await getDesktopComputeJobsStore();
  return normalizeDesktopComputeJobStore(raw);
}

/** Save a new job, or return the one already waiting or running with the same id. */
async function commitEnqueuedJob(
  id: string,
  build: (now: number) => DesktopComputeJob,
): Promise<DesktopComputeJob> {
  return serializeJobStoreMutation(async () => {
    const store = await loadDesktopComputeJobs();
    const existing = store.jobs.find((job) => job.id === id);
    if (existing && (existing.status === 'pending' || existing.status === 'running' || existing.status === 'paused')) {
      return existing;
    }
    const now = Math.max(Date.now(), (store.removedJobs?.[id] ?? 0) + 1);
    const built = build(now);
    const preferredDesktop = !canRunDesktopComputeJobs()
      ? (built.preferredDesktop ?? getPreferredDesktopDeviceId() ?? undefined)
      : built.preferredDesktop;
    const job: DesktopComputeJob = preferredDesktop
      ? { ...built, preferredDesktop }
      : built;
    const next = upsertDesktopComputeJob(store, job, now);
    await saveDesktopComputeJobsStore(next);
    notifyJobsChanged();
    requestCloudSyncWithJobEvent('job.requested', {
      jobId: job.id,
      kind: job.kind,
      bookId: job.bookId,
      requestedBy: job.requestedBy,
    });
    return job;
  });
}

export async function enqueueDesktopYoutubeTranscriptJob(params: {
  bookId: string;
  bookTitle: string;
  videoId: string;
}): Promise<DesktopComputeJob> {
  const id = desktopComputeJobId('youtube_transcript', params.bookId);
  return commitEnqueuedJob(id, (now) => ({
    id,
    kind: 'youtube_transcript',
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    videoId: params.videoId,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    requestedBy: currentComputeOrigin(),
  }));
}

export async function enqueueDesktopYoutubeDownloadJob(params: {
  bookId: string;
  bookTitle: string;
  videoId: string;
}): Promise<DesktopComputeJob> {
  const id = desktopComputeJobId('youtube_download', params.bookId);
  return commitEnqueuedJob(id, (now) => ({
    id,
    kind: 'youtube_download',
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    videoId: params.videoId,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    requestedBy: currentComputeOrigin(),
  }));
}

export async function enqueueDesktopBookTranslationJob(params: {
  bookId: string;
  bookTitle: string;
  targetLanguage: string;
  translationEngine?: string;
  translationModel?: string;
  translationGlossaryCount?: number;
  translationPackId?: string;
  totalChapters?: number;
}): Promise<DesktopComputeJob> {
  // A comic has pictures, not paragraphs. Queuing it only fails later.
  // A shelf that cannot be read (tests, a closed database) does not block a
  // real book: the worker still refuses image books it can see.
  try {
    const book = await getBook(params.bookId);
    if (book && (book.localComicArchive || IMAGE_SPREAD_FORMATS.has(book.format))) {
      throw new Error('Image books are not translated');
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Image books are not translated') throw error;
  }
  const normalizedPackId = params.translationPackId && params.translationPackId !== 'default'
    ? params.translationPackId.slice(0, 64)
    : undefined;
  const id = normalizedPackId
    ? desktopComputeJobId('book_translation', params.bookId, `${params.targetLanguage}:${normalizedPackId}`)
    : desktopComputeJobId('book_translation', params.bookId, params.targetLanguage);
  return commitEnqueuedJob(id, (now) => ({
    id,
    kind: 'book_translation',
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    targetLanguage: params.targetLanguage,
    translationEngine: params.translationEngine,
    ...(params.translationModel ? { translationModel: params.translationModel } : {}),
    ...(params.translationGlossaryCount ? { translationGlossaryCount: params.translationGlossaryCount } : {}),
    ...(normalizedPackId ? { translationPackId: normalizedPackId } : {}),
    completedChapters: 0,
    totalChapters: params.totalChapters,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    requestedBy: currentComputeOrigin(),
  }));
}

export async function enqueueDesktopAudiobookPackJob(params: {
  bookId: string;
  bookTitle: string;
  engine: 'local_zipvoice' | 'edge';
  voice: string;
  voiceLabel: string;
  language: string | null;
  quality?: string;
  modelVariant?: string;
  chapterIndices?: number[];
  totalChapters?: number;
}): Promise<DesktopComputeJob> {
  const packId = buildAudiobookPackId({
    bookId: params.bookId,
    engine: params.engine,
    voice: params.voice,
    language: params.language,
    quality: params.quality,
  });
  const id = desktopComputeJobId('book_audiobook', params.bookId, packId);
  return commitEnqueuedJob(id, (now) => ({
    id,
    kind: 'book_audiobook',
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    audiobookPackId: packId,
    audiobookEngine: params.engine,
    audiobookVoice: params.voice,
    audiobookVoiceLabel: params.voiceLabel,
    audiobookLanguage: params.language,
    ...(params.quality ? { audiobookQuality: params.quality } : {}),
    ...(params.modelVariant ? { audiobookModelVariant: params.modelVariant } : {}),
    audiobookChapterIndices: params.chapterIndices?.length ? params.chapterIndices : undefined,
    completedChapters: 0,
    totalChapters: params.chapterIndices?.length || params.totalChapters,
    manifestAssetName: `plip-audiobook-v1-${packId}-manifest.json`,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    requestedBy: currentComputeOrigin(),
  }));
}

export async function updateDesktopComputeJobStatus(
  jobId: string,
  patch: {
    status: DesktopComputeJobStatus;
    cueCount?: number;
    completedChapters?: number;
    totalChapters?: number;
    totalBytes?: number;
    translationEngine?: string;
    translationModel?: string;
    translationGlossaryCount?: number;
    translationPackId?: string;
    audiobookEngine?: 'local_zipvoice' | 'edge';
    audiobookVoice?: string;
    audiobookVoiceLabel?: string;
    audiobookQuality?: string | null;
    audiobookModelVariant?: string | null;
    manifestAssetName?: string;
    claimedBy?: string;
    leaseExpiresAt?: number | null;
    completedBy?: string;
    error?: string;
  },
): Promise<DesktopComputeJob | null> {
  return serializeJobStoreMutation(async () => {
    const store = await loadDesktopComputeJobs();
    const existing = store.jobs.find((job) => job.id === jobId);
    if (!existing) return null;
    const now = Math.max(Date.now(), existing.updatedAt + 1);
    let nextLeaseExpiresAt: number | undefined;
    if (patch.status === 'running') {
      if ('leaseExpiresAt' in patch) {
        nextLeaseExpiresAt =
          typeof patch.leaseExpiresAt === 'number' && Number.isFinite(patch.leaseExpiresAt)
            ? patch.leaseExpiresAt
            : undefined;
      } else {
        nextLeaseExpiresAt = now + JOB_LEASE_MS;
      }
    }
    const {
      leaseExpiresAt: _prevLease,
      audiobookQuality: prevAudiobookQuality,
      audiobookModelVariant: prevAudiobookModelVariant,
      ...restExisting
    } = existing;
    const nextAudiobookQuality = 'audiobookQuality' in patch
      ? (patch.audiobookQuality ?? undefined)
      : prevAudiobookQuality;
    const nextAudiobookModelVariant = 'audiobookModelVariant' in patch
      ? (patch.audiobookModelVariant ?? undefined)
      : prevAudiobookModelVariant;
    const updated: DesktopComputeJob = {
      ...restExisting,
      status: patch.status,
      updatedAt: now,
      ...(patch.cueCount !== undefined ? { cueCount: patch.cueCount } : {}),
      ...(patch.completedChapters !== undefined ? { completedChapters: patch.completedChapters } : {}),
      ...(patch.totalChapters !== undefined ? { totalChapters: patch.totalChapters } : {}),
      ...(patch.totalBytes !== undefined ? { totalBytes: patch.totalBytes } : {}),
      ...(patch.translationEngine !== undefined ? { translationEngine: patch.translationEngine } : {}),
      ...(patch.translationModel !== undefined ? { translationModel: patch.translationModel } : {}),
      ...(patch.translationGlossaryCount !== undefined ? { translationGlossaryCount: patch.translationGlossaryCount } : {}),
      ...(patch.translationPackId !== undefined
        ? { translationPackId: patch.translationPackId ? patch.translationPackId.slice(0, 64) : undefined }
        : {}),
      ...(patch.audiobookEngine !== undefined ? { audiobookEngine: patch.audiobookEngine } : {}),
      ...(patch.audiobookVoice !== undefined ? { audiobookVoice: patch.audiobookVoice } : {}),
      ...(patch.audiobookVoiceLabel !== undefined ? { audiobookVoiceLabel: patch.audiobookVoiceLabel } : {}),
      ...(nextAudiobookQuality !== undefined ? { audiobookQuality: nextAudiobookQuality } : {}),
      ...(nextAudiobookModelVariant !== undefined ? { audiobookModelVariant: nextAudiobookModelVariant } : {}),
      ...(patch.manifestAssetName !== undefined ? { manifestAssetName: patch.manifestAssetName } : {}),
      ...(patch.claimedBy !== undefined ? { claimedBy: patch.claimedBy } : {}),
      ...(nextLeaseExpiresAt !== undefined ? { leaseExpiresAt: nextLeaseExpiresAt } : {}),
      ...(patch.completedBy !== undefined ? { completedBy: patch.completedBy } : {}),
      error: patch.status === 'failed' ? patch.error : undefined,
    };
    const next = upsertDesktopComputeJob(store, updated, now);
    await saveDesktopComputeJobsStore(next);
    notifyJobsChanged();
    return updated;
  });
}

export async function renewDesktopComputeJobLease(
  jobId: string,
  claimedBy: string,
  now = Date.now(),
): Promise<DesktopComputeJob | null> {
  if (!jobId || !claimedBy || !Number.isFinite(now)) return null;
  return serializeJobStoreMutation(async () => {
    const store = await loadDesktopComputeJobs();
    const existing = store.jobs.find((job) => job.id === jobId);
    if (!existing || existing.status !== 'running' || existing.claimedBy !== claimedBy) {
      return null;
    }
    const updated: DesktopComputeJob = {
      ...existing,
      updatedAt: Math.max(existing.updatedAt, now),
      leaseExpiresAt: now + JOB_LEASE_MS,
    };
    const next = upsertDesktopComputeJob(store, updated, now);
    await saveDesktopComputeJobsStore(next);
    notifyJobsChanged();
    return updated;
  });
}

/** Stop a translation or audiobook job without throwing away saved chapters. */
export async function pauseDesktopComputeJob(jobId: string): Promise<DesktopComputeJob | null> {
  const store = await loadDesktopComputeJobs();
  const existing = store.jobs.find((job) => job.id === jobId);
  if (!existing || (existing.kind !== 'book_translation' && existing.kind !== 'book_audiobook')) {
    return existing ?? null;
  }
  if (existing.status !== 'running' && existing.status !== 'pending') return existing;
  const updated = await updateDesktopComputeJobStatus(jobId, {
    status: 'paused',
    claimedBy: '',
  });
  if (updated) {
    const payload = {
      jobId: updated.id,
      kind: updated.kind,
      bookId: updated.bookId,
      paused: true,
    };
    // Notify online desktops immediately so in-flight translation aborts without
    // waiting for the full cloud sidecar round-trip.
    void emitDeviceEvent('job.cancelled', payload);
    requestCloudSyncWithJobEvent('job.cancelled', payload);
  }
  return updated;
}

export async function cancelDesktopComputeJob(jobId: string): Promise<DesktopComputeJob | null> {
  const updated = await updateDesktopComputeJobStatus(jobId, {
    status: 'cancelled',
    claimedBy: '',
  });
  if (updated) {
    const payload = {
      jobId: updated.id,
      kind: updated.kind,
      bookId: updated.bookId,
    };
    // Signal online desktops right away so heavy TTS/translation stops immediately.
    void emitDeviceEvent('job.cancelled', payload);
    requestCloudSyncWithJobEvent('job.cancelled', payload);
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

/**
 * Whether a finished translation or transcript is already stored on this device.
 *
 * The job record and the result travel separately. A done job is not offline
 * reading until a translated chapter, or a real subtitle cue, is local.
 */
export async function desktopTextResultIsLocal(job: DesktopComputeJob): Promise<boolean> {
  if (job.status !== 'done') return false;
  if (job.kind === 'book_translation') {
    if (!job.targetLanguage) return false;
    const language = job.targetLanguage as TranslationLanguage;
    const last = Math.max(0, (job.totalChapters ?? 1) - 1);
    for (const index of new Set([0, last])) {
      const saved = await getChapterTranslation(job.bookId, index, language, job.translationPackId).catch(() => undefined);
      if (saved && Object.keys(saved.paragraphs ?? {}).length > 0) return true;
    }
    return false;
  }
  if (job.kind === 'youtube_transcript') {
    const chapter = await getBookChapter(job.bookId, 0).catch(() => undefined);
    return Boolean(chapter?.blocks.some((block) => (
      block.type === 'paragraph'
      && !block.isPlaceholder
      && block.text.trim().length > 0
      && typeof block.cueStart === 'number'
    )));
  }
  return false;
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
 * Takes a job out of the list on every device. A job that is running has to be
 * cancelled first, so the desktop stops the work before the row disappears.
 */
export async function removeDesktopComputeJob(jobId: string): Promise<boolean> {
  return serializeJobStoreMutation(async () => {
    const store = await loadDesktopComputeJobs();
    const job = store.jobs.find((entry) => entry.id === jobId);
    if (!job || job.status === 'running') return false;
    const now = Date.now();
    const removedAt = Math.max(now, job.updatedAt);
    const next = rememberRemovedDesktopJobs(store, [jobId], removedAt);
    await saveDesktopComputeJobsStore(next);
    notifyJobsChanged();
    // The other device may not have this book, so a library sync alone never
    // carries the removal. Tell it directly; `removed` makes it drop the row
    // instead of leaving a cancelled one behind.
    void emitDeviceEvent('job.cancelled', {
      jobId,
      kind: job.kind,
      bookId: job.bookId,
      removed: true,
      removedAt,
    });
    requestCloudSyncWithJobEvent();
    return true;
  });
}

/** Clears every finished job record; active jobs are left alone. */
export async function clearFinishedDesktopComputeJobs(): Promise<number> {
  return serializeJobStoreMutation(async () => {
    const store = await loadDesktopComputeJobs();
    const finished = store.jobs.filter(isFinishedJob);
    if (finished.length === 0) return 0;
    const now = Date.now();
    let newest = now;
    const removedAtById = new Map<string, number>();
    for (const job of finished) {
      const removedAt = Math.max(now, job.updatedAt);
      removedAtById.set(job.id, removedAt);
      newest = Math.max(newest, removedAt);
    }
    const next = rememberRemovedDesktopJobs(store, [...removedAtById.keys()], newest);
    await saveDesktopComputeJobsStore(next);
    notifyJobsChanged();
    void emitDeviceEvent('job.cancelled', {
      jobIds: [...removedAtById.keys()],
      removed: true,
      removedAt: newest,
    });
    requestCloudSyncWithJobEvent();
    return finished.length;
  });
}

/**
 * Apply a removal that another device already made. Does not announce it
 * again, or the two devices would bounce the same event back and forth.
 */
export async function applyRemoteDesktopJobRemovals(jobIds: readonly string[], removedAt: number): Promise<void> {
  const ids = jobIds.filter((id) => typeof id === 'string' && id.length > 0);
  if (!ids.length || !Number.isFinite(removedAt)) return;
  return serializeJobStoreMutation(async () => {
    const store = await loadDesktopComputeJobs();
    const next = rememberRemovedDesktopJobs(store, ids, removedAt);
    await saveDesktopComputeJobsStore(next);
    notifyJobsChanged();
  });
}

/** Remove every task and offline audiobook that belongs to a deleted book. */
export async function clearDesktopComputeJobsForBook(bookId: string): Promise<void> {
  if (!bookId) return;
  const packIdsToDelete: string[] = [];
  await serializeJobStoreMutation(async () => {
    const store = await loadDesktopComputeJobs();
    const related = store.jobs.filter((job) => job.bookId === bookId);
    for (const job of related) {
      if (job.kind === 'book_audiobook' && job.audiobookPackId) {
        packIdsToDelete.push(job.audiobookPackId);
      }
    }
    if (!related.length) return;
    const now = Date.now();
    const removedJobs = { ...(store.removedJobs ?? {}) };
    for (const job of related) removedJobs[job.id] = Math.max(now, job.updatedAt);
    const next = normalizeDesktopComputeJobStore(
      {
        updatedAt: now,
        jobs: store.jobs.filter((job) => job.bookId !== bookId),
        removedJobs,
      },
      now,
    );
    await saveDesktopComputeJobsStore(next);
    notifyJobsChanged();
  });
  // Cancel local builds immediately and remove local/cloud audiobook packs in
  // the background so slow or unreachable WebDAV never blocks book deletion.
  for (const packId of packIdsToDelete) {
    void cancelOfflineAudiobookBuild(packId)
      .then(() => deleteOfflineAudiobookPack(packId, true))
      .catch(() => deleteOfflineAudiobookPack(packId, false).catch(() => {}));
  }
}
