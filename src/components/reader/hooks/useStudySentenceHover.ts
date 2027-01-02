import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type {
  ParagraphStudyAnnotation,
  StudyTrack,
  StudyTrackConfig,
} from '../../../lib/ai/studyAnnotations';
import {
  matchGrammarToSentences,
  splitStudySentences,
} from '../../../lib/text/studySpans';
import { convertZhText } from '../../../lib/text/zhConvert';
import type { ChapterData, ZhConvertMode } from '../../../types/book';
import type { HoveredStudySentence } from '../studyTypes';

function pickRectNearPointer(el: HTMLElement, clientX: number, clientY: number): DOMRect {
  const rects = el.getClientRects();
  if (!rects.length) return el.getBoundingClientRect();
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (r.width === 0 || r.height === 0) continue;
    if (clientY >= r.top - 6 && clientY <= r.bottom + 6 && clientX >= r.left - 8 && clientX <= r.right + 8) {
      return r;
    }
  }
  return rects[0];
}

export function useStudySentenceHover({
  containerRef,
  scrollContainerRef,
  enabled,
  suspended,
  chapterKey,
  pageIndex,
  readingMode,
  currentChapter,
  inlineParagraphs,
  zhConvert,
  sourceLanguage,
  translationLanguage,
  sourceConfig,
  translationConfig,
  sourceAnnotations,
  translationAnnotations,
}: {
  containerRef: RefObject<HTMLElement | null>;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  enabled: boolean;
  suspended: boolean;
  chapterKey?: string | number;
  pageIndex?: number;
  readingMode?: string;
  currentChapter: ChapterData | undefined;
  inlineParagraphs: Record<number, string> | undefined;
  zhConvert: ZhConvertMode;
  sourceLanguage?: string;
  translationLanguage: string;
  sourceConfig: StudyTrackConfig;
  translationConfig: StudyTrackConfig;
  sourceAnnotations?: Record<number, ParagraphStudyAnnotation>;
  translationAnnotations?: Record<number, ParagraphStudyAnnotation>;
}) {
  const [hoveredSentence, setHoveredSentence] = useState<HoveredStudySentence | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  const activeAnnoRef = useRef<ParagraphStudyAnnotation | undefined>(undefined);
  const activeElementsRef = useRef<HTMLElement[]>([]);
  const hideTimerRef = useRef<number | null>(null);
  const overPillRef = useRef(false);

  const stateRef = useRef({
    currentChapter,
    inlineParagraphs,
    zhConvert,
    sourceLanguage,
    translationLanguage,
    sourceConfig,
    translationConfig,
    sourceAnnotations,
    translationAnnotations,
  });
  stateRef.current = {
    currentChapter,
    inlineParagraphs,
    zhConvert,
    sourceLanguage,
    translationLanguage,
    sourceConfig,
    translationConfig,
    sourceAnnotations,
    translationAnnotations,
  };

  const applyDomHover = useCallback((nextKey: string | null, scopeEl?: HTMLElement | null) => {
    const prevKey = activeKeyRef.current;
    if (prevKey && prevKey !== nextKey) {
      for (const el of activeElementsRef.current) {
        el.removeAttribute('data-study-hover');
      }
      activeElementsRef.current = [];
    }
    if (nextKey && nextKey !== prevKey) {
      const searchRoot = scopeEl ?? containerRef.current;
      const matched = searchRoot
        ? Array.from(searchRoot.querySelectorAll<HTMLElement>(`[data-study-sentence-key="${CSS.escape(nextKey)}"]`))
        : [];
      for (const el of matched) {
        el.setAttribute('data-study-hover', 'true');
      }
      activeElementsRef.current = matched;
    }
    activeKeyRef.current = nextKey;
    if (!nextKey) activeAnnoRef.current = undefined;
  }, [containerRef]);

  const clearHover = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    overPillRef.current = false;
    applyDomHover(null);
    setHoveredSentence(null);
  }, [applyDomHover]);

  // Drop stale hover targets whenever the rendered page, chapter, translation, or script changes.
  useEffect(() => {
    clearHover();
  }, [chapterKey, clearHover, inlineParagraphs, pageIndex, readingMode, zhConvert]);

  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      if (!overPillRef.current) {
        applyDomHover(null);
        setHoveredSentence(null);
      }
    }, 240);
  }, [applyDomHover]);

  const onPillPointerEnter = useCallback(() => {
    overPillRef.current = true;
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const onPillPointerLeave = useCallback(() => {
    overPillRef.current = false;
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    if (!enabled || suspended) {
      clearHover();
      return;
    }
    const root = containerRef.current;
    if (!root) return;

    let moveRaf = 0;
    let pendingMove: { target: Element; clientX: number; clientY: number } | null = null;

    const cancelPendingMove = () => {
      if (moveRaf) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      pendingMove = null;
    };

    const processPointerMove = () => {
      moveRaf = 0;
      const move = pendingMove;
      pendingMove = null;
      if (!move || !move.target.isConnected) return;
      const sentenceEl = move.target.closest<HTMLElement>('[data-study-sentence-key]');
      if (!sentenceEl || !root.contains(sentenceEl)) {
        if (activeKeyRef.current && !overPillRef.current) scheduleHide();
        return;
      }

      const key = sentenceEl.dataset.studySentenceKey;
      const track = sentenceEl.dataset.studyTrack as StudyTrack | undefined;
      const blockIndex = Number(sentenceEl.dataset.studyBlock);
      const sentenceIndex = Number(sentenceEl.dataset.studySentenceIdx);
      if (!key || (track !== 'source' && track !== 'translation') || !Number.isInteger(blockIndex) || !Number.isInteger(sentenceIndex)) {
        return;
      }

      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }

      const s = stateRef.current;
      const config = track === 'source' ? s.sourceConfig : s.translationConfig;
      if (!config.enabled || !config.sentenceAudio) return;

      const anno = track === 'source' ? s.sourceAnnotations?.[blockIndex] : s.translationAnnotations?.[blockIndex];
      // Fast-path: pointer is still over the same sentence and annotation snapshot — skip DOM/regex work.
      if (activeKeyRef.current === key && activeAnnoRef.current === anno) return;

      // Prefer the exact rendered block plain text so sentence indices always match BlockRenderer / TranslatedParagraph.
      const blockEl = sentenceEl.closest<HTMLElement>('[data-plain-text]');
      let paragraphText = blockEl?.dataset.plainText ?? '';
      if (!paragraphText) {
        if (track === 'source') {
          const blk = s.currentChapter?.blocks[blockIndex];
          if (blk && 'text' in blk) {
            paragraphText = convertZhText(blk.text, s.zhConvert);
          }
        } else {
          paragraphText = s.inlineParagraphs?.[blockIndex] ?? '';
        }
      }
      if (!paragraphText) return;

      const sentences = splitStudySentences(paragraphText);
      const sent = sentences[sentenceIndex];
      if (!sent) return;

      const grammarMap = config.grammar ? matchGrammarToSentences(anno?.grammar, sentences) : new Map();
      const hasGrammar = grammarMap.has(sentenceIndex);
      const hasStudyInfo = Boolean(
        hasGrammar ||
          ((config.difficultWords || config.wordTranslations) && anno?.difficultWords?.length) ||
          (config.keywords && anno?.keywords?.length),
      );

      // Read layout geometry before mutating DOM attributes (Read-then-Write, avoiding forced sync layout).
      const rect = pickRectNearPointer(sentenceEl, move.clientX, move.clientY);
      const scopeEl = blockEl ?? sentenceEl.closest<HTMLElement>('[data-block-idx], [data-translation-for]');
      applyDomHover(key, scopeEl);
      activeAnnoRef.current = anno;
      setHoveredSentence({
        key,
        track,
        blockIndex,
        sentenceIndex,
        text: sent.text,
        language: track === 'source' ? s.sourceLanguage : s.translationLanguage,
        hasGrammar,
        hasStudyInfo,
        rect,
      });
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      pendingMove = { target, clientX: event.clientX, clientY: event.clientY };
      if (!moveRaf) {
        moveRaf = window.requestAnimationFrame(processPointerMove);
      }
    };

    const handlePointerLeave = () => {
      cancelPendingMove();
      scheduleHide();
    };

    const handleScrollOrWheel = () => {
      cancelPendingMove();
      if (activeKeyRef.current) clearHover();
    };

    const scrollEl = scrollContainerRef?.current;
    root.addEventListener('pointermove', handlePointerMove, { passive: true });
    root.addEventListener('pointerleave', handlePointerLeave, { passive: true });
    window.addEventListener('wheel', handleScrollOrWheel, { passive: true });
    scrollEl?.addEventListener('scroll', handleScrollOrWheel, { passive: true });
    return () => {
      cancelPendingMove();
      root.removeEventListener('pointermove', handlePointerMove);
      root.removeEventListener('pointerleave', handlePointerLeave);
      window.removeEventListener('wheel', handleScrollOrWheel);
      scrollEl?.removeEventListener('scroll', handleScrollOrWheel);
      clearHover();
    };
  }, [applyDomHover, clearHover, containerRef, enabled, readingMode, scheduleHide, scrollContainerRef, suspended]);

  return {
    hoveredSentence,
    clearHover,
    onPillPointerEnter,
    onPillPointerLeave,
  };
}
