import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { translate } from '../../../lib/i18n';
import { MEDIA_FORMATS } from '../../../lib/parsers/bookFormats';
import { imagePagesOfChapter, previousScanSpreadStart, scanChapterSpread } from '../../../lib/parsers/scannedPages';
import { resolveBookAssetUrl } from '../../../lib/native/bookAssets';
import {
  getReaderTextBlock,
  getReaderTextRange,
  getTextOffsetInsideBlock,
} from '../../../lib/text/annotatedText';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import type {
  BookMeta,
  ChapterData,
  ReaderDestination,
  ReaderSettings,
} from '../../../types/book';
import type { ComicPosition, useComicReading } from '../../../hooks/useComicReading';
import type { useBookTranslation } from '../../../hooks/useBookTranslation';
import type { ChapterSegmentsHandle } from '../ChapterSegments';
import {
  beginPaperDrag,
  beginPaperSlide,
  beginPaperTurn,
  cancelPaperSlide,
  finishPaperTurn,
  type PaperDragController,
} from '../paperTurn';
import { visibleTextBlocks, type ReaderJump } from '../readerParts';
import type { UndoJumpTarget } from '../ReaderFloatingPills';
import { scrollViewportToRect } from './useReaderSearch';

export interface PageTurnState {
  dir: 'next' | 'prev';
  seq: number;
  chapterIndex: number;
  targetPage?: number;
  targetComicPage?: number;
}

export interface PendingPositionRestore {
  scrollRatio: number;
  pageIndex?: number;
  /** The paragraph the reader was on, used to restore a segmented chapter. */
  blockIndex?: number;
}

export interface UseReaderPaginationOptions {
  book: BookMeta;
  destination: ReaderDestination | null;
  allChapters: ChapterData[];
  chapterIndex: number;
  currentChapter: ChapterData | undefined;
  isCurrentChapterLoaded: boolean;
  settings: ReaderSettings;
  isPaginatedMode: boolean;
  isTwoColumnSpread: boolean;
  viewportMetrics: { width: number; height: number };
  isViewportResizing: boolean;
  pageStepPx: number;
  pagesPerSpread: number;
  usesImageSpreads: boolean;
  comicEnabled: boolean;
  comic: ReturnType<typeof useComicReading>;
  comicRtl: boolean;
  pageDirection: (direction: 'next' | 'prev') => 'next' | 'prev';
  bookAssetRevision: number;
  pdfOriginalOpen: boolean;
  showHud: boolean;
  canTranslate: boolean;
  translation: ReturnType<typeof useBookTranslation>;
  inlineParagraphs: Record<number, string> | undefined;
  setInlineTranslation: Dispatch<SetStateAction<{ chapterId: string; paragraphs: Record<number, string> } | null>>;
  setTranslationViewport: Dispatch<SetStateAction<{ chapterId: string; indices: number[] } | null>>;
  segmentWindowTick: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  comicViewportRef: RefObject<HTMLDivElement | null>;
  readerHeaderRef: RefObject<HTMLElement | null>;
  readerContentRef: RefObject<HTMLDivElement | null>;
  pagedSheetRef: RefObject<HTMLDivElement | null>;
  pagedViewportRef: RefObject<HTMLDivElement | null>;
  paperTurnHostRef: RefObject<HTMLDivElement | null>;
  pagedTrackRef: RefObject<HTMLDivElement | null>;
  chapterSegmentsRef: RefObject<ChapterSegmentsHandle | null>;
  pendingScrollSaveRef: MutableRefObject<{ timer: number; save: () => void } | null>;
  scrollWheelRef: MutableRefObject<{ lastAt: number; direction: number; delta: number; turned: boolean }>;
  cancelAllPageDragsRef: MutableRefObject<() => void>;
  resetScrollSeamForJumpRef: MutableRefObject<() => void>;
  findVisibleNarrationPositionRef: MutableRefObject<
    () => { chapterIndex: number; blockIndex: number; textOffset?: number } | undefined
  >;
  setSelectionState: (value: null) => void;
  setEditingAnnotation: (value: null) => void;
  setActiveFootnote: (value: null) => void;
  setUndoJumpTarget: Dispatch<SetStateAction<UndoJumpTarget | null>>;
  setChapterIndex: Dispatch<SetStateAction<number>>;
  ensureChapterLoaded: (index: number) => void;
  finishScrollSave: (save?: boolean) => void;
  persistProgress: (
    chIdx: number,
    ratioInChapter: number,
    blockIndex?: number,
    savedPageIndex?: number,
  ) => void;
  flashBlock: (blockIndex: number) => void;
  markBookFinished: () => void;
  rememberComicJump: (previous: ComicPosition | undefined) => void;
  onToast: (message: string) => void;
}

export function useReaderPagination({
  book,
  destination,
  allChapters,
  chapterIndex,
  currentChapter,
  isCurrentChapterLoaded,
  settings,
  isPaginatedMode,
  isTwoColumnSpread,
  viewportMetrics,
  isViewportResizing,
  pageStepPx,
  pagesPerSpread,
  usesImageSpreads,
  comicEnabled,
  comic,
  comicRtl,
  pageDirection,
  bookAssetRevision,
  pdfOriginalOpen,
  showHud,
  canTranslate,
  translation,
  inlineParagraphs,
  setInlineTranslation,
  setTranslationViewport,
  segmentWindowTick,
  scrollContainerRef,
  comicViewportRef,
  readerHeaderRef,
  readerContentRef,
  pagedSheetRef,
  pagedViewportRef,
  paperTurnHostRef,
  pagedTrackRef,
  chapterSegmentsRef,
  pendingScrollSaveRef,
  scrollWheelRef,
  cancelAllPageDragsRef,
  resetScrollSeamForJumpRef,
  findVisibleNarrationPositionRef,
  setSelectionState,
  setEditingAnnotation,
  setActiveFootnote,
  setUndoJumpTarget,
  setChapterIndex,
  ensureChapterLoaded,
  finishScrollSave,
  persistProgress,
  flashBlock,
  markBookFinished,
  rememberComicJump,
  onToast,
}: UseReaderPaginationOptions) {
  const {
    chapterIndex: initialChapterIndex,
    blockIndex: initialBlockIndex,
    textOffset: initialTextOffset,
  } = destination ?? {};

  const [pageTurn, setPageTurn] = useState<PageTurnState | null>(null);
  const pageTurnSequence = useRef(0);

  const [pageIndex, setPageIndex] = useState(() =>
    initialChapterIndex === undefined && initialBlockIndex === undefined ? book.progress.pageIndex ?? 0 : 0,
  );
  const [totalPages, setTotalPages] = useState(1);
  const pageRatioRef = useRef(0);
  const prevTotalPagesRef = useRef(1);
  const pendingOpenLastPageRef = useRef(false);
  const pendingJumpRef = useRef<ReaderJump | null>(
    initialBlockIndex === undefined
      ? null
      : {
          blockIndex: initialBlockIndex,
          textOffset: initialTextOffset,
          translationLanguage: destination?.translationLanguage,
        },
  );
  const pendingTranslatedJump = useRef<(ReaderJump & { chapterIndex: number }) | null>(
    destination?.translationLanguage && initialBlockIndex !== undefined
      ? {
          chapterIndex,
          blockIndex: initialBlockIndex,
          textOffset: initialTextOffset,
          translationLanguage: destination.translationLanguage,
        }
      : null,
  );
  const pendingPositionRef = useRef<PendingPositionRestore | null>(
    initialChapterIndex === undefined && initialBlockIndex === undefined
      ? {
          scrollRatio: book.progress.scrollRatio ?? 0,
          pageIndex: book.progress.pageIndex,
          blockIndex: book.progress.blockIndex,
        }
      : null,
  );
  const lastTranslationChapter = useRef<string | undefined>(undefined);
  const translationAnchor = useRef<{
    chapterId: string;
    blockIndex: number;
    offset: number;
    textOffset?: number;
  } | null>(null);

  // A scanned PDF that was split one bookmark per page is a sequence of
  // single pictures. Show the facing page beside this one instead of a
  // chapter heading that fills the left page and a counter stuck at 1/1.
  const scanSpread = useMemo(() => {
    if (book.format !== 'pdf' || comicEnabled || !isPaginatedMode || usesImageSpreads || !currentChapter) {
      return null;
    }
    return scanChapterSpread(allChapters, chapterIndex, isTwoColumnSpread ? 2 : 1);
  }, [
    allChapters, book.format, chapterIndex, comicEnabled, currentChapter,
    isPaginatedMode, isTwoColumnSpread, usesImageSpreads,
  ]);
  const scanPageNumbers =
    scanSpread && totalPages <= 1
      ? scanSpread.pages.flatMap((page) => (page?.pdfPage === undefined ? [] : [page.pdfPage]))
      : [];
  const scanPageLabel =
    scanPageNumbers.length === 0
      ? null
      : scanPageNumbers.length === 1
        ? translate('第 {page} 页', { page: scanPageNumbers[0] })
        : translate('第 {first}–{last} 页', {
            first: scanPageNumbers[0],
            last: scanPageNumbers[scanPageNumbers.length - 1],
          });

  const imagePages = useMemo(() => {
    if (comicEnabled || !isPaginatedMode || !currentChapter) return null;
    if (scanSpread) {
      return scanSpread.pages.map((page) => (page ? { blockIndex: page.blockIndex, image: page.image } : null));
    }
    const pages = imagePagesOfChapter(currentChapter);
    if (!pages) return null;
    if (usesImageSpreads || (book.format === 'pdf' && pages.length > 1)) {
      return pages.map(({ blockIndex, image }) => ({ blockIndex, image }));
    }
    return null;
  }, [book.format, comicEnabled, currentChapter, isPaginatedMode, scanSpread, usesImageSpreads]);

  const imageSpreadChapterId = currentChapter
    ? scanSpread
      ? `${currentChapter.id}:${scanSpread.pages.map((page) => (page ? page.chapterIndex : 'x')).join('-')}`
      : currentChapter.id
    : '';

  const turnsAsSpread = isTwoColumnSpread && (!comic || comic.firstPageIndex !== comic.lastPageIndex);

  const isPageBoundary = useCallback(
    (direction: 'next' | 'prev') => {
      const logical = pageDirection(direction);
      if (comic) return logical === 'next' ? comic.lastPageIndex >= comic.pageCount - 1 : comic.firstPageIndex === 0;
      return direction === 'next'
        ? chapterIndex >= allChapters.length - 1 && pageIndex >= totalPages - 1
        : chapterIndex === 0 && pageIndex === 0;
    },
    [allChapters.length, chapterIndex, comic, pageDirection, pageIndex, totalPages],
  );

  const currentPageTurn =
    !isViewportResizing &&
    pageTurn &&
    (comic
      ? pageTurn.targetComicPage === comic.firstPageIndex
      : pageTurn.chapterIndex === chapterIndex &&
        (pageTurn.targetPage === undefined || pageTurn.targetPage === pageIndex))
      ? pageTurn
      : null;

  const triggerPageTurn = useCallback(
    (
      dir: 'next' | 'prev',
      targetPage?: number,
      targetChapter = chapterIndex,
      clientY?: number,
      useDrag = false,
      targetComicPage?: number,
    ) => {
      const host = paperTurnHostRef.current;
      const sheet = pagedSheetRef.current;
      const viewport = pagedViewportRef.current;
      if (
        !useDrag &&
        host &&
        sheet &&
        viewport &&
        !isViewportResizing &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        if ((settings.pageFlipStyle ?? 'curl') === 'slide') {
          beginPaperSlide(host, sheet, viewport, dir);
        } else {
          beginPaperTurn(
            host,
            sheet,
            viewport,
            dir,
            turnsAsSpread,
            clientY,
            document.documentElement.hasAttribute('data-ios') || window.matchMedia('(pointer: coarse)').matches,
          );
        }
      }
      setPageTurn({ dir, seq: ++pageTurnSequence.current, chapterIndex: targetChapter, targetPage, targetComicPage });
    },
    [chapterIndex, isViewportResizing, pagedSheetRef, pagedViewportRef, paperTurnHostRef, settings.pageFlipStyle, turnsAsSpread],
  );

  const startInteractivePageDrag = useCallback(
    (dir: 'next' | 'prev', clientY: number): PaperDragController | undefined => {
      const host = paperTurnHostRef.current;
      const sheet = pagedSheetRef.current;
      const viewport = pagedViewportRef.current;
      const hasSameChapterPage = dir === 'next' ? pageIndex < totalPages - 1 : pageIndex > 0;
      const nextScanIndex = scanSpread ? scanSpread.start + scanSpread.count : chapterIndex + 1;
      const prevScanIndex = scanSpread ? previousScanSpreadStart(allChapters, scanSpread, pagesPerSpread) : chapterIndex - 1;
      const hasAdjacentChapter = dir === 'next' ? nextScanIndex < allChapters.length : prevScanIndex >= 0;
      if (
        !host ||
        !sheet ||
        !viewport ||
        (!comic && !hasSameChapterPage && !hasAdjacentChapter) ||
        isViewportResizing ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        return undefined;
      }
      let comicPreview: string[] | undefined;
      if (comic) {
        const step = comic.mode === 'spread' ? 2 : 1;
        const upcoming = comic.firstPageIndex + (pageDirection(dir) === 'next' ? step : -step);
        if (upcoming < 0 || upcoming >= comic.pageCount) return undefined;
        const pages = comic.pages.slice(upcoming, upcoming + step);
        comicPreview = pages.flatMap((page) => (page?.src ? [page.src] : []));
        if (comicPreview.length !== pages.length) return undefined;
        if (comicRtl) comicPreview.reverse();
      } else if (imagePages) {
        if (hasSameChapterPage) {
          const nextPageIdx = dir === 'next' ? pageIndex + 1 : pageIndex - 1;
          const slice = imagePages.slice(nextPageIdx * pagesPerSpread, (nextPageIdx + 1) * pagesPerSpread);
          const urls = slice.flatMap((entry) =>
            entry?.image.src ? [resolveBookAssetUrl(entry.image.src, bookAssetRevision)] : [],
          );
          if (urls.length > 0 && urls.length <= 2) comicPreview = urls;
        } else if (scanSpread) {
          const targetIdx = dir === 'next' ? nextScanIndex : prevScanIndex;
          const upcomingSpread =
            targetIdx >= 0 && targetIdx < allChapters.length
              ? scanChapterSpread(allChapters, targetIdx, pagesPerSpread)
              : null;
          const urls =
            upcomingSpread?.pages.flatMap((entry) =>
              entry?.image.src ? [resolveBookAssetUrl(entry.image.src, bookAssetRevision)] : [],
            ) ?? [];
          if (urls.length > 0 && urls.length <= 2) comicPreview = urls;
        }
      }
      const isCoarse =
        document.documentElement.hasAttribute('data-ios') || window.matchMedia('(pointer: coarse)').matches;
      const targetAdjacent = dir === 'next' ? allChapters[nextScanIndex] : allChapters[prevScanIndex];
      const chapterHint =
        !comic && !imagePages && !hasSameChapterPage && targetAdjacent
          ? {
              label: translate(dir === 'next' ? '下一章' : '上一章'),
              title: targetAdjacent.title,
            }
          : undefined;
      return beginPaperDrag(host, sheet, viewport, dir, {
        style: settings.pageFlipStyle ?? 'curl',
        dual: turnsAsSpread,
        mobile: isCoarse,
        clientY,
        pageStep: !comic && !imagePages && hasSameChapterPage ? pageStepPx : undefined,
        chapterHint,
        comicPreview,
      });
    },
    [
      allChapters, bookAssetRevision, chapterIndex, comic, comicRtl, imagePages, isViewportResizing,
      pageDirection, pageIndex, pageStepPx, pagedSheetRef, pagedViewportRef, pagesPerSpread,
      paperTurnHostRef, scanSpread, settings.pageFlipStyle, totalPages, turnsAsSpread,
    ],
  );

  useLayoutEffect(() => {
    const host = paperTurnHostRef.current;
    const sheet = pagedSheetRef.current;
    return () => {
      cancelAllPageDragsRef.current();
      cancelPaperSlide(sheet);
      host?.replaceChildren();
    };
  }, [cancelAllPageDragsRef, isPaginatedMode, pagedSheetRef, paperTurnHostRef, settings, viewportMetrics]);

  useLayoutEffect(() => {
    const host = paperTurnHostRef.current;
    const sheet = pagedSheetRef.current;
    const viewport = pagedViewportRef.current;
    if (!host?.firstElementChild || !sheet || !viewport) return;
    if (!currentPageTurn) {
      cancelPaperSlide(sheet);
      host.replaceChildren();
      return;
    }
    // Image spreads wait until the incoming images have decoded.
    const expected =
      imagePages && imageSpreadChapterId
        ? `${imageSpreadChapterId}:${pagesPerSpread}:${Math.min(pageIndex, Math.ceil(imagePages.length / pagesPerSpread) - 1)}`
        : null;
    const comicTarget = currentPageTurn.targetComicPage;
    const comicSelector = comicTarget === undefined ? undefined : `[data-comic-page-start="${comicTarget}"]`;
    const comicCount = comic ? comic.lastPageIndex - comic.firstPageIndex + 1 : 0;
    const play = (allowPending = false) => {
      if (
        expected &&
        !allowPending &&
        viewport.querySelector<HTMLElement>('[data-image-active-spread]')?.dataset.imageSpread !== expected
      ) {
        return;
      }
      if (comicSelector && !allowPending) {
        const images = viewport.querySelectorAll<HTMLImageElement>(`${comicSelector} img`);
        if (images.length < comicCount || [...images].some((image) => !image.complete)) return;
      }
      finishPaperTurn(host, sheet, viewport);
      observer?.disconnect();
    };
    const onLoad = () => play();
    const observer = expected || comicSelector ? new MutationObserver(onLoad) : null;
    observer?.observe(viewport, {
      subtree: true,
      childList: Boolean(expected || comicSelector),
      attributes: true,
      attributeFilter: ['data-image-active-spread', 'data-image-spread', 'data-comic-page-start'],
    });
    const timer = expected || comicSelector ? window.setTimeout(() => play(true), 220) : undefined;
    if (comicSelector) {
      viewport.addEventListener('load', onLoad, true);
      viewport.addEventListener('error', onLoad, true);
    }
    play();
    return () => {
      observer?.disconnect();
      window.clearTimeout(timer);
      viewport.removeEventListener('load', onLoad, true);
      viewport.removeEventListener('error', onLoad, true);
    };
  }, [
    comic?.firstPageIndex, comic?.lastPageIndex, currentChapter, currentPageTurn, imagePages,
    imageSpreadChapterId, pageIndex, pagedSheetRef, pagedViewportRef, pagesPerSpread, paperTurnHostRef,
  ]);

  const pageForBlock = useCallback(
    (blockIndex: number, step: number, textOffset?: number, translationLanguage?: TranslationLanguage) => {
      const firstImage = imagePages?.find((page) => page !== null);
      if (imagePages && firstImage) {
        return Math.floor(Math.max(0, blockIndex - firstImage.blockIndex) / pagesPerSpread);
      }
      const track = pagedTrackRef.current;
      if (track && textOffset !== undefined) {
        const rect = getReaderTextRange(track, blockIndex, textOffset, textOffset + 1, translationLanguage)?.getClientRects()[0];
        if (rect) return Math.floor((rect.left - track.getBoundingClientRect().left) / step);
      }
      const block = getReaderTextBlock(track, blockIndex, translationLanguage) ?? getReaderTextBlock(track, blockIndex);
      return block ? Math.floor(block.offsetLeft / step) : undefined;
    },
    [imagePages, pagedTrackRef, pagesPerSpread],
  );

  const scrollToJump = useCallback(
    ({ blockIndex, textOffset, translationLanguage }: ReaderJump) => {
      const root = readerContentRef.current;
      const block = getReaderTextBlock(root, blockIndex, translationLanguage) ?? getReaderTextBlock(root, blockIndex);
      if (!block) return false;
      const viewport = scrollContainerRef.current;
      if (!viewport) return false;
      const align = () => {
        const currentBlock =
          getReaderTextBlock(readerContentRef.current, blockIndex, translationLanguage) ??
          getReaderTextBlock(readerContentRef.current, blockIndex);
        if (!currentBlock) return false;
        const rect =
          textOffset === undefined
            ? undefined
            : getReaderTextRange(readerContentRef.current, blockIndex, textOffset, textOffset + 1, translationLanguage)?.getClientRects()[0];
        const target = rect ?? currentBlock.getBoundingClientRect();
        scrollViewportToRect(viewport, target, showHud ? readerHeaderRef.current : null);
        return true;
      };
      const ok = align();
      if (ok) {
        // The paragraphs above the target may have just been mounted, which moves it: align again on the next frame.
        window.requestAnimationFrame(() => {
          align();
        });
      }
      return ok;
    },
    [readerContentRef, readerHeaderRef, scrollContainerRef, showHud],
  );

  const goToChapter = useCallback(
    (
      nextIndex: number,
      options?: {
        openLastPage?: boolean;
        jumpBlock?: number;
        jumpTextOffset?: number;
        jumpTranslationLanguage?: TranslationLanguage;
        recordUndo?: boolean;
        keepPageDrag?: boolean;
      },
    ) => {
      const clamped = Math.max(0, Math.min(allChapters.length - 1, nextIndex));
      setSelectionState(null);
      setEditingAnnotation(null);
      setActiveFootnote(null);
      setPageTurn(null);
      if (comic) {
        const previous = options?.recordUndo ? comic.getPosition() : undefined;
        comic.jumpToChapter(clamped, options?.jumpBlock, options?.openLastPage);
        rememberComicJump(previous);
        return;
      }
      if (options?.recordUndo && clamped !== chapterIndex && currentChapter) {
        setUndoJumpTarget({ chapterIndex, chapterTitle: currentChapter.title });
      }
      pendingPositionRef.current = null;
      pendingOpenLastPageRef.current = Boolean(options?.openLastPage);
      const jump =
        options?.jumpBlock === undefined
          ? null
          : {
              blockIndex: options.jumpBlock,
              textOffset: options.jumpTextOffset,
              translationLanguage: options.jumpTranslationLanguage,
            };
      pendingJumpRef.current = jump;
      pendingTranslatedJump.current =
        jump?.translationLanguage &&
        (clamped !== chapterIndex || !getReaderTextBlock(readerContentRef.current, jump.blockIndex, jump.translationLanguage))
          ? { ...jump, chapterIndex: clamped }
          : null;

      if (clamped === chapterIndex) {
        if (jump) {
          const page = isPaginatedMode
            ? pageForBlock(jump.blockIndex, pageStepPx, jump.textOffset, jump.translationLanguage)
            : undefined;
          if (page !== undefined) {
            const targetPage = Math.max(0, Math.min(totalPages - 1, page));
            pageRatioRef.current = totalPages <= 1 ? 0 : targetPage / (totalPages - 1);
            setPageIndex(targetPage);
            flashBlock(jump.blockIndex);
            pendingJumpRef.current = null;
          } else if (!isPaginatedMode) {
            if (scrollToJump(jump)) {
              flashBlock(jump.blockIndex);
              pendingJumpRef.current = null;
            } else {
              // The paragraph is not in the DOM yet: a long chapter only keeps the parts around the viewport.
              chapterSegmentsRef.current?.updateWindow();
            }
          } else {
            pendingJumpRef.current = null;
          }
        }
        return;
      }

      finishScrollSave();
      if (!options?.keepPageDrag) cancelAllPageDragsRef.current();
      resetScrollSeamForJumpRef.current();
      ensureChapterLoaded(clamped);
      scrollWheelRef.current.delta = 0;
      setChapterIndex(clamped);
      setPageIndex(0);
      pageRatioRef.current = 0;
      prevTotalPagesRef.current = 1;
      const scrollRatio = !isPaginatedMode && options?.openLastPage ? 1 : 0;
      persistProgress(clamped, scrollRatio, options?.jumpBlock ?? 0, isPaginatedMode ? 0 : undefined);
    },
    [
      allChapters.length, cancelAllPageDragsRef, chapterIndex, chapterSegmentsRef, comic?.getPosition,
      comic?.jumpToChapter, currentChapter, ensureChapterLoaded, finishScrollSave, flashBlock,
      isPaginatedMode, pageForBlock, pageStepPx, persistProgress, readerContentRef, rememberComicJump,
      resetScrollSeamForJumpRef, scrollToJump, scrollWheelRef, setActiveFootnote, setChapterIndex,
      setEditingAnnotation, setSelectionState, setUndoJumpTarget, totalPages,
    ],
  );

  const recalculatePages = useCallback(() => {
    if (!isPaginatedMode || !isCurrentChapterLoaded) return;
    const vp = pagedViewportRef.current;
    const track = pagedTrackRef.current;
    if (!vp || (!track && !imagePages)) return;

    const { width, height } = viewportMetrics;
    if (width <= 0 || height <= 0 || vp.clientWidth !== width || vp.clientHeight !== height) return;

    const pages = imagePages
      ? Math.ceil(imagePages.length / pagesPerSpread)
      : Math.max(1, Math.ceil((Math.max(width, track?.scrollWidth ?? width) - 2) / pageStepPx));
    const prevTotal = prevTotalPagesRef.current;
    prevTotalPagesRef.current = pages;
    setTotalPages(pages);
    const translationPosition = translationAnchor.current;
    translationAnchor.current = null;

    if (pendingPositionRef.current) {
      const restore = pendingPositionRef.current;
      pendingPositionRef.current = null;
      const restoredPage =
        restore.pageIndex !== undefined
          ? Math.min(pages - 1, Math.max(0, restore.pageIndex))
          : Math.round((pages - 1) * restore.scrollRatio);
      pageRatioRef.current = pages <= 1 ? 0 : restoredPage / (pages - 1);
      setPageIndex(restoredPage);
      return;
    }

    if (pendingOpenLastPageRef.current) {
      pendingOpenLastPageRef.current = false;
      pageRatioRef.current = 1;
      setPageIndex(pages - 1);
      return;
    }

    if (pendingJumpRef.current) {
      const { blockIndex, textOffset, translationLanguage } = pendingJumpRef.current;
      pendingJumpRef.current = null;
      const page = pageForBlock(blockIndex, pageStepPx, textOffset, translationLanguage);
      if (page !== undefined) {
        const targetPage = Math.max(0, Math.min(pages - 1, page));
        pageRatioRef.current = pages <= 1 ? 0 : targetPage / (pages - 1);
        setPageIndex(targetPage);
        flashBlock(blockIndex);
        return;
      }
    }

    if (translationPosition && translationPosition.chapterId === currentChapter?.id) {
      const translatedPage = pageForBlock(translationPosition.blockIndex, pageStepPx, translationPosition.textOffset);
      if (translatedPage !== undefined) {
        const restoredPage = Math.min(pages - 1, Math.max(0, translatedPage));
        pageRatioRef.current = pages <= 1 ? 0 : restoredPage / (pages - 1);
        setPageIndex(restoredPage);
        return;
      }
    }

    // Preserve proportional reading position when window resizes or font size changes
    if (pages !== prevTotal && prevTotal > 1) {
      const proportionalPage = Math.max(0, Math.min(pages - 1, Math.round(pageRatioRef.current * (pages - 1))));
      setPageIndex(proportionalPage);
      return;
    }

    setPageIndex((prev) => Math.min(prev, pages - 1));
  }, [
    currentChapter?.id, flashBlock, imagePages, isCurrentChapterLoaded, isPaginatedMode,
    pageForBlock, pageStepPx, pagedTrackRef, pagedViewportRef, pagesPerSpread, viewportMetrics,
  ]);

  // Capture reading anchor before inline translations mount/unmount so viewport stays anchored.
  useLayoutEffect(() => {
    const previousChapter = lastTranslationChapter.current;
    lastTranslationChapter.current = currentChapter?.id;
    if (inlineParagraphs === translation.paragraphs) return;
    const root = readerContentRef.current;
    const viewport = isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current;
    if (root && viewport && currentChapter && currentChapter.id === previousChapter) {
      const view = viewport.getBoundingClientRect();
      for (const { element, fragment } of visibleTextBlocks(root, view, isPaginatedMode)) {
        let textOffset: number | undefined;
        if (isPaginatedMode) {
          const caret = document.caretRangeFromPoint?.(
            Math.max(view.left, fragment.left) + 1,
            Math.max(view.top, fragment.top) + 3,
          );
          if (caret && element.contains(caret.startContainer)) {
            textOffset = getTextOffsetInsideBlock(element, caret.startContainer, caret.startOffset);
          }
        }
        translationAnchor.current = {
          chapterId: currentChapter.id,
          blockIndex: Number(element.dataset.blockIdx),
          offset: fragment.top - view.top,
          textOffset,
        };
        break;
      }
    }
    setInlineTranslation(
      currentChapter && translation.paragraphs
        ? { chapterId: currentChapter.id, paragraphs: translation.paragraphs }
        : null,
    );
  }, [
    currentChapter, inlineParagraphs, isPaginatedMode, pagedViewportRef,
    readerContentRef, scrollContainerRef, setInlineTranslation, translation.paragraphs,
  ]);

  // Report visible block indices for on-demand auto-translation without tearing down ResizeObserver per stream batch.
  useEffect(() => {
    if (!canTranslate || !translation.autoTranslate) {
      setTranslationViewport(null);
      return;
    }
    const root = readerContentRef.current;
    const viewport = MEDIA_FORMATS.has(book.format)
      ? readerContentRef.current
      : isPaginatedMode
        ? pagedViewportRef.current
        : scrollContainerRef.current;
    if (!currentChapter || !root || !viewport) return;
    let timer: number;
    const measure = () => {
      const bounds = viewport.getBoundingClientRect();
      const indices: number[] = [];
      const seen = new Set<number>();
      for (const { element } of visibleTextBlocks(root, bounds, isPaginatedMode, 2, 6)) {
        const list = element.dataset.blockIdxList;
        if (list) {
          for (const part of list.split(',')) {
            const index = Number(part);
            if (Number.isFinite(index) && !seen.has(index)) {
              seen.add(index);
              indices.push(index);
            }
          }
          continue;
        }
        const index = Number(element.dataset.blockIdx);
        if (Number.isFinite(index) && !seen.has(index)) {
          seen.add(index);
          indices.push(index);
        }
      }
      setTranslationViewport((previous) =>
        previous?.chapterId === currentChapter.id &&
        previous.indices.length === indices.length &&
        previous.indices.every((index, i) => index === indices[i])
          ? previous
          : { chapterId: currentChapter.id, indices },
      );
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 110);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    observer.observe(root);
    viewport.addEventListener('scroll', schedule, { passive: true });
    root.addEventListener('transitionend', schedule);
    schedule();
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      viewport.removeEventListener('scroll', schedule);
      root.removeEventListener('transitionend', schedule);
    };
  }, [
    book.format, canTranslate, currentChapter, isPaginatedMode, pageIndex,
    pagedViewportRef, readerContentRef, scrollContainerRef, setTranslationViewport, translation.autoTranslate,
  ]);

  useLayoutEffect(() => {
    recalculatePages();
  }, [
    isPaginatedMode,
    settings.readingMode,
    settings.pageWidth,
    settings.fontSize,
    settings.lineHeight,
    settings.letterSpacing,
    settings.fontFamily,
    settings.paragraphSpacing,
    settings.textIndent,
    settings.zhConvert,
    chapterIndex,
    currentChapter,
    inlineParagraphs,
    viewportMetrics,
    recalculatePages,
  ]);

  const recalculatePagesAfterLoad = useEffectEvent(recalculatePages);
  useLayoutEffect(() => {
    const viewport = pagedViewportRef.current;
    if (!isPaginatedMode || imagePages || pdfOriginalOpen || !viewport) return;
    let frame = 0;
    const queueMeasurement = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        recalculatePagesAfterLoad();
      });
    };
    const onLoad = ({ target }: Event) => {
      if (target instanceof HTMLImageElement && !target.hasAttribute('data-sized-reader-image')) queueMeasurement();
    };
    viewport.addEventListener('load', onLoad, true);
    document.fonts.addEventListener('loadingdone', queueMeasurement);
    return () => {
      viewport.removeEventListener('load', onLoad, true);
      document.fonts.removeEventListener('loadingdone', queueMeasurement);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [imagePages, isPaginatedMode, pagedViewportRef, pdfOriginalOpen]);

  // Restore scroll anchor after inline translation updates.
  useLayoutEffect(() => {
    const anchor = translationAnchor.current;
    const viewport = scrollContainerRef.current;
    if (isPaginatedMode || !anchor || !viewport || inlineParagraphs !== translation.paragraphs) return;
    translationAnchor.current = null;
    if (anchor.chapterId !== currentChapter?.id) return;
    const block = readerContentRef.current?.querySelector(`[data-block-idx="${anchor.blockIndex}"]`);
    if (block) viewport.scrollTop += block.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset;
  }, [currentChapter, inlineParagraphs, isPaginatedMode, readerContentRef, scrollContainerRef, translation.paragraphs]);

  useLayoutEffect(() => {
    const jump = pendingJumpRef.current;
    if (!isPaginatedMode && currentChapter && jump && scrollToJump(jump)) {
      pendingJumpRef.current = null;
      flashBlock(jump.blockIndex);
    }
  }, [chapterIndex, currentChapter, flashBlock, isPaginatedMode, scrollToJump, segmentWindowTick]);

  useLayoutEffect(() => {
    const jump = pendingTranslatedJump.current;
    if (!jump || jump.chapterIndex !== chapterIndex || !translation.ready) return;
    if (!translation.visible || jump.translationLanguage !== translation.language || !canTranslate) {
      pendingTranslatedJump.current = null;
      return;
    }
    if (!inlineParagraphs || inlineParagraphs !== translation.paragraphs) return;
    pendingTranslatedJump.current = null;
    if (!inlineParagraphs[jump.blockIndex]) return;
    if (isPaginatedMode) {
      const page = pageForBlock(jump.blockIndex, pageStepPx, jump.textOffset, jump.translationLanguage);
      if (page === undefined) return;
      const target = Math.max(0, Math.min(totalPages - 1, page));
      pageRatioRef.current = totalPages <= 1 ? 0 : target / (totalPages - 1);
      setPageIndex(target);
    } else {
      scrollToJump(jump);
    }
  }, [
    canTranslate, chapterIndex, inlineParagraphs, isPaginatedMode, pageForBlock, pageStepPx, scrollToJump,
    totalPages, translation.language, translation.paragraphs, translation.ready, translation.visible,
  ]);

  const savePagedProgress = useEffectEvent(() => {
    if (comicEnabled || !isPaginatedMode || pendingPositionRef.current || pageIndex >= totalPages) return;
    const ratio = totalPages <= 1 ? 0 : pageIndex / (totalPages - 1);
    pageRatioRef.current = ratio;
    const saveRatio = totalPages <= 1 ? 1 : ratio;
    const targetChapter = chapterIndex;
    const targetPage = pageIndex;
    finishScrollSave();
    // Defer persistence until after the 540ms page-turn animation completes so
    // DB writes and App-level book updates never drop frames mid-curl.
    pendingScrollSaveRef.current = {
      timer: window.setTimeout(() => finishScrollSave(true), 620),
      save: () => {
        const blockIndex =
          findVisibleNarrationPositionRef.current()?.blockIndex ?? imagePages?.[targetPage * pagesPerSpread]?.blockIndex;
        persistProgress(targetChapter, saveRatio, blockIndex, targetPage);
      },
    };
  });

  useEffect(() => {
    savePagedProgress();
  }, [pageIndex, totalPages, isPaginatedMode, comicEnabled]);

  const moveComicPage = comic?.movePage;
  const turnComic = useCallback(
    (direction: 'next' | 'prev', clientY?: number, useDrag = false) => {
      const strip = comicViewportRef.current?.querySelector<HTMLElement>('.plip-comic-strip');
      if (strip) {
        strip.scrollBy({ top: (direction === 'next' ? 1 : -1) * strip.clientHeight * 0.85, behavior: 'smooth' });
        return;
      }
      moveComicPage?.(direction, (target) => {
        triggerPageTurn(pageDirection(direction), undefined, chapterIndex, clientY, useDrag, target);
      });
    },
    [chapterIndex, comicViewportRef, moveComicPage, pageDirection, triggerPageTurn],
  );

  const nextPageOrChapter = useCallback(
    (clientY?: number, useDrag = false) => {
      setActiveFootnote(null);
      if (comicEnabled) {
        turnComic('next', clientY, useDrag);
        return;
      }
      if (isPaginatedMode) {
        if (pageIndex < totalPages - 1) {
          triggerPageTurn('next', pageIndex + 1, chapterIndex, clientY, useDrag);
          setPageIndex((p) => p + 1);
        } else {
          const nextIndex = scanSpread ? scanSpread.start + scanSpread.count : chapterIndex + 1;
          if (nextIndex < allChapters.length) {
            goToChapter(nextIndex, { keepPageDrag: useDrag });
            triggerPageTurn('next', undefined, nextIndex, clientY, useDrag);
          } else {
            markBookFinished();
          }
        }
      } else if (scrollContainerRef.current) {
        const el = scrollContainerRef.current;
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
        if (atBottom && chapterIndex < allChapters.length - 1) goToChapter(chapterIndex + 1);
        else el.scrollBy({ top: el.clientHeight * 0.85, behavior: 'smooth' });
      }
    },
    [
      allChapters.length, chapterIndex, comicEnabled, goToChapter, isPaginatedMode, markBookFinished,
      pageIndex, scanSpread, scrollContainerRef, setActiveFootnote, totalPages, triggerPageTurn, turnComic,
    ],
  );

  const prevPageOrChapter = useCallback(
    (clientY?: number, useDrag = false) => {
      setActiveFootnote(null);
      if (comicEnabled) {
        turnComic('prev', clientY, useDrag);
        return;
      }
      if (isPaginatedMode) {
        if (pageIndex > 0) {
          triggerPageTurn('prev', pageIndex - 1, chapterIndex, clientY, useDrag);
          setPageIndex((p) => p - 1);
        } else {
          const dest = scanSpread
            ? previousScanSpreadStart(allChapters, scanSpread, isTwoColumnSpread ? 2 : 1)
            : chapterIndex - 1;
          if (dest >= 0) {
            goToChapter(dest, { openLastPage: true, keepPageDrag: useDrag });
            triggerPageTurn('prev', undefined, dest, clientY, useDrag);
          } else {
            onToast(translate('已经是第一页了'));
          }
        }
      } else if (scrollContainerRef.current) {
        const el = scrollContainerRef.current;
        if (el.scrollTop <= 16 && chapterIndex > 0) goToChapter(chapterIndex - 1);
        else el.scrollBy({ top: -el.clientHeight * 0.85, behavior: 'smooth' });
      }
    },
    [
      allChapters, chapterIndex, comicEnabled, goToChapter, isPaginatedMode, isTwoColumnSpread,
      onToast, pageIndex, scanSpread, scrollContainerRef, setActiveFootnote, triggerPageTurn, turnComic,
    ],
  );

  return {
    pageTurn,
    setPageTurn,
    pageIndex,
    setPageIndex,
    totalPages,
    pageRatioRef,
    pendingJumpRef,
    pendingPositionRef,
    pendingOpenLastPageRef,
    scanSpread,
    scanPageLabel,
    imagePages,
    imageSpreadChapterId,
    turnsAsSpread,
    currentPageTurn,
    isPageBoundary,
    triggerPageTurn,
    startInteractivePageDrag,
    pageForBlock,
    scrollToJump,
    goToChapter,
    nextPageOrChapter,
    prevPageOrChapter,
  };
}
