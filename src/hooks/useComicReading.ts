import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReaderInitialData } from '../components/reader/ReaderView';
import { COMIC_FORMATS } from '../lib/parsers/bookFormats';
import { IMAGE_PAGE_WEIGHT } from '../lib/parsers/importedBook';
import { getBookChapter } from '../lib/storage/db';
import type { BookBlock, BookMeta, BookMetaUpdate, ChapterData, ReaderDestination } from '../types/book';

export type ComicReadingMode = 'strip' | 'page' | 'spread';

type ComicImage = Extract<BookBlock, { type: 'image' }>;
type PageSlot = ComicImage | undefined;
type Dimensions = { width: number; height: number };
export type ComicPosition = Readonly<{ index: number; offset: number }>;
type ComicChapters = Pick<ReaderInitialData, 'chapters' | 'comicPageBlocks'>;

interface ComicReadingOptions {
  book: BookMeta;
  destination: ReaderDestination | null;
  initialData: ComicChapters;
  mode: ComicReadingMode;
  onChapterChange?: (index: number) => void;
  onProgress?: (update: BookMetaUpdate) => void;
}

export interface ComicReadingController {
  mode: ComicReadingMode;
  pages: readonly PageSlot[];
  knownDimensions: ReadonlyMap<number, Dimensions>;
  pageIndex: number;
  ratio: number;
  jumpNonce: number;
  pageCount: number;
  firstPageIndex: number;
  lastPageIndex: number;
  blockIndex: number;
  unavailable: boolean;
  retry: () => void;
  getPosition: () => ComicPosition;
  onPageChange: (index: number, ratio: number) => void;
  jumpToPage: (index: number, offset?: number) => void;
  jumpToChapter: (index: number, blockIndex?: number, lastPage?: boolean) => void;
  movePage: (direction: 'next' | 'prev', beforeMove?: (index: number) => void) => boolean;
}

function chapterImages(chapter: ChapterData, pageBlocks?: number[]): PageSlot[] {
  if (!pageBlocks) return chapter.blocks.filter((block): block is ComicImage => block.type === 'image');
  return pageBlocks.map(index => {
    const block = chapter.blocks[index];
    return block?.type === 'image' ? block : undefined;
  });
}

function chapterStarts(chapters: ChapterData[], pageBlocks?: number[][]) {
  const starts = [0];
  for (const chapter of chapters) {
    const count = pageBlocks?.[chapter.index]?.length ??
      (chapterImages(chapter).length || Math.max(1, Math.round(chapter.charCount / IMAGE_PAGE_WEIGHT)));
    starts.push(starts[starts.length - 1] + count);
  }
  return starts;
}

function pageChapter(starts: number[], index: number) {
  let first = 0;
  let last = starts.length - 2;
  while (first < last) {
    const middle = Math.ceil((first + last) / 2);
    if (starts[middle] <= index) first = middle;
    else last = middle - 1;
  }
  return first;
}

function pageForBlock(starts: number[], chapterIndex: number, block: number, pageBlocks?: number[][], lastPage = false) {
  const chapter = Math.max(0, Math.min(starts.length - 2, chapterIndex));
  const start = starts[chapter];
  const end = starts[chapter + 1];
  const originalBlocks = pageBlocks?.[chapter];
  const ordinal = originalBlocks?.findIndex(index => index >= block) ?? block;
  // Empty chapters are skipped by default. A backwards jump resolves to the preceding page.
  const target = lastPage || ordinal < 0 && start < end ? end - 1 : Math.min(start + ordinal, Math.max(start, end - 1));
  return Math.max(0, Math.min(starts[starts.length - 1] - 1, target));
}

function startPosition(book: BookMeta, starts: number[], destination: ReaderDestination | null, pageBlocks?: number[][]): ComicPosition {
  if (starts.length <= 1) return { index: 0, offset: 0 };
  const chapter = destination?.chapterIndex ?? book.progress.chapterIndex;
  const block = destination?.blockIndex ?? (destination?.chapterIndex === undefined ? book.progress.blockIndex : 0);
  const offset = destination?.chapterIndex === undefined && destination?.blockIndex === undefined
    ? book.progress.comicPageOffset ?? 0 : 0;
  return { index: pageForBlock(starts, chapter, block, pageBlocks), offset };
}

export function useComicReading({
  book, destination, initialData, mode, onChapterChange, onProgress,
}: ComicReadingOptions): ComicReadingController | null {
  const { comicPageBlocks, chapters } = initialData;
  const enabled = COMIC_FORMATS.has(book.format) || Boolean(comicPageBlocks);
  const starts = useMemo(
    () => enabled ? chapterStarts(chapters, comicPageBlocks) : [0],
    [chapters, comicPageBlocks, enabled],
  );
  const pageCount = starts[starts.length - 1];
  const [position, setPosition] = useState(() => startPosition(book, starts, destination, comicPageBlocks));
  const latestPosition = useRef(position);
  const getPosition = useCallback(() => latestPosition.current, []);
  const [jumpNonce, setJumpNonce] = useState(0);
  const [loadedImages, setLoadedImages] = useState(() => new Map(enabled
    ? chapters.filter(chapter => chapter.blocks.length > 0)
        .map(chapter => [chapter.index, chapterImages(chapter, comicPageBlocks?.[chapter.index])])
    : []));
  const loadedImagesRef = useRef(loadedImages);
  const [failedChapters, setFailedChapters] = useState<ReadonlySet<number>>(() => new Set());
  const [retryVersion, setRetryVersion] = useState(0);
  const knownDimensions = useRef(new Map<number, Dimensions>());
  const step = mode === 'spread' ? 2 : 1;
  const firstPageIndex = Math.floor(position.index / step) * step;
  const lastPageIndex = Math.min(pageCount - 1, firstPageIndex + step - 1);
  const chapterIndex = pageChapter(starts, position.index);
  const ordinal = position.index - starts[chapterIndex];
  const blockIndex = comicPageBlocks?.[chapterIndex]?.[ordinal] ?? ordinal;
  const onChapterChangeRef = useRef(onChapterChange);
  const onProgressRef = useRef(onProgress);

  useLayoutEffect(() => {
    onChapterChangeRef.current = onChapterChange;
    onProgressRef.current = onProgress;
  }, [onChapterChange, onProgress]);

  useLayoutEffect(() => {
    if (enabled && pageCount > 0) onChapterChangeRef.current?.(chapterIndex);
  }, [chapterIndex, enabled, pageCount]);

  const pages = useMemo(() => {
    const slots = new Array<PageSlot>(pageCount);
    for (const [chapter, images] of loadedImages) {
      for (const [offset, image] of images.entries()) {
        const index = starts[chapter] + offset;
        if (index < starts[chapter + 1]) slots[index] = image;
      }
    }
    return slots;
  }, [loadedImages, pageCount, starts]);

  useLayoutEffect(() => {
    loadedImagesRef.current = loadedImages;
    for (const [chapter, images] of loadedImages) {
      for (const [index, image] of images.entries()) {
        if (!image?.width || !image.height) continue;
        knownDimensions.current.set(starts[chapter] + index, { width: image.width, height: image.height });
      }
    }
  }, [loadedImages, starts]);

  useEffect(() => {
    if (!enabled || pageCount <= 0) return;
    let active = true;
    const load = async (index: number) => {
      if (loadedImagesRef.current.has(index)) return;
      try {
        const chapter = await getBookChapter(book.id, index);
        if (!active) return;
        const images = chapter ? chapterImages(chapter, comicPageBlocks?.[index]) : [];
        if (!images.some(Boolean)) throw new Error('Comic pages are unavailable for this section');
        setLoadedImages(previous => new Map(previous).set(index, images));
        setFailedChapters(previous => {
          if (!previous.has(index)) return previous;
          const next = new Set(previous);
          next.delete(index);
          return next;
        });
      } catch (error) {
        if (!active) return;
        console.error('Could not load comic pages', error);
        setFailedChapters(previous => new Set(previous).add(index));
      }
    };

    const visibleChapters = new Set<number>();
    const nearbyChapters = new Set<number>();
    for (let page = Math.max(0, firstPageIndex - step); page <= Math.min(pageCount - 1, lastPageIndex + step); page++) {
      const index = pageChapter(starts, page);
      nearbyChapters.add(index);
      if (page >= firstPageIndex && page <= lastPageIndex) visibleChapters.add(index);
    }
    for (const index of visibleChapters) void load(index);
    const prefetch = window.setTimeout(() => {
      for (const index of nearbyChapters) {
        if (!visibleChapters.has(index)) void load(index);
      }
    }, 90);
    // Inline image data can be large. Keep it around the visible pages only.
    if (!book.localComicArchive) {
      setLoadedImages(previous => {
        const next = new Map([...previous].filter(([index]) => nearbyChapters.has(index)));
        return next.size === previous.size ? previous : next;
      });
    }
    return () => {
      active = false;
      window.clearTimeout(prefetch);
    };
  }, [book.id, book.localComicArchive, comicPageBlocks, enabled, firstPageIndex, lastPageIndex, pageCount, retryVersion, starts, step]);

  const getProgress = useCallback((): BookMetaUpdate => {
    const { index, offset } = latestPosition.current;
    const chapter = pageChapter(starts, index);
    const pageInChapter = index - starts[chapter];
    const viewed = mode === 'strip' ? index + offset
      : mode === 'spread' ? (Math.floor(index / 2) + 1) * 2 : index + 1;
    const percent = Math.min(100, (viewed / Math.max(1, pageCount)) * 100);
    return {
      lastReadAt: Date.now(),
      ...(percent >= 100 ? { finished: true } : {}),
      progress: {
        chapterIndex: chapter,
        blockIndex: comicPageBlocks?.[chapter]?.[pageInChapter] ?? pageInChapter,
        pageIndex: mode === 'strip' ? null : pageInChapter,
        comicPageOffset: offset,
        scrollRatio: (pageInChapter + offset) / Math.max(1, starts[chapter + 1] - starts[chapter]),
        percent,
      },
    };
  }, [comicPageBlocks, mode, pageCount, starts]);

  const onPageChange = useCallback((index: number, ratio: number) => {
    if (!enabled || pageCount <= 0) return;
    const next = { index: Math.max(0, Math.min(pageCount - 1, index)), offset: Math.max(0, Math.min(1, ratio)) };
    const previous = latestPosition.current;
    if (next.index === previous.index && Math.abs(next.offset - previous.offset) < 0.001) return;
    latestPosition.current = next;
    if (next.index !== previous.index) setPosition(next);
    onProgressRef.current?.(getProgress());
  }, [enabled, getProgress, pageCount]);

  const jumpToPage = useCallback((index: number, offset = 0) => {
    onPageChange(index, offset);
    setPosition(latestPosition.current);
    setJumpNonce(sequence => sequence + 1);
  }, [onPageChange]);

  const jumpToChapter = useCallback((index: number, originalBlock = 0, lastPage = false) => {
    jumpToPage(pageForBlock(starts, index, originalBlock, comicPageBlocks, lastPage));
  }, [comicPageBlocks, jumpToPage, starts]);

  const movePage = useCallback((direction: 'next' | 'prev', beforeMove?: (index: number) => void) => {
    const first = Math.floor(latestPosition.current.index / step) * step;
    const index = first + (direction === 'next' ? step : -step);
    if (index >= 0 && index < pageCount) {
      beforeMove?.(index);
      jumpToPage(index);
      return true;
    }
    return false;
  }, [jumpToPage, pageCount, step]);

  const destinationRef = useRef(destination);
  useLayoutEffect(() => {
    if (destinationRef.current === destination) return;
    destinationRef.current = destination;
    if (!enabled || (destination?.chapterIndex === undefined && destination?.blockIndex === undefined)) return;
    const next = startPosition(book, starts, destination, comicPageBlocks);
    jumpToPage(next.index, next.offset);
  }, [book, comicPageBlocks, destination, enabled, jumpToPage, starts]);

  useLayoutEffect(() => {
    if (enabled) setPosition(latestPosition.current);
  }, [enabled, mode]);

  const retry = useCallback(() => setRetryVersion(version => version + 1), []);
  const unavailable = (!pages[firstPageIndex] && failedChapters.has(pageChapter(starts, firstPageIndex))) ||
    (!pages[lastPageIndex] && failedChapters.has(pageChapter(starts, lastPageIndex)));

  return useMemo(() => {
    if (!enabled || pageCount <= 0) return null;
    return {
      mode, pages, knownDimensions: knownDimensions.current, pageIndex: position.index, ratio: position.offset,
      jumpNonce, pageCount, firstPageIndex, lastPageIndex, blockIndex,
      unavailable,
      retry,
      getPosition, onPageChange, jumpToPage, jumpToChapter, movePage,
    };
  }, [
    blockIndex, enabled, firstPageIndex, getPosition, jumpNonce, jumpToChapter, jumpToPage,
    lastPageIndex, mode, movePage, onPageChange, pageCount, pages, position.index, position.offset,
    retry, unavailable,
  ]);
}
