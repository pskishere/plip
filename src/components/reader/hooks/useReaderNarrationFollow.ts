import { useCallback, useEffect, useRef, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from 'react';
import type { ChapterData, ReadingProgress, ZhConvertMode } from '../../../types/book';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import { getFirstVisibleReaderTextOffset, getReaderTextBlock, getReaderTextRange } from '../../../lib/text/annotatedText';
import { convertZhText } from '../../../lib/text/zhConvert';
import { buildRangesInBlock, buildSpanningRange } from '../../../lib/text/customHighlight';
import type { ReaderHighlightStore } from '../../../lib/reader/readerHighlightStore';
import { findTtsSentenceRange } from '../../../lib/text/ttsHighlightRange';
import { pdfPageForPosition } from '../pdfPageLocations';
import { firstVisibleNarrationBlock, narrationViewport, type ActivePanel } from '../readerParts';
import { findMediaCueRow, findMediaCueTextBlock } from './useReaderSearch';

export interface UseReaderNarrationFollowOptions {
  allChapters: ChapterData[];
  chapterIndex: number;
  isPaginatedMode: boolean;
  comicEnabled: boolean;
  pdfOriginalOpen: boolean;
  pdfPageInfo: { page: number; count: number } | null;
  lastOriginalPageRef: RefObject<{ page: number; chapterIndex: number; blockIndex: number } | null>;
  lastSavedProgressRef: RefObject<Omit<ReadingProgress, 'pageIndex'> & { pageIndex?: number | null }>;
  audioChapterIndex: number | null;
  audioActiveBlockIndex: number | null;
  audioSentenceText: string | null;
  audioSentenceStartOffset: number | null;
  audioTranslationLanguage?: TranslationLanguage | null;
  isAudioPlayingForThisBook: boolean;
  isAudioPausedForThisBook: boolean;
  translationLanguage: TranslationLanguage;
  zhConvert: ZhConvertMode;
  useNativeHighlights: boolean;
  highlightStore?: ReaderHighlightStore;
  mediaEnabled?: boolean;
  showHud: boolean;
  hasMiniPlayer: boolean;
  scrollBottomPad: number;
  pageIndex: number;
  totalPages: number;
  pageStepPx: number;
  segmentWindowTick: number;
  renderedBlocks: ReactNode[] | undefined;
  readerContentRef: RefObject<HTMLDivElement | null>;
  readerHeaderRef: RefObject<HTMLElement | null>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  pagedViewportRef: RefObject<HTMLDivElement | null>;
  pagedTrackRef: RefObject<HTMLDivElement | null>;
  prevChapterElRef: RefObject<HTMLElement | null>;
  nextChapterElRef: RefObject<HTMLElement | null>;
  setPdfPageRequest: Dispatch<SetStateAction<((pageCount: number) => number) | null>>;
  setPageIndex: Dispatch<SetStateAction<number>>;
  setActivePanel: Dispatch<SetStateAction<ActivePanel>>;
  goToChapter: (nextIndex: number) => void;
  triggerPageTurn: (dir: 'next' | 'prev', targetPage?: number, targetChapter?: number) => void;
  onStartListening: (chapterIndex: number, blockIndex: number, language?: TranslationLanguage | null, textOffset?: number) => void;
  onSwitchListeningLanguage?: (language: TranslationLanguage | null) => void;
  onToggleAudioPlay?: () => void;
}

export function useReaderNarrationFollow({
  allChapters,
  chapterIndex,
  isPaginatedMode,
  comicEnabled,
  pdfOriginalOpen,
  pdfPageInfo,
  lastOriginalPageRef,
  lastSavedProgressRef,
  audioChapterIndex,
  audioActiveBlockIndex,
  audioSentenceText,
  audioSentenceStartOffset,
  audioTranslationLanguage,
  isAudioPlayingForThisBook,
  isAudioPausedForThisBook,
  translationLanguage,
  zhConvert,
  useNativeHighlights,
  highlightStore,
  mediaEnabled = false,
  showHud,
  hasMiniPlayer,
  scrollBottomPad,
  pageIndex,
  totalPages,
  pageStepPx,
  segmentWindowTick,
  renderedBlocks,
  readerContentRef,
  readerHeaderRef,
  scrollContainerRef,
  pagedViewportRef,
  pagedTrackRef,
  prevChapterElRef,
  nextChapterElRef,
  setPdfPageRequest,
  setPageIndex,
  setActivePanel,
  goToChapter,
  triggerPageTurn,
  onStartListening,
  onSwitchListeningLanguage,
  onToggleAudioPlay,
}: UseReaderNarrationFollowOptions) {
  const audioFollowActiveRef = useRef(true);
  const lastAutoFollowScrollAtRef = useRef(0);
  const activeTtsRangeRef = useRef<Range | null>(null);
  const lastFollowedAudioPageRef = useRef<number | null>(null);
  const lastNarrationCursorRef = useRef<string | null>(null);
  const prevAudioChapterRef = useRef<number | null>(null);
  const prevAudioPlayingRef = useRef(false);

  const narratedBlock =
    audioChapterIndex === chapterIndex && (isAudioPlayingForThisBook || isAudioPausedForThisBook)
      ? audioActiveBlockIndex
      : null;

  // Tight highlight overlay: zero-DOM-mutation TTS sentence follow highlight.
  // Declared before the auto-follow effect so `activeTtsRangeRef` is always updated first
  // whenever `renderedBlocks` (e.g. streaming translations) re-renders.
  useEffect(() => {
    if (!useNativeHighlights) {
      activeTtsRangeRef.current = null;
      highlightStore?.clear('tts');
      return;
    }
    const root = readerContentRef.current;
    const isNarrating = isAudioPlayingForThisBook || isAudioPausedForThisBook;
    if (!root || !isNarrating || audioChapterIndex === null || audioActiveBlockIndex === null || !audioSentenceText) {
      activeTtsRangeRef.current = null;
      highlightStore?.clear('tts');
      return;
    }
    if (!mediaEnabled && audioChapterIndex !== chapterIndex) {
      activeTtsRangeRef.current = null;
      highlightStore?.clear('tts');
      return;
    }
    let targetEl: HTMLElement | null = null;
    if (mediaEnabled) {
      const row = findMediaCueRow(root, audioChapterIndex, audioActiveBlockIndex);
      if (row) {
        targetEl = audioTranslationLanguage
          ? row.querySelector<HTMLElement>(
              `[data-translation-for][lang="${CSS.escape(audioTranslationLanguage)}"]`,
            )
          : findMediaCueTextBlock(row);
      }
    } else {
      targetEl = getReaderTextBlock(root, audioActiveBlockIndex, audioTranslationLanguage ?? undefined);
    }
    const plain = targetEl?.dataset.plainText;
    if (!targetEl || !plain) {
      activeTtsRangeRef.current = null;
      highlightStore?.clear('tts');
      return;
    }
    const sentenceToMatch = audioTranslationLanguage
      ? audioSentenceText
      : convertZhText(audioSentenceText, zhConvert);
    const match = findTtsSentenceRange(plain, sentenceToMatch, audioSentenceStartOffset);
    if (!match) {
      activeTtsRangeRef.current = null;
      highlightStore?.clear('tts');
      return;
    }
    const ranges = buildRangesInBlock(targetEl, [match]);
    activeTtsRangeRef.current = buildSpanningRange(ranges);
    highlightStore?.setGroups('tts', ranges.length > 0 ? [ranges] : []);
    return () => {
      activeTtsRangeRef.current = null;
      highlightStore?.clear('tts');
    };
  }, [
    useNativeHighlights,
    highlightStore,
    mediaEnabled,
    isAudioPlayingForThisBook,
    isAudioPausedForThisBook,
    audioChapterIndex,
    audioActiveBlockIndex,
    audioSentenceText,
    audioSentenceStartOffset,
    audioTranslationLanguage,
    zhConvert,
    chapterIndex,
    isPaginatedMode,
    segmentWindowTick,
    renderedBlocks,
    readerContentRef,
  ]);

  // Auto-follow audiobook narration (scroll keeps highlight clear of bottom HUD;
  // paged/dual turns pages automatically; advances chapters when actively following).
  useEffect(() => {
    const justStarted = isAudioPlayingForThisBook && !prevAudioPlayingRef.current;
    prevAudioPlayingRef.current = isAudioPlayingForThisBook;
    if (justStarted) {
      audioFollowActiveRef.current = true;
      lastFollowedAudioPageRef.current = null;
      lastNarrationCursorRef.current = null;
    }

    const prevAudioCh = prevAudioChapterRef.current;
    prevAudioChapterRef.current = isAudioPlayingForThisBook ? audioChapterIndex : null;

    if (!isAudioPlayingForThisBook || audioChapterIndex === null) return;

    if (pdfOriginalOpen) {
      if (pdfPageInfo && pdfPageInfo.count > 0 && audioActiveBlockIndex !== null) {
        const targetPage = pdfPageForPosition(allChapters, pdfPageInfo.count, audioChapterIndex, audioActiveBlockIndex);
        if (targetPage !== pdfPageInfo.page) {
          setPdfPageRequest(() => () => targetPage);
        }
      }
      return;
    }

    if (
      audioChapterIndex !== chapterIndex &&
      prevAudioCh === chapterIndex &&
      audioFollowActiveRef.current &&
      audioChapterIndex >= 0 &&
      audioChapterIndex < allChapters.length
    ) {
      lastFollowedAudioPageRef.current = 0;
      lastNarrationCursorRef.current = null;
      goToChapter(audioChapterIndex);
      return;
    }

    if (audioChapterIndex !== chapterIndex || audioActiveBlockIndex === null) return;

    const cursorKey = `${audioChapterIndex}:${audioActiveBlockIndex}:${audioSentenceStartOffset ?? ''}:${audioSentenceText ?? ''}`;
    const narrationAdvanced = justStarted || lastNarrationCursorRef.current !== cursorKey;
    lastNarrationCursorRef.current = cursorKey;

    const rafId = window.requestAnimationFrame(() => {
      const root = readerContentRef.current;
      if (!root) return;
      const highlights = Array.from(root.querySelectorAll<HTMLElement>('[data-tts-highlight="true"]'));
      const translatedBlock =
        audioTranslationLanguage === translationLanguage
          ? root.querySelector<HTMLElement>(`[data-translation-for="${audioActiveBlockIndex}"]`)
          : null;
      const sourceBlock = root.querySelector<HTMLElement>(`[data-block-idx="${audioActiveBlockIndex}"]`);
      const activeRange = activeTtsRangeRef.current?.startContainer.isConnected ? activeTtsRangeRef.current : null;
      const targetEl = highlights[0] ?? activeRange ?? translatedBlock ?? sourceBlock;
      if (!targetEl) return;

      if (!isPaginatedMode) {
        if (!narrationAdvanced) return;
        const viewport = scrollContainerRef.current;
        if (!viewport) return;
        const vpRect = viewport.getBoundingClientRect();
        if (!vpRect.height) return;
        const elRect = targetEl.getBoundingClientRect();
        const nearViewport =
          elRect.bottom >= vpRect.top - vpRect.height * 0.45 &&
          elRect.top <= vpRect.bottom + vpRect.height * 0.65;
        if (!nearViewport && !audioFollowActiveRef.current) return;
        audioFollowActiveRef.current = true;

        const rawScaleY = viewport.offsetHeight > 0 ? vpRect.height / viewport.offsetHeight : 1;
        const scaleY = rawScaleY > 0.01 ? rawScaleY : 1;
        const topSafe = vpRect.top + (showHud ? 68 : 24) * scaleY;
        const bottomClearance = Math.max(scrollBottomPad, hasMiniPlayer ? 152 : 56) * scaleY;
        const bottomSafe = vpRect.bottom - bottomClearance;
        if (elRect.top < topSafe || elRect.bottom > bottomSafe) {
          const usableHeight = Math.max(120 * scaleY, bottomSafe - topSafe);
          const desiredTop = topSafe + usableHeight * 0.28;
          const nextTop = Math.max(0, viewport.scrollTop + (elRect.top - desiredTop) / scaleY);
          if (Math.abs(nextTop - viewport.scrollTop) > 4) {
            lastAutoFollowScrollAtRef.current = performance.now();
            viewport.scrollTo({ top: nextTop, behavior: 'smooth' });
          }
        }
        return;
      }

      const track = pagedTrackRef.current;
      if (!track || !pageStepPx) return;
      const rawRects = (highlights.length > 0
        ? highlights.flatMap((el) => Array.from(el.getClientRects()))
        : Array.from(targetEl.getClientRects())
      ).filter((r) => r.width > 0 || r.height > 0);
      const rects = rawRects.length > 0 ? rawRects : [targetEl.getBoundingClientRect()];
      const trackRect = track.getBoundingClientRect();
      const rawScaleX = track.offsetWidth > 0 ? trackRect.width / track.offsetWidth : 1;
      const scaleX = rawScaleX > 0.01 ? rawScaleX : 1;
      const visualStep = pageStepPx * scaleX;
      const pageOfRect = (r: DOMRect) =>
        Math.max(0, Math.min(totalPages - 1, Math.floor((r.left - trackRect.left + 4 * scaleX) / visualStep)));
      const targetPages = rects.map(pageOfRect);

      // If any visible fragment of the narrated element is already on the current spread,
      // stay put — never flip backward on a multi-column paragraph or subpixel edge.
      if (targetPages.includes(pageIndex)) {
        audioFollowActiveRef.current = true;
        lastFollowedAudioPageRef.current = pageIndex;
        return;
      }

      // If this effect only re-ran because layout reflowed (e.g. streaming translation
      // increased `totalPages`) while narration did NOT move to a new sentence/block,
      // NEVER fire a sudden page-flip animation or yank the user off the page they are reading.
      if (!narrationAdvanced) {
        if (lastFollowedAudioPageRef.current !== null && pageIndex !== lastFollowedAudioPageRef.current) {
          audioFollowActiveRef.current = false;
        }
        return;
      }

      const targetPage = targetPages[0];
      if (
        audioFollowActiveRef.current &&
        (lastFollowedAudioPageRef.current === null || pageIndex === lastFollowedAudioPageRef.current)
      ) {
        lastFollowedAudioPageRef.current = targetPage;
        const dir: 'next' | 'prev' = targetPage > pageIndex ? 'next' : 'prev';
        triggerPageTurn(dir, targetPage, chapterIndex);
        setPageIndex(targetPage);
      } else {
        audioFollowActiveRef.current = false;
      }
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [
    allChapters,
    audioActiveBlockIndex,
    audioChapterIndex,
    audioSentenceStartOffset,
    audioSentenceText,
    audioTranslationLanguage,
    chapterIndex,
    goToChapter,
    hasMiniPlayer,
    isAudioPlayingForThisBook,
    isPaginatedMode,
    pageIndex,
    pageStepPx,
    pagedTrackRef,
    pdfOriginalOpen,
    pdfPageInfo,
    readerContentRef,
    scrollBottomPad,
    scrollContainerRef,
    segmentWindowTick,
    setPageIndex,
    setPdfPageRequest,
    showHud,
    totalPages,
    translationLanguage,
    triggerPageTurn,
  ]);

  const findVisibleNarrationPosition = useCallback(
    (includeAdjacent = false, speechLanguage?: TranslationLanguage | null) => {
      const root = readerContentRef.current;
      const viewport = isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current;
      if (!root || !viewport) return;
      const view = narrationViewport(viewport, showHud ? readerHeaderRef.current : null);
      const surfaces = includeAdjacent && !isPaginatedMode
        ? [prevChapterElRef.current, root, nextChapterElRef.current]
        : [root];
      for (const surface of surfaces) {
        if (!surface) continue;
        const blockIndex = firstVisibleNarrationBlock(surface, view, isPaginatedMode, speechLanguage);
        if (blockIndex !== undefined) {
          const spokenBlock =
            speechLanguage === undefined ? null : getReaderTextBlock(surface, blockIndex, speechLanguage ?? undefined);
          return {
            chapterIndex: Number(surface.dataset.scrollChapter ?? chapterIndex),
            blockIndex,
            textOffset: spokenBlock ? getFirstVisibleReaderTextOffset(spokenBlock, view) : undefined,
          };
        }
      }
    },
    [chapterIndex, isPaginatedMode, nextChapterElRef, pagedViewportRef, prevChapterElRef, readerContentRef, readerHeaderRef, scrollContainerRef, showHud],
  );

  const startAtReadingPosition = useCallback(
    (language?: TranslationLanguage | null) => {
      const visible =
        comicEnabled || pdfOriginalOpen
          ? undefined
          : findVisibleNarrationPosition(true, language === undefined ? audioTranslationLanguage ?? null : language);
      const position = visible ?? (pdfOriginalOpen ? lastOriginalPageRef.current : null);
      const saved = lastSavedProgressRef.current;
      onStartListening(
        position?.chapterIndex ?? chapterIndex,
        position?.blockIndex ?? (saved.chapterIndex === chapterIndex ? saved.blockIndex : 0),
        language,
        visible?.textOffset,
      );
    },
    [
      audioTranslationLanguage,
      chapterIndex,
      comicEnabled,
      findVisibleNarrationPosition,
      lastOriginalPageRef,
      lastSavedProgressRef,
      onStartListening,
      pdfOriginalOpen,
    ],
  );

  const chooseNarrationLanguage = useCallback(
    (language: TranslationLanguage | null) => {
      if (audioChapterIndex !== null && onSwitchListeningLanguage) onSwitchListeningLanguage(language);
      else startAtReadingPosition(language);
      setActivePanel('none');
    },
    [audioChapterIndex, onSwitchListeningLanguage, setActivePanel, startAtReadingPosition],
  );

  const pausedNarrationIsVisible = useCallback(() => {
    if (audioChapterIndex === null || audioActiveBlockIndex === null) return true;
    if (pdfOriginalOpen) {
      return (
        !pdfPageInfo ||
        pdfPageForPosition(allChapters, pdfPageInfo.count, audioChapterIndex, audioActiveBlockIndex) === pdfPageInfo.page
      );
    }
    const viewport = isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current;
    if (!viewport) return true;
    const surface =
      audioChapterIndex === chapterIndex
        ? readerContentRef.current
        : !isPaginatedMode && audioChapterIndex === chapterIndex - 1
          ? prevChapterElRef.current
          : !isPaginatedMode && audioChapterIndex === chapterIndex + 1
            ? nextChapterElRef.current
            : null;
    const language = audioTranslationLanguage ?? undefined;
    const spokenBlock = getReaderTextBlock(surface, audioActiveBlockIndex, language);
    const block = spokenBlock ?? getReaderTextBlock(surface, audioActiveBlockIndex);
    if (!block) return false;
    const text = block.dataset.plainText ?? '';
    const sentence = audioSentenceText ? (language ? audioSentenceText : convertZhText(audioSentenceText, zhConvert)) : '';
    const index = spokenBlock && sentence ? text.indexOf(sentence) : -1;
    const range =
      index >= 0 && text.indexOf(sentence, index + 1) === -1
        ? getReaderTextRange(surface, audioActiveBlockIndex, index, index + sentence.length, language)
        : null;
    const view = narrationViewport(viewport, showHud ? readerHeaderRef.current : null);
    return Array.from((range ?? block).getClientRects()).some(
      (rect) =>
        Math.min(rect.right, view.right) - Math.max(rect.left, view.left) > 2 &&
        Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top) > 6,
    );
  }, [
    allChapters,
    audioActiveBlockIndex,
    audioChapterIndex,
    audioSentenceText,
    audioTranslationLanguage,
    chapterIndex,
    isPaginatedMode,
    nextChapterElRef,
    pagedViewportRef,
    pdfOriginalOpen,
    pdfPageInfo,
    prevChapterElRef,
    readerContentRef,
    readerHeaderRef,
    scrollContainerRef,
    showHud,
    zhConvert,
  ]);

  const handleListenButton = useCallback(() => {
    if (!onToggleAudioPlay || (!isAudioPlayingForThisBook && !isAudioPausedForThisBook)) {
      startAtReadingPosition();
      return;
    }
    if (
      isAudioPausedForThisBook &&
      !pausedNarrationIsVisible() &&
      (pdfOriginalOpen || findVisibleNarrationPosition(true))
    ) {
      startAtReadingPosition();
      return;
    }
    onToggleAudioPlay();
  }, [
    findVisibleNarrationPosition,
    isAudioPausedForThisBook,
    isAudioPlayingForThisBook,
    onToggleAudioPlay,
    pausedNarrationIsVisible,
    pdfOriginalOpen,
    startAtReadingPosition,
  ]);

  return {
    narratedBlock,
    audioFollowActiveRef,
    lastAutoFollowScrollAtRef,
    activeTtsRangeRef,
    findVisibleNarrationPosition,
    startAtReadingPosition,
    chooseNarrationLanguage,
    handleListenButton,
  };
}
