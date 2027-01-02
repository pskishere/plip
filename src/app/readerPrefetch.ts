import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { BookMeta, ChapterData, ReaderDestination } from '../types/book';
import {
  getAiChat,
  getAllChaptersForBook,
  getAnnotationsForBook,
  getBookChapter,
  getBookmarksForBook,
  getCachedAllChaptersForBook,
  getComicPageBlocks,
} from '../lib/storage/db';
import { COMIC_FORMATS } from '../lib/parsers/bookFormats';
import { isTauriApp } from '../lib/native/runtimeEnv';
import type { BookPageFiles } from '../lib/native/bookAssets';
import { prepareOriginalPdf } from '../components/reader/originalPdfPrep';
import { startsWithOriginalPdf } from '../components/reader/pdfPageLocations';
import type { ReaderInitialData } from '../components/reader/ReaderView';

export const loadReaderView = () => import('../components/reader/ReaderView');

export const READER_PREFETCH_TTL_MS = 20_000;
const READER_PREFETCH_MAX_ENTRIES = 4;

export type ActiveReader = ReaderDestination & {
  bookId: string;
  openSeq: number;
  View: Awaited<ReturnType<typeof loadReaderView>>['ReaderView'];
  initialData: ReaderInitialData;
};

export type LoadedBookChapters = {
  chapters: ChapterData[];
  loadedIndices: number[] | undefined;
  fullyLoaded: boolean;
};

export type PrefetchedBookOpenData = {
  View: Awaited<ReturnType<typeof loadReaderView>>['ReaderView'];
  pdfOriginal: Awaited<ReturnType<typeof prepareOriginalPdf>>;
  loadedChapters: LoadedBookChapters;
  annotations: Awaited<ReturnType<typeof getAnnotationsForBook>>;
  bookmarks: Awaited<ReturnType<typeof getBookmarksForBook>>;
  chat: Awaited<ReturnType<typeof getAiChat>>;
  comicPageBlocks: Awaited<ReturnType<typeof getComicPageBlocks>> | undefined;
  pageFiles: BookPageFiles | null;
};

type ReaderPrefetchEntry = {
  bookId: string;
  key: string;
  createdAt: number;
  promise: Promise<PrefetchedBookOpenData>;
};

export function computeReaderTargetIndex(book: BookMeta, destination?: ReaderDestination): number {
  const totalEstimate = Math.max(book.totalChapters, book.toc.length);
  return Math.min(
    Math.max(0, destination?.chapterIndex ?? book.progress.chapterIndex ?? 0),
    Math.max(0, totalEstimate - 1),
  );
}

export function computeReaderPrefetchKey(book: BookMeta, destination?: ReaderDestination): string {
  const targetIndex = computeReaderTargetIndex(book, destination);
  return `${book.id}:${targetIndex}:${startsWithOriginalPdf(book, destination) ? 'pdf' : 'text'}`;
}

export async function fetchBookOpenData(
  book: BookMeta,
  destination?: ReaderDestination,
): Promise<PrefetchedBookOpenData> {
  const totalEstimate = Math.max(book.totalChapters, book.toc.length);
  const targetIndex = computeReaderTargetIndex(book, destination);
  const cachedFull = getCachedAllChaptersForBook(book.id);
  const useFastSingleChapter = !cachedFull && totalEstimate > 1 && !startsWithOriginalPdf(book, destination);
  const [{ ReaderView: View }, pdfOriginal, loadedChapters, annotations, bookmarks, chat, comicPageBlocks, pageFiles] = await Promise.all([
    loadReaderView(),
    prepareOriginalPdf(book, destination),
    cachedFull
      ? Promise.resolve<LoadedBookChapters>({ chapters: cachedFull, loadedIndices: undefined, fullyLoaded: true })
      : useFastSingleChapter
        ? getBookChapter(book.id, targetIndex).then(async (single): Promise<LoadedBookChapters> => {
            if (!single) {
              const full = await getAllChaptersForBook(book.id);
              return { chapters: full, loadedIndices: undefined, fullyLoaded: true };
            }
            const count = Math.max(totalEstimate, targetIndex + 1);
            const chapters: ChapterData[] = Array.from({ length: count }, (_, idx) => {
              if (idx === targetIndex) return single;
              const tocItem = book.toc[idx];
              return {
                id: `${book.id}:${idx}`,
                bookId: book.id,
                index: idx,
                title: tocItem?.title ?? `第 ${idx + 1} 章`,
                level: tocItem?.level ?? 0,
                charCount: tocItem?.charCount ?? 0,
                blocks: [],
              };
            });
            return { chapters, loadedIndices: [targetIndex], fullyLoaded: count <= 1 };
          })
        : getAllChaptersForBook(book.id).then((full): LoadedBookChapters => ({
            chapters: full, loadedIndices: undefined, fullyLoaded: true,
          })),
    getAnnotationsForBook(book.id),
    getBookmarksForBook(book.id),
    getAiChat(book.id),
    COMIC_FORMATS.has(book.format) ? undefined : getComicPageBlocks(book),
    isTauriApp() && !book.localComicArchive
      ? import('../lib/native/bookAssets').then(({ bookPageFiles }) => bookPageFiles(book.id))
      : null,
  ]);
  return { View, pdfOriginal, loadedChapters, annotations, bookmarks, chat, comicPageBlocks, pageFiles };
}

export function useReaderPrefetch(canReadPrivate: boolean) {
  const readerPrefetchCacheRef = useRef<Map<string, ReaderPrefetchEntry>>(new Map());

  const invalidateReaderPrefetch = useCallback((bookId?: string) => {
    const cache = readerPrefetchCacheRef.current;
    if (!bookId) {
      cache.clear();
      return;
    }
    for (const [key, entry] of cache) {
      if (entry.bookId === bookId) cache.delete(key);
    }
  }, []);

  const prefetchBookForReader = useCallback(
    (book: BookMeta, destination?: ReaderDestination): Promise<PrefetchedBookOpenData> | null => {
      if (book.isPrivate && !canReadPrivate) return null;
      if (book.format === 'video') return null;
      if (isTauriApp() && book.localComicArchive) return null;
      if (Math.max(book.totalChapters, book.toc.length) <= 0) return null;

      const key = computeReaderPrefetchKey(book, destination);
      const cache = readerPrefetchCacheRef.current;
      const now = Date.now();
      const existing = cache.get(key);
      if (existing && now - existing.createdAt < READER_PREFETCH_TTL_MS) {
        cache.delete(key);
        cache.set(key, existing);
        return existing.promise;
      }
      if (existing) cache.delete(key);

      for (const [entryKey, entry] of cache) {
        if (now - entry.createdAt >= READER_PREFETCH_TTL_MS) {
          cache.delete(entryKey);
        }
      }
      while (cache.size >= READER_PREFETCH_MAX_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }

      const entry: ReaderPrefetchEntry = {
        bookId: book.id,
        key,
        createdAt: now,
        promise: fetchBookOpenData(book, destination),
      };
      entry.promise.catch(() => {
        if (readerPrefetchCacheRef.current.get(key) === entry) {
          readerPrefetchCacheRef.current.delete(key);
        }
      });
      cache.set(key, entry);
      return entry.promise;
    },
    [canReadPrivate],
  );

  const consumeBookOpenData = useCallback(
    (book: BookMeta, destination?: ReaderDestination): Promise<PrefetchedBookOpenData> => {
      const prefetchKey = computeReaderPrefetchKey(book, destination);
      const prefetched = readerPrefetchCacheRef.current.get(prefetchKey);
      if (prefetched && Date.now() - prefetched.createdAt < READER_PREFETCH_TTL_MS) {
        readerPrefetchCacheRef.current.delete(prefetchKey);
        return prefetched.promise.catch(() => fetchBookOpenData(book, destination));
      }
      if (prefetched) readerPrefetchCacheRef.current.delete(prefetchKey);
      return fetchBookOpenData(book, destination);
    },
    [],
  );

  return {
    prefetchBookForReader,
    invalidateReaderPrefetch,
    consumeBookOpenData,
  };
}

/**
 * Warm the ReaderView chunk and top recently read books during idle time so
 * opening a book from the shelf feels instantaneous.
 */
export function useReaderWarmup({
  shouldWarmReader,
  accessibleBooks,
  prefetchBookForReader,
}: {
  shouldWarmReader: boolean;
  accessibleBooks: readonly BookMeta[];
  prefetchBookForReader: (book: BookMeta, destination?: ReaderDestination) => Promise<PrefetchedBookOpenData> | null;
}) {
  const warmTargetBooks = useMemo(() => {
    if (!shouldWarmReader) return [] as BookMeta[];
    return accessibleBooks
      .filter(
        (book) =>
          !book.isPrivate
          && book.format !== 'video'
          && !(isTauriApp() && book.localComicArchive)
          && Math.max(book.totalChapters, book.toc.length) > 0,
      )
      .sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt))
      .slice(0, 2);
  }, [accessibleBooks, shouldWarmReader]);

  const warmTargetBooksRef = useRef(warmTargetBooks);
  warmTargetBooksRef.current = warmTargetBooks;
  const warmTargetsKey = warmTargetBooks
    .map((book) => `${book.id}:${book.progress.chapterIndex ?? 0}:${book.progress.pdfLayout ?? ''}`)
    .join('|');

  useEffect(() => {
    if (!shouldWarmReader) return;
    let cancelled = false;
    let secondTimer: number | null = null;
    const warm = () => {
      if (cancelled) return;
      void loadReaderView().catch(() => {});
      const targets = warmTargetBooksRef.current;
      const first = targets[0];
      const second = targets[1];
      if (!first) return;
      const firstPromise = prefetchBookForReader(first);
      if (!second) return;
      const warmSecond = () => {
        if (cancelled) return;
        secondTimer = window.setTimeout(() => {
          secondTimer = null;
          if (!cancelled) void prefetchBookForReader(second);
        }, 250);
      };
      if (firstPromise) {
        void firstPromise.then(warmSecond, warmSecond);
      } else {
        warmSecond();
      }
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let idleId: number | null = null;
    let fallbackTimer: number | null = null;
    if (typeof win.requestIdleCallback === 'function') {
      idleId = win.requestIdleCallback(warm, { timeout: 1500 });
    } else {
      fallbackTimer = window.setTimeout(warm, 900);
    }
    return () => {
      cancelled = true;
      if (idleId !== null) win.cancelIdleCallback?.(idleId);
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      if (secondTimer !== null) window.clearTimeout(secondTimer);
    };
  }, [shouldWarmReader, warmTargetsKey, prefetchBookForReader]);
}
