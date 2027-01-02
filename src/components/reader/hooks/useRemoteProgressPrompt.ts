import { useCallback, useEffect, useState, type MutableRefObject } from 'react';
import { translate } from '../../../lib/i18n';
import type { ReadingProgress } from '../../../types/book';

interface RemoteProgressJumpTarget {
  key: string;
  chapterIndex: number;
  blockIndex: number;
  percent: number;
  chapterTitle: string;
}

interface ProgressSnapshot {
  chapterIndex: number;
  blockIndex: number;
  percent: number;
  timestamp?: number;
}

function remoteProgressKey(progress: Pick<ProgressSnapshot, 'chapterIndex' | 'blockIndex' | 'percent'>): string {
  return `${progress.chapterIndex}:${progress.blockIndex}:${Math.round(progress.percent)}`;
}

/**
 * Decide whether a synced `book.progress` represents a meaningful forward jump
 * from another device relative to the reader's current in-session position.
 */
function detectRemoteProgressJump(params: {
  local: ProgressSnapshot;
  remote: ProgressSnapshot;
  currentChapterIndex: number;
  dismissedKey: string | null;
  resolveChapterTitle: (chapterIndex: number) => string;
}): RemoteProgressJumpTarget | null {
  const { local, remote, currentChapterIndex, dismissedKey, resolveChapterTitle } = params;
  if (!Number.isFinite(remote.chapterIndex) || remote.chapterIndex < 0) return null;
  const key = remoteProgressKey(remote);
  if (dismissedKey && dismissedKey === key) return null;

  // Ignore progress snapshots older than or equal to what this session already wrote.
  if (
    typeof local.timestamp === 'number' &&
    typeof remote.timestamp === 'number' &&
    Number.isFinite(local.timestamp) &&
    Number.isFinite(remote.timestamp) &&
    local.timestamp > 0 &&
    remote.timestamp > 0 &&
    remote.timestamp <= local.timestamp
  ) {
    return null;
  }

  // Same position as what this session wrote -> no prompt.
  if (
    remote.chapterIndex === local.chapterIndex &&
    remote.blockIndex === local.blockIndex &&
    Math.abs(remote.percent - local.percent) < 1
  ) {
    return null;
  }

  const chapterAhead = remote.chapterIndex > currentChapterIndex;
  const sameChapterAhead =
    remote.chapterIndex === currentChapterIndex &&
    (remote.blockIndex - local.blockIndex >= 6 || remote.percent - local.percent >= 3);

  if (!chapterAhead && !sameChapterAhead) return null;

  return {
    key,
    chapterIndex: remote.chapterIndex,
    blockIndex: Math.max(0, remote.blockIndex),
    percent: remote.percent,
    chapterTitle: resolveChapterTitle(remote.chapterIndex),
  };
}

export function useRemoteProgressPrompt({
  bookId,
  bookProgress,
  bookLastReadAt,
  currentChapterIndex,
  lastSavedProgressRef,
  lastLocalSaveAtRef,
  allChapters,
  disabled = false,
}: {
  bookId: string;
  bookProgress: ReadingProgress;
  bookLastReadAt?: number;
  currentChapterIndex: number;
  lastSavedProgressRef: MutableRefObject<Omit<ReadingProgress, 'pageIndex'> & { pageIndex?: number | null }>;
  lastLocalSaveAtRef?: MutableRefObject<number>;
  allChapters: readonly { index: number; title?: string }[];
  disabled?: boolean;
}) {
  const [prompt, setPrompt] = useState<RemoteProgressJumpTarget | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [syncEpoch, setSyncEpoch] = useState(0);

  useEffect(() => {
    setPrompt(null);
    setDismissedKey(null);
    setSyncEpoch(0);
  }, [bookId]);

  useEffect(() => {
    const onSynced = () => setSyncEpoch((prev) => prev + 1);
    window.addEventListener('plip:library-synced', onSynced);
    return () => window.removeEventListener('plip:library-synced', onSynced);
  }, []);

  useEffect(() => {
    if (disabled || syncEpoch === 0) return;
    const candidate = detectRemoteProgressJump({
      local: {
        ...lastSavedProgressRef.current,
        timestamp: lastLocalSaveAtRef?.current,
      },
      remote: {
        ...bookProgress,
        timestamp: bookLastReadAt,
      },
      currentChapterIndex,
      dismissedKey,
      resolveChapterTitle: (idx) => {
        const title = allChapters[idx]?.title?.trim();
        return title || translate('第 {n} 章', { n: idx + 1 });
      },
    });
    if (candidate) {
      setPrompt((prev) => (prev?.key === candidate.key ? prev : candidate));
    } else if (prompt && currentChapterIndex >= prompt.chapterIndex) {
      // User already reached or passed the suggested chapter on their own.
      setPrompt(null);
    }
  }, [
    allChapters,
    bookLastReadAt,
    bookProgress,
    currentChapterIndex,
    disabled,
    dismissedKey,
    lastLocalSaveAtRef,
    lastSavedProgressRef,
    prompt,
    syncEpoch,
  ]);

  const clearPrompt = useCallback(() => {
    setPrompt((prev) => {
      if (prev) setDismissedKey(prev.key);
      return null;
    });
  }, []);

  return {
    remoteProgressTarget: disabled ? null : prompt,
    dismissRemoteProgress: clearPrompt,
    acceptRemoteProgress: clearPrompt,
  };
}
