import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { BookMeta, ChapterData } from '../../../types/book';
import { getAllChaptersForBook, getBookChapter } from '../../../lib/storage/db';
import { isLowMemoryPerfProfile, isMobilePerfProfile, selectChaptersToEvict, toChapterStub } from '../../../lib/mobilePerf';
import { resolveBookAssetUrl } from '../../../lib/native/bookAssets';
import type { ActivePanel } from '../readerParts';

export interface UseReaderChaptersOptions {
  book: BookMeta;
  bookRef: RefObject<BookMeta>;
  initialChapters: ChapterData[];
  initialLoadedChapterIndices?: number[];
  initialChaptersFullyLoaded?: boolean;
  chapterIndex: number;
  comicEnabled: boolean;
  isPaginatedMode: boolean;
  audioChapterIndex: number | null;
  activePanel: ActivePanel;
  bookAssetRevision: number;
}

export function useReaderChapters({
  book,
  bookRef,
  initialChapters,
  initialLoadedChapterIndices,
  initialChaptersFullyLoaded,
  chapterIndex,
  comicEnabled,
  isPaginatedMode,
  audioChapterIndex,
  activePanel,
  bookAssetRevision,
}: UseReaderChaptersOptions) {
  const [allChapters, setAllChapters] = useState<ChapterData[]>(() => initialChapters);
  const [loadedChapters, setLoadedChapters] = useState<Set<number>>(
    () => new Set(initialLoadedChapterIndices ?? initialChapters.map((_, idx) => idx)),
  );
  const loadedChaptersRef = useRef<Set<number>>(loadedChapters);
  loadedChaptersRef.current = loadedChapters;
  const chaptersFullyLoadedRef = useRef<boolean>(initialChaptersFullyLoaded ?? true);
  // Mirror the ref in state so memos like `canTranslateBook` re-run when hydration completes.
  const [chaptersFullyLoaded, setChaptersFullyLoaded] = useState<boolean>(initialChaptersFullyLoaded ?? true);
  const chapterLoadsRef = useRef<Map<number, Promise<void>>>(new Map());
  const fullChaptersLoadRef = useRef<Promise<boolean> | null>(null);
  const prevInitialChaptersRef = useRef(initialChapters);
  const isInitialMountRef = useRef(true);
  const lastBookIdRef = useRef(book.id);
  if (lastBookIdRef.current !== book.id) {
    lastBookIdRef.current = book.id;
    isInitialMountRef.current = true;
  }

  useEffect(() => {
    if (prevInitialChaptersRef.current === initialChapters) return;
    prevInitialChaptersRef.current = initialChapters;
    setAllChapters(initialChapters);
    setLoadedChapters(new Set(initialLoadedChapterIndices ?? initialChapters.map((_, idx) => idx)));
    chaptersFullyLoadedRef.current = initialChaptersFullyLoaded ?? true;
    setChaptersFullyLoaded(initialChaptersFullyLoaded ?? true);
  }, [initialChapters, initialLoadedChapterIndices, initialChaptersFullyLoaded]);

  const ensureChapterLoaded = useCallback((idx: number) => {
    if (chaptersFullyLoadedRef.current || idx < 0 || idx >= allChapters.length) return;
    if (loadedChaptersRef.current.has(idx)) return;
    if (chapterLoadsRef.current.has(idx)) return;
    const targetBookId = book.id;
    const task = getBookChapter(targetBookId, idx)
      .then((loaded) => {
        if (!loaded || bookRef.current.id !== targetBookId || chaptersFullyLoadedRef.current) return;
        setAllChapters((prev) => {
          if (idx < 0 || idx >= prev.length || prev[idx] === loaded) return prev;
          const next = prev.slice();
          next[idx] = loaded;
          return next;
        });
        setLoadedChapters((prev) => {
          if (prev.has(idx)) return prev;
          const next = new Set(prev);
          next.add(idx);
          return next;
        });
      })
      .catch(() => {})
      .finally(() => {
        chapterLoadsRef.current.delete(idx);
      });
    chapterLoadsRef.current.set(idx, task);
  }, [allChapters.length, book.id, bookRef]);

  const ensureAllChaptersLoaded = useCallback(() => {
    if (chaptersFullyLoadedRef.current) return Promise.resolve(true);
    if (fullChaptersLoadRef.current) return fullChaptersLoadRef.current;
    const targetBookId = book.id;
    fullChaptersLoadRef.current = getAllChaptersForBook(targetBookId)
      .then((full) => {
        if (!full.length || bookRef.current.id !== targetBookId) return false;
        chaptersFullyLoadedRef.current = true;
        setChaptersFullyLoaded(true);
        setAllChapters(full);
        setLoadedChapters(new Set(full.map((_, idx) => idx)));
        return true;
      })
      .catch(() => false)
      .finally(() => {
        fullChaptersLoadRef.current = null;
      });
    return fullChaptersLoadRef.current;
  }, [book.id, bookRef]);

  // Keep the current chapter on the initial render path. Prefetch adjacent chapters in both
  // scroll and paginated modes, delaying on initial book open so background IPC & React state
  // updates never collide with the reader expand transition.
  useEffect(() => {
    if (comicEnabled || chaptersFullyLoadedRef.current) return;
    ensureChapterLoaded(chapterIndex);
    const isInitialOpen = isInitialMountRef.current;
    const delayMs = isInitialOpen ? 540 : 120;
    if (!isInitialOpen && isPaginatedMode && book.format === 'pdf') {
      if (chapterIndex > 0) ensureChapterLoaded(chapterIndex - 1);
      if (chapterIndex + 1 < allChapters.length) ensureChapterLoaded(chapterIndex + 1);
    }
    const timer = window.setTimeout(() => {
      isInitialMountRef.current = false;
      if (chapterIndex + 1 < allChapters.length) ensureChapterLoaded(chapterIndex + 1);
      if (chapterIndex - 1 >= 0) ensureChapterLoaded(chapterIndex - 1);
      if (book.format === 'pdf' && !isLowMemoryPerfProfile()) {
        if (chapterIndex + 2 < allChapters.length) ensureChapterLoaded(chapterIndex + 2);
        if (chapterIndex + 3 < allChapters.length) ensureChapterLoaded(chapterIndex + 3);
        if (chapterIndex - 2 >= 0) ensureChapterLoaded(chapterIndex - 2);
      }
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [allChapters.length, book.format, book.id, chapterIndex, comicEnabled, ensureChapterLoaded, isPaginatedMode]);

  // On mobile WebViews, bound chapter JS heap by evicting distant loaded chapters back to stubs.
  useEffect(() => {
    if (comicEnabled || chaptersFullyLoadedRef.current) return;
    const isMobile = isMobilePerfProfile();
    const runEviction = (aggressive: boolean) => {
      if (chaptersFullyLoadedRef.current) return;
      const pinned = audioChapterIndex !== null ? [audioChapterIndex] : undefined;
      const toEvict = selectChaptersToEvict(loadedChaptersRef.current, chapterIndex, {
        keepBefore: aggressive ? 1 : undefined,
        keepAfter: aggressive ? 1 : undefined,
        maxLoaded: aggressive ? 3 : undefined,
        pinnedIndices: pinned,
      });
      if (toEvict.length === 0) return;
      const evictSet = new Set(toEvict);
      setAllChapters((prev) => {
        let changed = false;
        const next = prev.map((chapter, idx) => {
          if (!evictSet.has(idx) || chapter.blocks.length === 0) return chapter;
          changed = true;
          return toChapterStub(chapter);
        });
        return changed ? next : prev;
      });
      setLoadedChapters((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const idx of evictSet) {
          if (next.delete(idx)) changed = true;
        }
        return changed ? next : prev;
      });
    };
    if (isMobile || isLowMemoryPerfProfile()) runEviction(isLowMemoryPerfProfile());
    const onMemoryPressure = () => runEviction(true);
    window.addEventListener('plip:memory-pressure', onMemoryPressure);
    return () => window.removeEventListener('plip:memory-pressure', onMemoryPressure);
  }, [audioChapterIndex, chapterIndex, comicEnabled, loadedChapters.size]);

  // Lazily hydrate all chapters only when a full-book feature (Search, AI Companion) is opened.
  useEffect(() => {
    if (comicEnabled || chaptersFullyLoadedRef.current) return;
    if (activePanel === 'search' || activePanel === 'ai') {
      void ensureAllChaptersLoaded();
    }
  }, [activePanel, comicEnabled, ensureAllChaptersLoaded]);

  const currentChapter: ChapterData | undefined = allChapters[chapterIndex];
  const isCurrentChapterLoaded = chaptersFullyLoadedRef.current || loadedChapters.has(chapterIndex);
  const chapterBlocks = currentChapter?.blocks;

  // Preload & async-decode upcoming illustrations using resolved asset URLs to prevent white flashes on turn.
  useEffect(() => {
    if (!chapterBlocks?.length) return;
    const srcs: string[] = [];
    for (const b of chapterBlocks) {
      if (b.type === 'image' && b.src) {
        srcs.push(resolveBookAssetUrl(b.src, bookAssetRevision));
        if (srcs.length >= 3) break;
      }
    }
    const nextCh = allChapters[chapterIndex + 1];
    if (nextCh) {
      const firstImg = nextCh.blocks.find((b) => b.type === 'image');
      if (firstImg && firstImg.type === 'image' && firstImg.src) {
        srcs.push(resolveBookAssetUrl(firstImg.src, bookAssetRevision));
      }
    }
    if (!srcs.length) return;
    const preloaded: HTMLImageElement[] = [];
    for (const src of srcs) {
      if (!src) continue;
      const img = new Image();
      img.decoding = 'async';
      img.src = src;
      void img.decode?.().catch(() => {});
      preloaded.push(img);
    }
    return () => {
      preloaded.length = 0;
    };
  }, [chapterBlocks, allChapters, bookAssetRevision, chapterIndex]);

  return {
    allChapters,
    setAllChapters,
    loadedChapters,
    setLoadedChapters,
    chaptersFullyLoaded,
    setChaptersFullyLoaded,
    chaptersFullyLoadedRef,
    currentChapter,
    isCurrentChapterLoaded,
    ensureChapterLoaded,
    ensureAllChaptersLoaded,
  };
}
