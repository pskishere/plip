// The desktop worker's queue policy, apart from the work itself.
//
// The worker is a React hook, which cannot be exercised directly in a test.
// Its decisions — which job to take next, when to stop, what a finished
// job means for the queue and for the other devices — are the part that can
// go wrong, so they live here where they can be checked.
//
// What is left in the hook is the plumbing: reading the queue, calling the
// translation and speech engines, and forwarding events.

import {
  canRunDesktopComputeJobs,
  updateDesktopComputeJobStatus,
} from './desktopComputeJobs';
import type { DesktopComputeJob } from './desktopComputeJobsCore';

export interface QueueBook {
  id: string;
  title: string;
}

/**
 * Which job the desktop should work on next.
 *
 * A job is only worth taking when the book it belongs to is on this machine;
 * otherwise the work would fail on a missing book. The oldest job wins, so
 * a book that has been waiting keeps its place.
 */
export function selectNextJob(
  claimable: DesktopComputeJob[],
  books: QueueBook[],
): DesktopComputeJob | null {
  const bookIds = new Set(books.map((book) => book.id));
  const runnable = claimable.filter((job) => bookIds.has(job.bookId));
  if (runnable.length === 0) return null;
  return runnable.reduce((oldest, job) => (job.createdAt < oldest.createdAt ? job : oldest));
}

/**
 * Whether the queue should keep going after a job finished.
 *
 * A job that arrives while another one runs is picked up by the next round
 * rather than in parallel: the desktop runs one job at a time so that a
 * long translation does not starve the machine.
 */
export function shouldContinueQueue(options: {
  rerunRequested: boolean;
  disposed: boolean;
}): boolean {
  if (options.disposed) return false;
  return options.rerunRequested;
}

/** The three ways a job can end. */
export type JobOutcome =
  | { ok: true; toast: string }
  | { ok: false; error: string }
  | { cancelled: true };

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
  onSyncNow: () => Promise<void>;
  onEvent: (
    type: 'job.completed' | 'job.failed' | 'job.cancelled',
    payload: Record<string, unknown>,
  ) => void;
  onToast: (message: string) => void;
}): Promise<void> {
  const { job, outcome, cloudConnected, onRefreshLibrary, onSyncNow, onEvent, onToast } = options;

  if ('cancelled' in outcome) {
    if (cloudConnected) await onSyncNow();
    onEvent('job.cancelled', { jobId: job.id, kind: job.kind, bookId: job.bookId });
    return;
  }

  if (outcome.ok) {
    await onRefreshLibrary();
    if (cloudConnected) await onSyncNow();
    onEvent('job.completed', { jobId: job.id, kind: job.kind, bookId: job.bookId });
    onToast(outcome.toast);
    return;
  }

  await updateDesktopComputeJobStatus(job.id, {
    status: 'failed',
    error: outcome.error,
  });
  if (cloudConnected) await onSyncNow();
  onEvent('job.failed', {
    jobId: job.id,
    kind: job.kind,
    bookId: job.bookId,
    error: outcome.error,
  });
}

/**
 * Whether the desktop is allowed to work at all.
 *
 * Only a desktop runs the queue: a phone has neither the video downloader
 * nor the speech engine, and the web build has no local compute.
 */
export function isDesktopWorkerAllowed(): boolean {
  return canRunDesktopComputeJobs();
}

export type { DesktopComputeJob };
