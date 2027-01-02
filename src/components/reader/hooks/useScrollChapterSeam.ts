import {
  startTransition,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { ChapterData } from '../../../types/book';
import { getReaderTextBlock } from '../../../lib/text/annotatedText';
import { shouldDemoteToPreviousChapter, shouldPromoteToNextChapter } from '../scrollChapterSeam';
import { getScrollRatio, type ReaderJump } from '../readerParts';
import type { ChapterSegmentsHandle } from '../ChapterSegments';
import { scrollViewportToRect } from './useReaderSearch';

// A picture sitting on the previous chapter can change box height by a pixel
// as it paints. Correcting that shoves the picture while the chapter stays put.
const SEAM_SCROLL_SLOP = 2;

function isAtScrollStart(container: HTMLDivElement | null): boolean {
  return !!container && container.scrollTop <= 2;
}

function isAtScrollEnd(container: HTMLDivElement | null): boolean {
  return !!container && container.scrollHeight - container.clientHeight - container.scrollTop <= 2;
}

export interface PendingPositionRestore {
  scrollRatio: number;
  pageIndex?: number;
  blockIndex?: number;
}

export interface UseScrollChapterSeamOptions {
  allChapters: ChapterData[];
  loadedChapters: Set<number>;
  chaptersFullyLoadedRef: RefObject<boolean>;
  chapterIndex: number;
  currentChapter: ChapterData | undefined;
  isCurrentChapterLoaded: boolean;
  isPaginatedMode: boolean;
  pdfOriginalOpen: boolean;
  showHud: boolean;
  hasActiveFootnote: boolean;
  isAudioPlayingForThisBook: boolean;
  audioChapterIndex: number | null;
  audioActiveBlockIndex: number | null;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  readerContentRef: RefObject<HTMLDivElement | null>;
  readerHeaderRef: RefObject<HTMLElement | null>;
  prevChapterElRef: RefObject<HTMLElement | null>;
  nextChapterElRef: RefObject<HTMLElement | null>;
  chapterSegmentsRef: RefObject<ChapterSegmentsHandle | null>;
  pendingJumpRef: RefObject<ReaderJump | null>;
  pendingPositionRef: RefObject<PendingPositionRestore | null>;
  pendingOpenLastPageRef: RefObject<boolean>;
  pendingScrollSaveRef: RefObject<{ timer: number; save: () => void } | null>;
  activeTtsRangeRef: RefObject<Range | null>;
  audioFollowActiveRef: RefObject<boolean>;
  lastAutoFollowScrollAtRef: RefObject<number>;
  setChapterIndex: Dispatch<SetStateAction<number>>;
  clearActiveFootnote: () => void;
  ensureChapterLoaded: (idx: number) => void;
  finishScrollSave: (save?: boolean) => void;
  persistProgress: (chIdx: number, ratioInChapter: number, blockIndex?: number, savedPageIndex?: number) => void;
  findVisibleNarrationPosition: () => { chapterIndex: number; blockIndex: number; textOffset?: number } | undefined;
}

/**
 * Owns continuous-scroll chapter seams: boundary IntersectionObserver preview,
 * natural scroll promotion/demotion with sub-pixel anchor preservation,
 * ResizeObserver height-change compensation above the active chapter, and
 * debounced scroll-progress persistence.
 */
export function useScrollChapterSeam({
  allChapters,
  loadedChapters,
  chaptersFullyLoadedRef,
  chapterIndex,
  currentChapter,
  isCurrentChapterLoaded,
  isPaginatedMode,
  pdfOriginalOpen,
  showHud,
  hasActiveFootnote,
  isAudioPlayingForThisBook,
  audioChapterIndex,
  audioActiveBlockIndex,
  scrollContainerRef,
  readerContentRef,
  readerHeaderRef,
  prevChapterElRef,
  nextChapterElRef,
  chapterSegmentsRef,
  pendingJumpRef,
  pendingPositionRef,
  pendingOpenLastPageRef,
  pendingScrollSaveRef,
  activeTtsRangeRef,
  audioFollowActiveRef,
  lastAutoFollowScrollAtRef,
  setChapterIndex,
  clearActiveFootnote,
  ensureChapterLoaded,
  finishScrollSave,
  persistProgress,
  findVisibleNarrationPosition,
}: UseScrollChapterSeamOptions) {
  const previousChapterBoundaryRef = useRef<HTMLSpanElement>(null);
  const nextChapterBoundaryRef = useRef<HTMLSpanElement>(null);
  const [scrollPreview, setScrollPreview] = useState<{ chapter: number; previous: boolean; next: boolean } | null>(null);

  const seamSampleRef = useRef<{
    chapter: number;
    scrollTop: number;
    scrollHeight: number;
    nextFromTop: number | null;
    prevBottomFromTop: number | null;
    articleFromTop: number | null;
  } | null>(null);
  const showHudRef = useRef(showHud);
  showHudRef.current = showHud;
  const scrollAnchorRef = useRef<{
    chapterIndex: number;
    offsetFromViewportTop: number;
    edge: 'top' | 'bottom';
  } | null>(null);
  const lastActiveChapterTopRef = useRef<{ chapterIndex: number; offsetTop: number } | null>(null);
  const promotingChapterRef = useRef<number | null>(null);
  const pendingScrollChapterRef = useRef(chapterIndex);

  const showScrollPreview = !isPaginatedMode && scrollPreview?.chapter === chapterIndex;
  const prevScrollChapter =
    showScrollPreview &&
    scrollPreview.previous &&
    chapterIndex > 0 &&
    (chaptersFullyLoadedRef.current || loadedChapters.has(chapterIndex - 1))
      ? allChapters[chapterIndex - 1]
      : undefined;
  const nextScrollChapter =
    showScrollPreview &&
    scrollPreview.next &&
    chapterIndex < allChapters.length - 1 &&
    (chaptersFullyLoadedRef.current || loadedChapters.has(chapterIndex + 1))
      ? allChapters[chapterIndex + 1]
      : undefined;
  const prevScrollChapterReady = Boolean(prevScrollChapter);

  const resetScrollSeamForJump = useCallback(() => {
    setScrollPreview(null);
    scrollAnchorRef.current = null;
    promotingChapterRef.current = null;
  }, []);

  const promoteScrollChapter = useCallback(
    (nextIndex: number) => {
      if (nextIndex < 0 || nextIndex >= allChapters.length || nextIndex === chapterIndex) return;
      if (promotingChapterRef.current === nextIndex) return;
      promotingChapterRef.current = nextIndex;
      finishScrollSave();
      clearActiveFootnote();
      ensureChapterLoaded(nextIndex);
      setScrollPreview({ chapter: nextIndex, previous: nextIndex > chapterIndex, next: nextIndex < chapterIndex });
      setChapterIndex(nextIndex);
      persistProgress(nextIndex, nextIndex > chapterIndex ? 0 : 1, 0, undefined);
    },
    [allChapters.length, chapterIndex, clearActiveFootnote, ensureChapterLoaded, finishScrollSave, persistProgress, setChapterIndex],
  );

  // Observe chapter start/end sentinels to pre-mount adjacent chapters before the user reaches the seam.
  useEffect(() => {
    if (isPaginatedMode || pdfOriginalOpen || !isCurrentChapterLoaded) return;
    const viewport = scrollContainerRef.current;
    const previous = previousChapterBoundaryRef.current;
    const next = nextChapterBoundaryRef.current;
    if (!viewport || (!previous && !next)) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const showPrevious = previous && entries.some((entry) => entry.isIntersecting && entry.target === previous);
        const showNext = next && entries.some((entry) => entry.isIntersecting && entry.target === next);
        if (!showPrevious && !showNext) return;
        if (showPrevious) {
          observer.unobserve(previous);
          ensureChapterLoaded(chapterIndex - 1);
        }
        if (showNext) {
          observer.unobserve(next);
          ensureChapterLoaded(chapterIndex + 1);
        }
        startTransition(() => {
          setScrollPreview((current) => ({
            chapter: chapterIndex,
            previous: Boolean(showPrevious || (current?.chapter === chapterIndex && current.previous)),
            next: Boolean(showNext || (current?.chapter === chapterIndex && current.next)),
          }));
        });
      },
      { root: viewport, rootMargin: `${Math.max(640, viewport.clientHeight * 2)}px 0px` },
    );
    if (previous) observer.observe(previous);
    if (next) observer.observe(next);
    return () => observer.disconnect();
  }, [allChapters.length, chapterIndex, ensureChapterLoaded, isCurrentChapterLoaded, isPaginatedMode, pdfOriginalOpen, scrollContainerRef]);

  // Preserve scroll anchor across natural chapter promotions, saved restores, and async prev-chapter mounts.
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const article = readerContentRef.current;
    if (isPaginatedMode || !container || !article) return;

    promotingChapterRef.current = null;

    // 1. Seamless natural scroll promotion: preserve exact sub-pixel viewport position with zero jump.
    const anchor = scrollAnchorRef.current;
    if (anchor && anchor.chapterIndex === chapterIndex) {
      scrollAnchorRef.current = null;
      const articleRect = article.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      const newEdge = (anchor.edge === 'bottom' ? articleRect.bottom : articleRect.top) - containerRect.top;
      container.scrollTop += newEdge - anchor.offsetFromViewportTop;
      if (anchor.edge === 'bottom') {
        chapterSegmentsRef.current?.updateWindow();
      }
      lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
      return;
    }

    // 2. Restore saved scroll ratio on initial open or paged -> scroll switch.
    const restore = pendingPositionRef.current;
    if (restore && isCurrentChapterLoaded) {
      pendingPositionRef.current = null;
      const anchorEl = restore.blockIndex === undefined ? null : getReaderTextBlock(article, restore.blockIndex);
      if (anchorEl) {
        scrollViewportToRect(container, anchorEl.getBoundingClientRect(), showHudRef.current ? readerHeaderRef.current : null);
      } else {
        const maxInChapter = Math.max(0, article.offsetHeight - container.clientHeight);
        container.scrollTop = article.offsetTop + maxInChapter * restore.scrollRatio;
      }
      lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
      return;
    }

    // 3. Same chapter while prevChapter asynchronously mounted/resized above: compensate offsetTop delta.
    if (lastActiveChapterTopRef.current && lastActiveChapterTopRef.current.chapterIndex === chapterIndex) {
      const delta = article.offsetTop - lastActiveChapterTopRef.current.offsetTop;
      if (Math.abs(delta) >= SEAM_SCROLL_SLOP) container.scrollTop += delta;
      lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
      return;
    }

    // 4. Explicit chapter jump (TOC, scrubber, search, bookmark, audiobook): align to the active chapter.
    if (pendingOpenLastPageRef.current) {
      pendingOpenLastPageRef.current = false;
      container.scrollTop = Math.max(article.offsetTop, article.offsetTop + article.offsetHeight - container.clientHeight);
    } else {
      container.scrollTop = article.offsetTop;
    }
    lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
  }, [
    chapterIndex,
    chapterSegmentsRef,
    currentChapter,
    isCurrentChapterLoaded,
    isPaginatedMode,
    pendingOpenLastPageRef,
    pendingPositionRef,
    prevScrollChapterReady,
    readerContentRef,
    readerHeaderRef,
    scrollContainerRef,
  ]);

  // Keep viewport pixel-locked if prevScrollChapter changes height above us.
  useEffect(() => {
    const prevEl = prevChapterElRef.current;
    if (isPaginatedMode || !prevEl || typeof ResizeObserver === 'undefined') return;
    let hold = false;
    const observer = new ResizeObserver(() => {
      const container = scrollContainerRef.current;
      const article = readerContentRef.current;
      const locked = lastActiveChapterTopRef.current;
      if (hold || !container || !article || !locked || locked.chapterIndex !== chapterIndex) return;
      const delta = article.offsetTop - locked.offsetTop;
      if (Math.abs(delta) < SEAM_SCROLL_SLOP) {
        locked.offsetTop = article.offsetTop;
        return;
      }
      hold = true;
      container.scrollTop += delta;
      locked.offsetTop = article.offsetTop;
      requestAnimationFrame(() => {
        hold = false;
      });
    });
    observer.observe(prevEl);
    return () => observer.disconnect();
  }, [chapterIndex, isPaginatedMode, prevScrollChapterReady, readerContentRef, scrollContainerRef]);

  const saveDeferredScrollProgress = useEffectEvent(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const targetChapter = pendingScrollChapterRef.current;
    persistProgress(targetChapter, getScrollRatio(el, readerContentRef.current), findVisibleNarrationPosition()?.blockIndex);
    if (
      isAudioPlayingForThisBook &&
      audioChapterIndex === targetChapter &&
      performance.now() - lastAutoFollowScrollAtRef.current > 850
    ) {
      const root = readerContentRef.current;
      const activeRange = activeTtsRangeRef.current?.startContainer.isConnected ? activeTtsRangeRef.current : null;
      const mark =
        root?.querySelector<HTMLElement>('[data-tts-highlight="true"]') ??
        activeRange ??
        (audioActiveBlockIndex !== null ? root?.querySelector<HTMLElement>(`[data-block-idx="${audioActiveBlockIndex}"]`) : null);
      if (mark) {
        const vpRect = el.getBoundingClientRect();
        const mRect = mark.getBoundingClientRect();
        audioFollowActiveRef.current = mRect.bottom > vpRect.top - 80 && mRect.top < vpRect.bottom + 80;
      }
    }
  });

  const lastScrollSaveArmAtRef = useRef(0);

  const armScrollProgressSave = useCallback(
    (delayMs: number, force = false) => {
      const now = performance.now();
      if (!force && pendingScrollSaveRef.current && now - lastScrollSaveArmAtRef.current < Math.min(260, delayMs * 0.5)) {
        return;
      }
      lastScrollSaveArmAtRef.current = now;
      finishScrollSave();
      pendingScrollSaveRef.current = {
        timer: window.setTimeout(() => finishScrollSave(true), delayMs),
        save: saveDeferredScrollProgress,
      };
    },
    [finishScrollSave, pendingScrollSaveRef],
  );

  const handleScrollEnd = useEffectEvent(() => {
    if (isPaginatedMode || !pendingScrollSaveRef.current) return;
    armScrollProgressSave(140, true);
  });

  const handleScrollFrame = useEffectEvent(() => {
    chapterSegmentsRef.current?.updateWindow();
    const container = scrollContainerRef.current;
    if (isPaginatedMode || !container) return;
    if (hasActiveFootnote) clearActiveFootnote();

    if (!pendingJumpRef.current && !pendingPositionRef.current && promotingChapterRef.current === null) {
      const nextEl = nextChapterElRef.current;
      const prevEl = prevChapterElRef.current;
      const article = readerContentRef.current;
      const scrollTop = container.scrollTop;
      const scrollHeight = container.scrollHeight;
      const viewHeight = container.clientHeight;
      const sample = seamSampleRef.current;
      const sameLayout = !!sample && sample.chapter === chapterIndex && sample.scrollHeight === scrollHeight;
      const delta = sameLayout && sample ? scrollTop - sample.scrollTop : 0;
      const predict = (value: number | null) => (value == null ? null : value - delta);
      const predictedNext = sameLayout && sample ? predict(sample.nextFromTop) : null;
      const predictedPrevBottom = sameLayout && sample ? predict(sample.prevBottomFromTop) : null;
      const predictedArticle = sameLayout && sample ? predict(sample.articleFromTop) : null;
      const seamsFar =
        sameLayout &&
        (predictedNext == null || predictedNext > viewHeight * 0.7) &&
        (predictedPrevBottom == null || predictedPrevBottom < viewHeight * -0.2) &&
        (predictedArticle == null || predictedArticle < viewHeight * 0.45) &&
        !isAtScrollEnd(container) &&
        !isAtScrollStart(container);
      if (!seamsFar && (nextEl || prevEl)) {
        const vpRect = container.getBoundingClientRect();
        const nextTop = nextEl ? nextEl.getBoundingClientRect().top : null;
        const prevRect = prevEl ? prevEl.getBoundingClientRect() : undefined;
        const articleTop = article ? article.getBoundingClientRect().top : null;
        seamSampleRef.current = {
          chapter: chapterIndex,
          scrollTop,
          scrollHeight,
          nextFromTop: nextTop == null ? null : nextTop - vpRect.top,
          prevBottomFromTop: prevRect ? prevRect.bottom - vpRect.top : null,
          articleFromTop: articleTop == null ? null : articleTop - vpRect.top,
        };
        const previousStillVisible = !!(prevRect && prevRect.bottom > vpRect.top + 1);
        if (nextTop != null && chapterIndex < allChapters.length - 1) {
          const seamFromTop = nextTop - vpRect.top;
          if (shouldPromoteToNextChapter(seamFromTop, vpRect.height, isAtScrollEnd(container), previousStillVisible)) {
            scrollAnchorRef.current = {
              chapterIndex: chapterIndex + 1,
              offsetFromViewportTop: seamFromTop,
              edge: 'top',
            };
            promoteScrollChapter(chapterIndex + 1);
            return;
          }
        }
        if (prevRect && articleTop != null && chapterIndex > 0) {
          if (
            shouldDemoteToPreviousChapter(
              articleTop - vpRect.top,
              vpRect.height,
              previousStillVisible,
              isAtScrollStart(container),
              prevRect.height,
            )
          ) {
            scrollAnchorRef.current = {
              chapterIndex: chapterIndex - 1,
              offsetFromViewportTop: prevRect.bottom - vpRect.top,
              edge: 'bottom',
            };
            promoteScrollChapter(chapterIndex - 1);
            return;
          }
        }
      }
    }

    pendingScrollChapterRef.current = chapterIndex;
    // Defer DB write + App progress sync until scrolling settles (`scrollend` when
    // supported, or debounced fallback) so mid-fling frames stay free of layout/DB work.
    const supportsScrollEnd = typeof window !== 'undefined' && 'onscrollend' in window;
    armScrollProgressSave(supportsScrollEnd ? 950 : 420);
  });

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (isPaginatedMode || pdfOriginalOpen || !container) return;
    let frame = 0;
    const onScroll = () => {
      if (!frame) {
        frame = window.requestAnimationFrame(() => {
          frame = 0;
          handleScrollFrame();
        });
      }
    };
    const supportsScrollEnd = typeof window !== 'undefined' && 'onscrollend' in window;
    const onScrollEnd = () => handleScrollEnd();
    container.addEventListener('scroll', onScroll, { passive: true });
    if (supportsScrollEnd) {
      container.addEventListener('scrollend', onScrollEnd, { passive: true });
    }
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (supportsScrollEnd) {
        container.removeEventListener('scrollend', onScrollEnd);
      }
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [isPaginatedMode, pdfOriginalOpen, scrollContainerRef]);

  return {
    previousChapterBoundaryRef,
    nextChapterBoundaryRef,
    prevScrollChapter,
    nextScrollChapter,
    resetScrollSeamForJump,
  };
}
