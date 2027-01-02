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
import { isMotionReduced } from '../../../lib/eink';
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

/**
 * Measures the untransformed CSS content-box size of the paginated viewport,
 * floored to exact integer pixels.
 *
 * Unlike `getBoundingClientRect()` (which is multiplied by ancestor transforms
 * such as `.plip-reader-screen`'s `scale(0.86)` during book-open flight) and
 * `clientWidth` (which rounds fractional widths up and causes cumulative
 * multi-column drift on mobile `<640px` where `1rem = 14.5px`), `getComputedStyle`
 * always reports exact untransformed CSS layout dimensions.
 */
export function readExactLayoutViewport(el: HTMLElement): { width: number; height: number } {
  const style = window.getComputedStyle(el);
  const rawWidth = Number.parseFloat(style.width);
  const rawHeight = Number.parseFloat(style.height);
  if (Number.isFinite(rawWidth) && rawWidth > 0 && Number.isFinite(rawHeight) && rawHeight > 0) {
    const padX =
      style.boxSizing === 'border-box'
        ? (Number.parseFloat(style.paddingLeft) || 0)
          + (Number.parseFloat(style.paddingRight) || 0)
          + (Number.parseFloat(style.borderLeftWidth) || 0)
          + (Number.parseFloat(style.borderRightWidth) || 0)
        : 0;
    const padY =
      style.boxSizing === 'border-box'
        ? (Number.parseFloat(style.paddingTop) || 0)
          + (Number.parseFloat(style.paddingBottom) || 0)
          + (Number.parseFloat(style.borderTopWidth) || 0)
          + (Number.parseFloat(style.borderBottomWidth) || 0)
        : 0;
    return {
      width: Math.floor(Math.max(0, rawWidth - padX)),
      height: Math.floor(Math.max(0, rawHeight - padY)),
    };
  }
  return {
    width: el.clientWidth,
    height: el.clientHeight,
  };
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
  trackViewportForStudy?: boolean;
  studyLayoutKey?: string;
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
  trackViewportForStudy = false,
  studyLayoutKey = '',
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
  const pageIndexRef = useRef(pageIndex);
  pageIndexRef.current = pageIndex;
  const totalPagesRef = useRef(totalPages);
  totalPagesRef.current = totalPages;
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
  const inlineParagraphsRef = useRef<Record<number, string> | undefined>(inlineParagraphs);
  inlineParagraphsRef.current = inlineParagraphs;
  const lastMeasuredInlineParagraphsRef = useRef<Record<number, string> | undefined>(inlineParagraphs);
  const lastLayoutKeyRef = useRef<string>('');
  const translationAnchor = useRef<{
    chapterId: string;
    blockIndex: number;
    offset: number;
    textOffset?: number;
    translationLanguage?: TranslationLanguage;
    targetParagraphs: Record<number, string> | undefined;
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
      const flipStyle = settings.pageFlipStyle ?? 'curl';
      if (
        !useDrag &&
        flipStyle !== 'none' &&
        host &&
        sheet &&
        viewport &&
        !isViewportResizing &&
        !isMotionReduced()
      ) {
        if (flipStyle === 'slide') {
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
            comicRtl,
          );
        }
      }
      setPageTurn({ dir, seq: ++pageTurnSequence.current, chapterIndex: targetChapter, targetPage, targetComicPage });
    },
    [chapterIndex, comicRtl, isViewportResizing, pagedSheetRef, pagedViewportRef, paperTurnHostRef, settings.pageFlipStyle, turnsAsSpread],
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
      const flipStyle = settings.pageFlipStyle ?? 'curl';
      if (
        flipStyle === 'none' ||
        !host ||
        !sheet ||
        !viewport ||
        (!comic && !hasSameChapterPage && !hasAdjacentChapter) ||
        isViewportResizing ||
        isMotionReduced()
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
        style: flipStyle,
        dual: turnsAsSpread,
        mobile: isCoarse,
        clientY,
        pageStep: !comic && !imagePages && hasSameChapterPage ? pageStepPx : undefined,
        chapterHint,
        comicPreview,
        rtl: comicRtl,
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
      if (!track || step <= 0) return undefined;
      const trackRect = track.getBoundingClientRect();
      const rawScaleX = track.offsetWidth > 0 ? trackRect.width / track.offsetWidth : 1;
      const scaleX = rawScaleX > 0.01 ? rawScaleX : 1;
      const visualStep = step * scaleX;
      const pageFromRect = (rect: DOMRect) => Math.max(0, Math.floor((rect.left - trackRect.left + 4 * scaleX) / visualStep));
      const firstNonEmptyRect = (rects: DOMRectList | undefined) => {
        if (!rects) return undefined;
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          if (r.width > 0 || r.height > 0) return r;
        }
        return undefined;
      };
      if (textOffset !== undefined) {
        const rect = firstNonEmptyRect(
          getReaderTextRange(track, blockIndex, textOffset, textOffset + 1, translationLanguage)?.getClientRects(),
        );
        if (rect) return pageFromRect(rect);
      }
      const block = getReaderTextBlock(track, blockIndex, translationLanguage) ?? getReaderTextBlock(track, blockIndex);
      if (!block) return undefined;
      // Avoid `block.offsetLeft`: WebKit multi-column layouts report column-local or 0 offsets
      // instead of the true horizontal track coordinate across pages.
      const rect = firstNonEmptyRect(block.getClientRects()) ?? block.getBoundingClientRect();
      return pageFromRect(rect);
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
            const pages = totalPagesRef.current;
            const targetPage = Math.max(0, Math.min(pages - 1, page));
            pageRatioRef.current = pages <= 1 ? 0 : targetPage / (pages - 1);
            pageIndexRef.current = targetPage;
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
      setEditingAnnotation, setSelectionState, setUndoJumpTarget,
    ],
  );

  const recalculatePages = useCallback(() => {
    if (!isPaginatedMode || !isCurrentChapterLoaded) return;
    const vp = pagedViewportRef.current;
    const track = pagedTrackRef.current;
    if (!vp || (!track && !imagePages)) return;

    const { width, height } = viewportMetrics;
    const liveViewport = readExactLayoutViewport(vp);
    if (width <= 0 || height <= 0 || liveViewport.width !== width || liveViewport.height !== height) return;

    const pages = imagePages
      ? Math.ceil(imagePages.length / pagesPerSpread)
      : Math.max(1, Math.ceil((Math.max(width, track?.scrollWidth ?? width) - 2) / pageStepPx));
    const prevTotal = prevTotalPagesRef.current;
    prevTotalPagesRef.current = pages;
    setTotalPages(pages);

    const currentInline = inlineParagraphsRef.current;
    const inlineChanged = lastMeasuredInlineParagraphsRef.current !== currentInline;
    lastMeasuredInlineParagraphsRef.current = currentInline;

    const layoutKey = `${width}:${height}:${settings.readingMode}:${settings.pageWidth}:${settings.fontSize}:${settings.lineHeight}:${settings.letterSpacing ?? 0}:${settings.fontFamily}:${settings.paragraphSpacing}:${settings.textIndent}:${settings.zhConvert}`;
    const layoutChanged = lastLayoutKeyRef.current !== '' && lastLayoutKeyRef.current !== layoutKey;
    lastLayoutKeyRef.current = layoutKey;

    const pendingAnchor = translationAnchor.current;
    const translationPosition =
      pendingAnchor && pendingAnchor.targetParagraphs === currentInline ? pendingAnchor : null;
    if (translationPosition) {
      translationAnchor.current = null;
    }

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
      const translatedPage = pageForBlock(
        translationPosition.blockIndex,
        pageStepPx,
        translationPosition.textOffset,
        translationPosition.translationLanguage,
      );
      if (translatedPage !== undefined) {
        const restoredPage = Math.min(pages - 1, Math.max(0, translatedPage));
        pageRatioRef.current = pages <= 1 ? 0 : restoredPage / (pages - 1);
        setPageIndex(restoredPage);
        return;
      }
    }

    // Preserve proportional reading position ONLY when the viewport or typography changed
    // (window resize, font size, margins). Never apply proportional scaling when `totalPages`
    // grows because inline translations streamed into upcoming pages.
    if (!inlineChanged && layoutChanged && pages !== prevTotal && prevTotal > 1) {
      const proportionalPage = Math.max(0, Math.min(pages - 1, Math.round(pageRatioRef.current * (pages - 1))));
      setPageIndex(proportionalPage);
      return;
    }

    setPageIndex((prev) => {
      const clamped = Math.min(prev, pages - 1);
      pageRatioRef.current = pages <= 1 ? 0 : clamped / (pages - 1);
      return clamped;
    });
  }, [
    currentChapter?.id, flashBlock, imagePages, isCurrentChapterLoaded, isPaginatedMode,
    pageForBlock, pageStepPx, pagedTrackRef, pagedViewportRef, pagesPerSpread,
    settings.fontFamily, settings.fontSize, settings.letterSpacing,
    settings.lineHeight, settings.pageWidth, settings.paragraphSpacing, settings.readingMode,
    settings.textIndent, settings.zhConvert, viewportMetrics,
  ]);

  // Capture reading anchor before inline translations mount/unmount so viewport stays anchored.
  useLayoutEffect(() => {
    const previousChapter = lastTranslationChapter.current;
    lastTranslationChapter.current = currentChapter?.id;
    if (inlineParagraphs === translation.paragraphs) return;
    const root = readerContentRef.current;
    const viewport = isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current;
    if (root && viewport && currentChapter && currentChapter.id === previousChapter) {
      // Find the earliest block index whose inline translation actually changed.
      // If NO block strictly before the first visible block changed, everything prior
      // to the current spread/scroll top is layout-identical — do NOT re-anchor or jump.
      const prevMap = inlineParagraphs ?? {};
      const nextMap = translation.paragraphs ?? {};
      let minChangedBlock = Number.POSITIVE_INFINITY;
      for (const k of Object.keys(prevMap)) {
        const idx = Number(k);
        if (prevMap[idx] !== nextMap[idx] && idx < minChangedBlock) minChangedBlock = idx;
      }
      for (const k of Object.keys(nextMap)) {
        const idx = Number(k);
        if (prevMap[idx] !== nextMap[idx] && idx < minChangedBlock) minChangedBlock = idx;
      }

      const view = viewport.getBoundingClientRect();
      let firstVisibleBlock = Number.POSITIVE_INFINITY;
      for (const { element } of visibleTextBlocks(root, view, isPaginatedMode, 4, 8, true)) {
        const idx = Number(element.dataset.blockIdx ?? element.dataset.translationFor);
        if (Number.isFinite(idx)) {
          firstVisibleBlock = idx;
          break;
        }
      }

      if (minChangedBlock < firstVisibleBlock) {
        const pickAnchor = (includeTranslation: boolean) => {
          let splitFallback: {
            blockIndex: number;
            offset: number;
            translationLanguage?: TranslationLanguage;
          } | null = null;
          for (const { element, fragment } of visibleTextBlocks(root, view, isPaginatedMode, 4, 8, includeTranslation)) {
            const isTranslationBlock = element.hasAttribute('data-translation-for');
            const blockIndex = Number(element.dataset.blockIdx ?? element.dataset.translationFor);
            if (!Number.isFinite(blockIndex)) continue;
            const blockTranslationLang = isTranslationBlock ? translation.language : undefined;

            if (!isPaginatedMode) {
              translationAnchor.current = {
                chapterId: currentChapter.id,
                blockIndex,
                offset: fragment.top - view.top,
                translationLanguage: blockTranslationLang,
                targetParagraphs: translation.paragraphs,
              };
              return true;
            }

            const firstRect = element.getClientRects()[0] ?? fragment;
            const startsOnCurrentSpread = firstRect.left >= view.left - 4;
            let textOffset: number | undefined;

            if (!startsOnCurrentSpread) {
              const probeX = Math.max(view.left, fragment.left) + 4;
              const probeY = Math.max(view.top, fragment.top) + Math.min(10, Math.max(4, fragment.height * 0.35));
              const caret = document.caretRangeFromPoint?.(probeX, probeY);
              if (caret && element.contains(caret.startContainer)) {
                const candidateOffset = getTextOffsetInsideBlock(element, caret.startContainer, caret.startOffset);
                const verifyRect = getReaderTextRange(
                  root,
                  blockIndex,
                  candidateOffset,
                  candidateOffset + 1,
                  blockTranslationLang,
                )?.getClientRects()[0];
                if (verifyRect && verifyRect.right > view.left + 2 && verifyRect.left < view.right - 2) {
                  textOffset = candidateOffset;
                }
              }
              if (textOffset === undefined) {
                splitFallback ??= {
                  blockIndex,
                  offset: fragment.top - view.top,
                  translationLanguage: blockTranslationLang,
                };
                continue;
              }
            }

            translationAnchor.current = {
              chapterId: currentChapter.id,
              blockIndex,
              offset: fragment.top - view.top,
              textOffset,
              translationLanguage: blockTranslationLang,
              targetParagraphs: translation.paragraphs,
            };
            return true;
          }
          if (splitFallback) {
            translationAnchor.current = {
              chapterId: currentChapter.id,
              blockIndex: splitFallback.blockIndex,
              offset: splitFallback.offset,
              translationLanguage: splitFallback.translationLanguage,
              targetParagraphs: translation.paragraphs,
            };
            return true;
          }
          return false;
        };

        if (!pickAnchor(false)) {
          pickAnchor(true);
        }
      } else {
        translationAnchor.current = null;
      }
    }
    setInlineTranslation(
      currentChapter && translation.paragraphs
        ? { chapterId: currentChapter.id, paragraphs: translation.paragraphs }
        : null,
    );
  }, [
    currentChapter, inlineParagraphs, isPaginatedMode, pagedViewportRef,
    readerContentRef, scrollContainerRef, setInlineTranslation, translation.language, translation.paragraphs,
  ]);

  // Report visible block indices for on-demand auto-translation and study analysis without
  // tearing down ResizeObserver on every page turn or scanning DOM rects mid-scroll fling.
  const scheduleTranslationViewportRef = useRef<((delayMs?: number) => void) | null>(null);
  useEffect(() => {
    if (!canTranslate || (!translation.autoTranslate && !trackViewportForStudy)) {
      scheduleTranslationViewportRef.current = null;
      setTranslationViewport(null);
      return;
    }
    const root = readerContentRef.current;
    const viewport = MEDIA_FORMATS.has(book.format)
      ? readerContentRef.current
      : isPaginatedMode
        ? pagedViewportRef.current
        : scrollContainerRef.current;
    if (!currentChapter || !root || !viewport) {
      scheduleTranslationViewportRef.current = null;
      return;
    }
    let timer = 0;
    const measure = () => {
      timer = 0;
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
    const schedule = (delayMs = 110) => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(measure, delayMs);
    };
    scheduleTranslationViewportRef.current = schedule;
    const onResizeOrTransition = () => schedule(110);
    const observer = new ResizeObserver(onResizeOrTransition);
    observer.observe(viewport);
    observer.observe(root);
    root.addEventListener('transitionend', onResizeOrTransition);

    const supportsScrollEnd = typeof window !== 'undefined' && 'onscrollend' in window;
    const onScroll = () => schedule(supportsScrollEnd ? 420 : 240);
    const onScrollEnd = () => schedule(40);
    if (!isPaginatedMode) {
      viewport.addEventListener('scroll', onScroll, { passive: true });
      if (supportsScrollEnd) {
        viewport.addEventListener('scrollend', onScrollEnd, { passive: true });
      }
    }
    schedule(110);
    return () => {
      scheduleTranslationViewportRef.current = null;
      if (timer) window.clearTimeout(timer);
      observer.disconnect();
      root.removeEventListener('transitionend', onResizeOrTransition);
      if (!isPaginatedMode) {
        viewport.removeEventListener('scroll', onScroll);
        if (supportsScrollEnd) {
          viewport.removeEventListener('scrollend', onScrollEnd);
        }
      }
    };
  }, [
    book.format, canTranslate, currentChapter, isPaginatedMode,
    pagedViewportRef, readerContentRef, scrollContainerRef, setTranslationViewport,
    trackViewportForStudy, translation.autoTranslate,
  ]);

  useEffect(() => {
    if (!isPaginatedMode) return;
    scheduleTranslationViewportRef.current?.(110);
  }, [isPaginatedMode, pageIndex]);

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
    studyLayoutKey,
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
    if (isPaginatedMode || !anchor || !viewport || inlineParagraphs !== anchor.targetParagraphs) return;
    translationAnchor.current = null;
    if (anchor.chapterId !== currentChapter?.id) return;
    const block =
      getReaderTextBlock(readerContentRef.current, anchor.blockIndex, anchor.translationLanguage) ??
      readerContentRef.current?.querySelector<HTMLElement>(`[data-block-idx="${anchor.blockIndex}"]`);
    if (block) {
      const delta = block.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset;
      if (Math.abs(delta) > 0.5) viewport.scrollTop += delta;
    }
  }, [currentChapter, inlineParagraphs, isPaginatedMode, readerContentRef, scrollContainerRef]);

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
        const currentPage = pageIndexRef.current;
        const currentTotal = totalPagesRef.current;
        if (currentPage < currentTotal - 1) {
          const nextPage = currentPage + 1;
          pageIndexRef.current = nextPage;
          triggerPageTurn('next', nextPage, chapterIndex, clientY, useDrag);
          setPageIndex(nextPage);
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
      scanSpread, scrollContainerRef, setActiveFootnote, triggerPageTurn, turnComic,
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
        const currentPage = pageIndexRef.current;
        if (currentPage > 0) {
          const prevPage = currentPage - 1;
          pageIndexRef.current = prevPage;
          triggerPageTurn('prev', prevPage, chapterIndex, clientY, useDrag);
          setPageIndex(prevPage);
        } else {
          const dest = scanSpread
            ? previousScanSpreadStart(allChapters, scanSpread, isTwoColumnSpread ? 2 : 1)
            : chapterIndex - 1;
          if (dest >= 0) {
            goToChapter(dest, { openLastPage: true, keepPageDrag: useDrag });
            triggerPageTurn('prev', undefined, dest, clientY, useDrag);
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
      scanSpread, scrollContainerRef, setActiveFootnote, triggerPageTurn, turnComic,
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
