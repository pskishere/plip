import React, { useCallback, type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { readSafeAreaInsets } from '../../lib/foldable';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import type {
  ParagraphStudyAnnotation,
  StudyTrackConfig,
} from '../../lib/ai/studyAnnotations';
import type { ActiveSentencePlayback, SentenceSpeechRate } from '../../lib/audio/sentenceAudioPlayer';
import { getReaderTextBlock } from '../../lib/text/annotatedText';
import { matchGrammarToSentences, splitStudySentences } from '../../lib/text/studySpans';
import { convertZhText } from '../../lib/text/zhConvert';
import type { ChapterData, ZhConvertMode } from '../../types/book';
import { Loader2, Play, Sparkles, Square } from '../icons/IconfontIcons';
import { useStudySentenceHover } from './hooks/useStudySentenceHover';
import {
  studySentencePlaybackKey,
  type HoveredStudySentence,
  type StudyPopoverState,
} from './studyTypes';

interface StudySentencePillProps {
  sentence: HoveredStudySentence | null;
  activePlayback: ActiveSentencePlayback | null;
  onPlayAudio: (params: {
    key: string;
    text: string;
    language?: string;
    rate?: SentenceSpeechRate;
  }) => void;
  onInspectSentence: (sentence: HoveredStudySentence) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

export function StudySentencePill({
  sentence,
  activePlayback,
  onPlayAudio,
  onInspectSentence,
  onPointerEnter,
  onPointerLeave,
}: StudySentencePillProps) {
  if (!sentence) return null;

  const safe = readSafeAreaInsets();
  const pKey = studySentencePlaybackKey(sentence.track, sentence.blockIndex, sentence.sentenceIndex);
  const isNormal = activePlayback?.key === pKey && activePlayback.rate === 1;
  const isSlow = activePlayback?.key === pKey && activePlayback.rate === 0.75;

  const pillWidth = sentence.hasStudyInfo ? 176 : 124;
  const minLeft = safe.left + 10;
  const maxLeft = Math.max(minLeft, window.innerWidth - safe.right - pillWidth - 10);
  const left = Math.max(minLeft, Math.min(maxLeft, sentence.rect.left + sentence.rect.width / 2 - pillWidth / 2));
  const placeAbove = sentence.rect.top - 40 > safe.top + 8;
  const top = placeAbove
    ? sentence.rect.top - 36
    : Math.min(window.innerHeight - safe.bottom - 42, sentence.rect.bottom + 6);

  return (
    <div
      data-ignore-offset="true"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={(e) => e.stopPropagation()}
      style={{ left: `${left}px`, top: `${top}px` }}
      className="plip-study-interactive plip-study-hover-pill fixed z-[var(--plip-z-popover)] flex items-center gap-0.5 rounded-full bg-[var(--plip-surface)] px-1.5 py-1 text-[11px] shadow-[var(--plip-toolbar-shadow)]"
    >
      <button
        type="button"
        onClick={() => onPlayAudio({ key: pKey, text: sentence.text, language: sentence.language, rate: 1 })}
        aria-pressed={isNormal}
        className={`plip-nav-hit relative inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2 font-medium transition ${
          isNormal
            ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
            : 'text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
        }`}
      >
        {isNormal && activePlayback?.status === 'loading' ? (
          <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
        ) : isNormal && activePlayback?.status === 'playing' ? (
          <Square className="size-3 fill-current" aria-hidden="true" />
        ) : (
          <Play className="size-3 fill-current" aria-hidden="true" />
        )}
        <span>{translate(isNormal ? '停止' : '朗读')}</span>
      </button>

      <button
        type="button"
        onClick={() => onPlayAudio({ key: pKey, text: sentence.text, language: sentence.language, rate: 0.75 })}
        aria-pressed={isSlow}
        title={translate('慢速朗读这一句')}
        className={`plip-nav-hit relative inline-flex h-6 cursor-pointer items-center rounded-full px-1.5 font-medium tabular-nums transition ${
          isSlow
            ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
            : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
        }`}
      >
        0.75×
      </button>

      {sentence.hasStudyInfo && (
        <button
          type="button"
          onClick={() => onInspectSentence(sentence)}
          className="plip-nav-hit relative inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-full px-2 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft)]"
        >
          <Sparkles className="size-3" aria-hidden="true" />
          <span>{translate(sentence.hasGrammar ? '语法' : '解析')}</span>
        </button>
      )}
    </div>
  );
}

export interface StudySentenceHoverOverlayProps {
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
  translationLanguage: TranslationLanguage;
  sourceConfig: StudyTrackConfig;
  translationConfig: StudyTrackConfig;
  sourceAnnotations?: Record<number, ParagraphStudyAnnotation>;
  translationAnnotations?: Record<number, ParagraphStudyAnnotation>;
  activePlayback: ActiveSentencePlayback | null;
  onPlayAudio: (params: {
    key: string;
    text: string;
    language?: string;
    rate?: SentenceSpeechRate;
  }) => void;
  onInspectPopover: (popover: StudyPopoverState) => void;
}

/**
 * Isolates pointer-hover sentence state behind React.memo so gliding the mouse
 * across sentences only updates this floating pill instead of re-rendering ReaderView.
 */
export const StudySentenceHoverOverlay = React.memo(function StudySentenceHoverOverlay({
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
  activePlayback,
  onPlayAudio,
  onInspectPopover,
}: StudySentenceHoverOverlayProps) {
  const {
    hoveredSentence,
    clearHover,
    onPillPointerEnter,
    onPillPointerLeave,
  } = useStudySentenceHover({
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
  });

  const handleInspect = useCallback(
    (sentence: HoveredStudySentence) => {
      const isSource = sentence.track === 'source';
      const domPlainText = getReaderTextBlock(
        containerRef.current,
        sentence.blockIndex,
        isSource ? undefined : translationLanguage,
      )?.dataset.plainText;
      let paragraphText = domPlainText ?? '';
      if (!paragraphText) {
        if (isSource) {
          const blk = currentChapter?.blocks[sentence.blockIndex];
          if (blk && 'text' in blk) paragraphText = convertZhText(blk.text, zhConvert);
        } else {
          paragraphText = inlineParagraphs?.[sentence.blockIndex] ?? '';
        }
      }
      const sentences = splitStudySentences(paragraphText);
      const anno = isSource
        ? sourceAnnotations?.[sentence.blockIndex]
        : translationAnnotations?.[sentence.blockIndex];
      const grammarMap = matchGrammarToSentences(anno?.grammar, sentences);
      clearHover();
      onInspectPopover({
        track: sentence.track,
        blockIndex: sentence.blockIndex,
        language: sentence.language,
        sentenceText: sentences[sentence.sentenceIndex]?.text ?? sentence.text,
        sentenceIndex: sentence.sentenceIndex,
        grammar: grammarMap.get(sentence.sentenceIndex),
        rect: sentence.rect,
      });
    },
    [
      clearHover,
      containerRef,
      currentChapter?.blocks,
      inlineParagraphs,
      onInspectPopover,
      sourceAnnotations,
      translationAnnotations,
      translationLanguage,
      zhConvert,
    ],
  );

  return (
    <StudySentencePill
      sentence={hoveredSentence}
      activePlayback={activePlayback}
      onPlayAudio={onPlayAudio}
      onInspectSentence={handleInspect}
      onPointerEnter={onPillPointerEnter}
      onPointerLeave={onPillPointerLeave}
    />
  );
});
