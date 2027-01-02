// The desktop worker's queue policy, apart from the work itself.
//
// The worker is a React hook, which cannot be exercised directly in a test.
// Its decisions — which job to take next, when to stop, what a finished
// job means for the queue and for the other devices — are the part that can
// go wrong, so they live here where they can be checked.
//
// What is left in the hook is the plumbing: reading the queue, calling the
// translation and speech engines, and forwarding events.

import { IMAGE_SPREAD_FORMATS, type BookFormat } from '../parsers/bookFormats';
import { updateDesktopComputeJobStatus } from './desktopComputeJobs';
import { isEphemeralBookId } from '../books/ephemeralBook';
import type { DesktopComputeJob } from './desktopComputeJobsCore';
import { bookMediaPluginId } from './mediaSourceIdentity';

export interface QueueBook {
  id: string;
  title: string;
  format?: string;
  /** The original file is a comic archive, even when the shelf format differs. */
  localComicArchive?: boolean;
  /** External `.plipx` plugin that originated this media item (if any). */
  mediaPluginId?: string;
  /** Legacy YouTube video ID for books imported before `mediaPluginId` existed. */
  youtubeVideoId?: string;
}

/** Comics and other image books have no prose to translate. */
export function bookHasNoTranslation(book: Pick<QueueBook, 'format' | 'localComicArchive'> | undefined): boolean {
  if (!book) return false;
  if (book.localComicArchive) return true;
  return Boolean(book.format && IMAGE_SPREAD_FORMATS.has(book.format as BookFormat));
}

/**
 * A translation job for an image book. Audiobook and subtitle jobs are left
 * alone: only translation has nothing to do on a comic.
 */
export function isImageBookTranslation(
  job: { kind: string; bookId: string },
  books: QueueBook[] | null,
): boolean {
  if (job.kind !== 'book_translation' || !books) return false;
  return bookHasNoTranslation(books.find((item) => item.id === job.bookId));
}

/**
 * Tasks the list shows.
 *
 * Book translation, offline audiobook, subtitles, and video download,
 * including ephemeral items and comics. The worker still refuses those:
 * ephemeral items stay on the phone, and a comic has no prose to translate.
 */
export function isListedDesktopTask(job: { kind: string; bookId: string }): boolean {
  return job.kind === 'book_translation'
    || job.kind === 'book_audiobook'
    || job.kind === 'youtube_transcript'
    || job.kind === 'youtube_download';
}

/** Running first, then waiting, then finished. */
export function compareDesktopTaskOrder(
  a: { status: string; createdAt: number; updatedAt: number },
  b: { status: string; createdAt: number; updatedAt: number },
): number {
  const rank = (status: string) => (status === 'running' ? 0 : status === 'pending' ? 1 : 2);
  const byStatus = rank(a.status) - rank(b.status);
  if (byStatus !== 0) return byStatus;
  if (a.status === 'pending' || a.status === 'running') return a.createdAt - b.createdAt;
  return b.updatedAt - a.updatedAt;
}

export type JobBlockReason = 'ephemeral' | 'missing-book' | 'plugin-missing';

/**
 * Why a pending job should not look like work in progress.
 *
 * Ephemeral items stay on the phone. On a desktop, pass
 * the local shelf as `books`: a job whose book is not on this machine cannot
 * be claimed, and a source-media job whose originating `.plipx` plugin was
 * uninstalled stays paused until the plugin is reinstalled. Pass `null` on a
 * phone, which does not know the desktop's shelf and only hides ephemeral jobs.
 */
export function jobBlockReason(
  job: { bookId: string; kind?: string },
  books: QueueBook[] | null,
  installedPluginIds?: ReadonlySet<string>,
): JobBlockReason | null {
  if (isEphemeralBookId(job.bookId)) return 'ephemeral';
  if (books) {
    const book = books.find((item) => item.id === job.bookId);
    if (!book) return 'missing-book';
    const requiredPluginId = bookMediaPluginId(book);
    if (
      installedPluginIds
      && requiredPluginId
      && (job.kind === 'youtube_transcript' || job.kind === 'youtube_download')
      && !installedPluginIds.has(requiredPluginId)
    ) {
      return 'plugin-missing';
    }
  }
  return null;
}

/**
 * Whether a row should pulse as "in progress".
 *
 * Running work counts. A pending job counts only when this device expects
 * the desktop to claim it. Ephemeral items, books missing from a desktop shelf, and
 * source jobs whose plugin was uninstalled stay in the list but do not count.
 */
export function jobCountsAsInProgress(
  job: { kind: string; bookId: string; status: string },
  books: QueueBook[] | null,
  installedPluginIds?: ReadonlySet<string>,
): boolean {
  if (!isListedDesktopTask(job)) return false;
  if (job.status === 'running') return true;
  if (job.status !== 'pending') return false;
  return jobBlockReason(job, books, installedPluginIds) === null;
}

/**
 * Pending jobs this desktop would run if the book were already on the shelf.
 *
 * The shelf may simply be stale: the book can still be in the cloud. Callers
 * sync once, then ask again. Ephemeral items, comics, and plugin-missing jobs are not in
 * this list — syncing will not make them runnable.
 */
export function jobsWaitingForShelf<T extends { status: string; kind: string; bookId: string }>(
  jobs: T[],
  books: QueueBook[] | null,
  installedPluginIds?: ReadonlySet<string>,
): T[] {
  if (!books) return [];
  return jobs.filter((job) =>
    job.status === 'pending'
    && isListedDesktopTask(job)
    && !isImageBookTranslation(job, books)
    && jobBlockReason(job, books, installedPluginIds) === 'missing-book');
}

/** Fired after the desktop has synced once before skipping a missing book. */
export const DESKTOP_SHELF_CHECKED_EVENT = 'plip:desktop-shelf-checked';

export type DesktopWorkerLane = 'cpu' | 'io';

/**
 * Separate heavy local inference/synthesis (CPU/GPU-bound) from network-bound
 * video downloads, Edge TTS audiobook synthesis, and cloud LLM translation so
 * local model work never blocks network I/O jobs.
 */
export function desktopJobLane(job: {
  kind: string;
  translationEngine?: string;
  audiobookEngine?: string;
}): DesktopWorkerLane {
  if (job.kind === 'youtube_transcript') return 'cpu';
  if (job.kind === 'book_audiobook') {
    return job.audiobookEngine === 'edge' ? 'io' : 'cpu';
  }
  if (job.kind === 'book_translation' && job.translationEngine === 'hy_mt') return 'cpu';
  return 'io';
}

export function selectNextJob(
  claimable: DesktopComputeJob[],
  books: QueueBook[],
  installedPluginIds?: ReadonlySet<string>,
): DesktopComputeJob | null {
  const runnable = claimable.filter((job) =>
    isListedDesktopTask(job)
    && !isImageBookTranslation(job, books)
    && jobBlockReason(job, books, installedPluginIds) === null);
  if (runnable.length === 0) return null;
  return runnable.reduce((oldest, job) => (job.createdAt < oldest.createdAt ? job : oldest));
}

export function selectNextJobForLane(
  claimable: DesktopComputeJob[],
  books: QueueBook[],
  lane: DesktopWorkerLane,
  excludeJobIds?: ReadonlySet<string>,
  excludeBookIds?: ReadonlySet<string>,
  installedPluginIds?: ReadonlySet<string>,
): DesktopComputeJob | null {
  const filtered = claimable.filter((job) =>
    desktopJobLane(job) === lane
    && !excludeJobIds?.has(job.id)
    && !excludeBookIds?.has(job.bookId));
  return selectNextJob(filtered, books, installedPluginIds);
}

const WRAPPER_QUOTE_PAIRS: ReadonlyArray<[string, string]> = [
  ['《', '》'],
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['"', '"'],
  ["'", "'"],
];

/**
 * Compact, readable book or video title for short toast banners.
 *
 * Strips redundant outer brackets, shortens long titles at a natural subtitle
 * separator when the leading segment is meaningful, and clamps length so a
 * single YouTube title never covers half the screen.
 */
export function formatDesktopTaskTitle(raw: string, maxLength = 18): string {
  let text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  for (const [open, close] of WRAPPER_QUOTE_PAIRS) {
    if (
      text.length > open.length + close.length
      && text.startsWith(open)
      && text.endsWith(close)
      && !text.slice(open.length, -close.length).includes(close)
    ) {
      text = text.slice(open.length, -close.length).trim();
      break;
    }
  }

  // Avoid colliding with outer 《…》 brackets in Chinese toast templates.
  text = text.replace(/《/g, '〈').replace(/》/g, '〉');

  if (text.length > maxLength) {
    const sepMatch = text.match(/^(.+?)\s*[：:|｜]/);
    if (sepMatch) {
      const candidate = sepMatch[1]
        .replace(/\s*[（(][^）)]*[）)]?\s*$/, '')
        .trim();
      if (candidate.length >= 6 && candidate.length <= maxLength) {
        return candidate;
      }
    }
    const trimmed = text.replace(/\s*[（(][^）)]*[）)]?\s*$/, '').trim() || text;
    if (trimmed.length <= maxLength) return trimmed;
    return `${trimmed.slice(0, maxLength).trimEnd()}…`;
  }

  return text;
}

/**
 * Unique identity for one terminal state of a desktop job.
 *
 * Job IDs are deterministic per book/kind, so a retry reuses `job.id` with a
 * newer `updatedAt`. Keying on `id + updatedAt + status` stops the same
 * completion from re-announcing across restarts while still announcing retries.
 */
export function announcedDesktopJobToken(
  job: { id: string; updatedAt: number; status: string },
): string {
  return `${job.id}:${job.updatedAt}:${job.status}`;
}

/** Shared storage key for the timestamp of the latest finished task the user already viewed. */
export const DESKTOP_TRAY_SEEN_STORAGE_KEY = 'plip:desktop-tasks-tray-seen';

/** Ignore old finished jobs that predate this window on cold start / sync. */
export const MAX_ANNOUNCED_JOB_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The "a remote device just sent this" line is once per remote request.
 * Tasks started on desktop itself, resumed claims, and previously announced
 * tokens should not announce as incoming remote tasks.
 */
export function shouldAnnounceIncomingDesktopJob(
  job: { status: string; claimedBy?: string; requestedBy?: string },
  localDeviceId: string,
  alreadyAnnounced: boolean,
): boolean {
  if (alreadyAnnounced) return false;
  if (job.requestedBy === 'desktop') return false;
  if (job.status === 'running' && Boolean(localDeviceId) && job.claimedBy === localDeviceId) return false;
  return true;
}

/**
 * Whether a finished job is ready for the "it's done" toast.
 *
 * Translation and subtitles travel apart from the job record. The record can
 * say done while the chapters are still on their way, and that toast is said
 * only once, so it waits until the text is on this device. A failure, a
 * downloaded video, and a finished audiobook are told at once: none of those
 * is chapter text sitting in the library.
 */
export function finishedJobReadyToAnnounce(
  job: { status: string; kind: string },
  textIsLocal: boolean,
): boolean {
  if (job.status === 'failed') return true;
  if (job.status !== 'done') return false;
  if (job.kind === 'book_translation' || job.kind === 'youtube_transcript') return textIsLocal;
  return true;
}

export interface ShouldAnnounceFinishedJobOptions {
  job: {
    id: string;
    kind: string;
    status: string;
    requestedBy?: string;
    claimedBy?: string;
    updatedAt: number;
  };
  origin: string;
  onDesktop: boolean;
  localDeviceId?: string;
  textIsLocal: boolean;
  alreadyAnnounced: boolean;
  seenFinishedAt?: number;
  now?: number;
  maxAgeMs?: number;
}

/**
 * Single decision point for whether a finished desktop job should trigger a
 * completion/failure toast on this device.
 */
export function shouldAnnounceFinishedDesktopJob(
  options: ShouldAnnounceFinishedJobOptions,
): boolean {
  const {
    job,
    origin,
    onDesktop,
    localDeviceId,
    textIsLocal,
    alreadyAnnounced,
    seenFinishedAt = 0,
    now = Date.now(),
    maxAgeMs = MAX_ANNOUNCED_JOB_AGE_MS,
  } = options;

  if (alreadyAnnounced) return false;
  if (job.requestedBy !== origin) return false;
  if (job.status !== 'done' && job.status !== 'failed') return false;
  if (!finishedJobReadyToAnnounce(job, textIsLocal)) return false;
  if (seenFinishedAt > 0 && job.updatedAt <= seenFinishedAt) return false;
  if (maxAgeMs > 0 && now - job.updatedAt > maxAgeMs) return false;
  // On desktop, the local worker already announces successful jobs it ran via
  // `applyJobOutcome`, so skip the duplicate completion toast here.
  if (onDesktop && job.status === 'done' && Boolean(localDeviceId) && job.claimedBy === localDeviceId) {
    return false;
  }
  return true;
}

/** The three ways a job can end. */
export type JobOutcome =
  | { ok: true; toast: string }
  | { ok: false; error: string }
  | { cancelled: true }
  | { paused: true };

/**
 * What the queue does with the result of a job.
 *
 * A finished job refreshes the library and tells the other devices; a
 * failed one records the reason so the phone can show it and the reader can
 * try again; a cancelled one only says goodbye. Only the first two are
 * worth syncing, and only while the cloud is there to sync with.
 */
export async function applyJobOutcome(options: {
  job: DesktopComputeJob;
  outcome: JobOutcome;
  cloudConnected: boolean;
  onRefreshLibrary: () => Promise<void>;
  onSyncNow: () => Promise<boolean | void>;
  onEvent: (
    type: 'job.completed' | 'job.failed' | 'job.cancelled',
    payload: Record<string, unknown>,
  ) => void;
  onToast: (message: string) => void;
}): Promise<void> {
  const { job, outcome, cloudConnected, onRefreshLibrary, onSyncNow, onEvent, onToast } = options;

  if ('paused' in outcome) {
    if (cloudConnected) await onSyncNow();
    return;
  }

  if ('cancelled' in outcome) {
    if (cloudConnected) await onSyncNow();
    onEvent('job.cancelled', { jobId: job.id, kind: job.kind, bookId: job.bookId });
    return;
  }

  if (outcome.ok) {
    await onRefreshLibrary();
    let synced = true;
    if (cloudConnected) {
      const first = await onSyncNow();
      synced = first !== false;
      if (!synced) {
        const retry = await onSyncNow();
        synced = retry !== false;
      }
    }
    if (synced) {
      onEvent('job.completed', { jobId: job.id, kind: job.kind, bookId: job.bookId });
    }
    onToast(outcome.toast);
    return;
  }

  await updateDesktopComputeJobStatus(job.id, {
    status: 'failed',
    error: outcome.error,
  });
  let synced = true;
  if (cloudConnected) {
    const first = await onSyncNow();
    synced = first !== false;
    if (!synced) {
      const retry = await onSyncNow();
      synced = retry !== false;
    }
  }
  if (synced) {
    onEvent('job.failed', {
      jobId: job.id,
      kind: job.kind,
      bookId: job.bookId,
      error: outcome.error,
    });
  }
}

export type { DesktopComputeJob };
