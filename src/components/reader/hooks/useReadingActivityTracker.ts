import { useEffect } from 'react';
import type { BookMetaUpdate } from '../../../types/book';

export interface UseReadingActivityTrackerOptions {
  bookId: string;
  isAudioPlayingForThisBook: boolean;
  paused?: boolean;
  onReadingActivity: (seconds: number) => void;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
}

/**
 * Track active reading seconds. Passive ticks flush once per minute without
 * mutating `lastReadAt` so reading does not trigger 4x/min full-app updates
 * or cloud syncs; leaving/hiding the page flushes immediately with `lastReadAt`.
 */
export function useReadingActivityTracker({
  bookId,
  isAudioPlayingForThisBook,
  paused = false,
  onReadingActivity,
  onUpdateBook,
}: UseReadingActivityTrackerOptions): void {
  useEffect(() => {
    if (isAudioPlayingForThisBook || paused) return;
    const TICK_MS = 60000;
    let since = document.visibilityState === 'visible' ? performance.now() : null;
    let remainder = 0;
    const record = (markLastRead = false) => {
      if (since === null) return;
      const now = performance.now();
      // Mobile browsers can delay timers while the OS suspends the process.
      const elapsed = Math.min(now - since, TICK_MS) + remainder;
      since = now;
      const seconds = Math.floor(elapsed / 1000);
      remainder = elapsed % 1000;
      if (!seconds) return;
      onReadingActivity(seconds);
      onUpdateBook(
        bookId,
        markLastRead
          ? { readingSecondsDelta: seconds, lastReadAt: Date.now() }
          : { readingSecondsDelta: seconds },
      );
    };
    const pause = () => {
      record(true);
      since = null;
    };
    const updateVisibility = () => {
      if (document.visibilityState === 'hidden') pause();
      else since ??= performance.now();
    };
    const interval = window.setInterval(() => record(false), TICK_MS);
    document.addEventListener('visibilitychange', updateVisibility);
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', updateVisibility);
    return () => {
      pause();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', updateVisibility);
      window.removeEventListener('pagehide', pause);
      window.removeEventListener('pageshow', updateVisibility);
    };
  }, [bookId, onUpdateBook, onReadingActivity, isAudioPlayingForThisBook, paused]);
}
