import React from 'react';
import { translate } from '../../lib/i18n';
import type {
  ParagraphStudyAnnotation,
  StudyGrammarItem,
  StudyTrack,
  StudyTrackConfig,
} from '../../lib/ai/studyAnnotations';
import type { ActiveSentencePlayback } from '../../lib/audio/sentenceAudioPlayer';
import type { SearchRange } from '../../lib/text/librarySearch';
import {
  sliceEnglishPhonicsRuns,
  type EnglishPhonicsRun,
} from '../../lib/text/englishPhonics';
import {
  slicePinyinRuns,
  type PinyinCharRun,
} from '../../lib/text/studyPinyin';
import {
  buildStudyInlineSlices,
  type StudySentenceSpan,
  type StudyTokenSpan,
} from '../../lib/text/studySpans';
import {
  studyCardKey,
  studyParagraphPlaybackKey,
  studySentencePlaybackKey,
  type StudyAudioPlayParams,
  type StudyTokenClickPayload,
} from './studyTypes';

export interface StudyInlineRenderData {
  track: StudyTrack;
  blockIndex: number;
  language?: string;
  config: StudyTrackConfig;
  pinyinRuns: readonly PinyinCharRun[] | null;
  englishPhonicsRuns?: readonly EnglishPhonicsRun[] | null;
  tokenSpans: readonly StudyTokenSpan[];
  sentences: readonly StudySentenceSpan[];
  grammarBySentence: ReadonlyMap<number, StudyGrammarItem[]>;
  playingSentenceIndex: number | null;
  onClickToken?: (payload: StudyTokenClickPayload) => void;
}

function renderPlainOrPhoneticText(
  text: string,
  start: number,
  study: StudyInlineRenderData,
  context: {
    hasToken: boolean;
    sentenceIndex: number;
    sentenceText: string;
    grammar?: StudyGrammarItem[];
  },
): { node: React.ReactNode; hasRuby: boolean } {
  if (study.pinyinRuns) {
    const sliced = slicePinyinRuns(study.pinyinRuns, start, start + text.length);
    if (!sliced.length) return { node: text, hasRuby: false };
    let hasRuby = false;
    const node = sliced.map((run) => {
      if (run.pinyin) {
        hasRuby = true;
        return (
          <ruby key={run.start} className="plip-study-ruby">
            {run.text}
            <rt data-ignore-offset="true" className="plip-study-rt">
              {run.pinyin}
            </rt>
          </ruby>
        );
      }
      return <React.Fragment key={run.start}>{run.text}</React.Fragment>;
    });
    return { node, hasRuby };
  }

  if (study.englishPhonicsRuns) {
    const sliced = sliceEnglishPhonicsRuns(study.englishPhonicsRuns, start, start + text.length);
    if (!sliced.length) return { node: text, hasRuby: false };
    const canClickPhonics = !context.hasToken && Boolean(study.onClickToken);
    let hasRuby = false;
    const node = sliced.map((run) => {
      if (run.ruby) {
        hasRuby = true;
        const clickTerm =
          run.word && run.text.toLowerCase() !== run.word.toLowerCase() ? run.word : run.text;
        return (
          <ruby
            key={run.start}
            className={`plip-study-ruby plip-study-phonics-ruby${canClickPhonics ? ' cursor-pointer' : ''}`}
            onClick={
              canClickPhonics
                ? (event) => {
                    const selection = window.getSelection();
                    if (selection && !selection.isCollapsed) return;
                    event.stopPropagation();
                    study.onClickToken?.({
                      track: study.track,
                      blockIndex: study.blockIndex,
                      language: study.language || 'en',
                      term: clickTerm,
                      sentenceText: context.sentenceText,
                      sentenceIndex: context.sentenceIndex,
                      grammar: context.grammar,
                      rect: event.currentTarget.getBoundingClientRect(),
                    });
                  }
                : undefined
            }
          >
            {run.text}
            <rt data-ignore-offset="true" className="plip-study-rt plip-study-rt-phonetic">
              {run.ruby}
            </rt>
          </ruby>
        );
      }
      return <React.Fragment key={run.start}>{run.text}</React.Fragment>;
    });
    return { node, hasRuby };
  }

  return { node: text, hasRuby: false };
}

export function renderStudyRichSegment(
  segmentText: string,
  segStart: number,
  searchRanges: readonly SearchRange[],
  ttsRange: { start: number; end: number } | null | undefined,
  study: StudyInlineRenderData,
): React.ReactNode {
  const slices = buildStudyInlineSlices(segmentText, segStart, {
    searchRanges,
    ttsRange,
    tokenSpans: study.tokenSpans,
    sentences: study.sentences,
  });

  if (slices.length === 0) return segmentText;

  return slices.map((slice) => {
    const resolvedSentence =
      slice.sentenceIndex !== undefined
        ? study.sentences[slice.sentenceIndex]
        : study.sentences.find((s) => slice.start < s.end && slice.end > s.start);
    const sentIdx = resolvedSentence?.index ?? 0;
    const sentenceText = resolvedSentence?.text ?? '';
    const grammar = study.grammarBySentence.get(sentIdx);

    const rendered = renderPlainOrPhoneticText(slice.text, slice.start, study, {
      hasToken: Boolean(slice.token),
      sentenceIndex: sentIdx,
      sentenceText,
      grammar,
    });
    let node: React.ReactNode = rendered.node;

    // Non-Chinese phonetic/IPA/furigana ruby above difficult word when `pinyin` toggle is enabled
    // and offline phonics did not already render ruby on this slice.
    const foreignPhonetic =
      study.config.pinyin &&
      !study.pinyinRuns &&
      !rendered.hasRuby &&
      slice.isTokenStart &&
      slice.isTokenEnd &&
      slice.token?.word?.phonetic
        ? slice.token.word.phonetic
        : undefined;

    if (foreignPhonetic) {
      node = (
        <ruby className="plip-study-ruby">
          {node}
          <rt data-ignore-offset="true" className="plip-study-rt plip-study-rt-phonetic">
            {foreignPhonetic}
          </rt>
        </ruby>
      );
    }

    if (slice.inSearch) {
      node = (
        <mark className="rounded-sm bg-[var(--plip-accent-soft)] text-[var(--plip-ink)]">
          {node}
        </mark>
      );
    }

    if (slice.inTts) {
      node = (
        <mark data-tts-highlight="true" className="plip-tts-inline-highlight">
          {node}
        </mark>
      );
    }

    if (slice.token) {
      const token = slice.token;
      const inlineGloss =
        study.config.wordTranslations && slice.isTokenEnd
          ? (token.word?.translation ||
              token.keyword?.translation ||
              (token.word?.meaning && token.word.meaning.length <= 16 ? token.word.meaning : undefined))
          : undefined;
      const highlightClasses = [
        token.word && study.config.difficultWords ? 'plip-study-word' : '',
        token.keyword && study.config.keywords ? 'plip-study-keyword' : '',
      ]
        .filter(Boolean)
        .join(' ');
      node = (
        <span
          className="plip-study-token"
          onClick={(event) => {
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed) return;
            event.stopPropagation();
            study.onClickToken?.({
              track: study.track,
              blockIndex: study.blockIndex,
              language: study.language,
              term: token.term,
              word: token.word,
              keyword: token.keyword,
              sentenceText,
              sentenceIndex: sentIdx,
              grammar,
              rect: event.currentTarget.getBoundingClientRect(),
            });
          }}
        >
          {highlightClasses ? <span className={highlightClasses}>{node}</span> : node}
          {inlineGloss && (
            <span data-ignore-offset="true" className="plip-study-gloss">
              {inlineGloss}
            </span>
          )}
        </span>
      );
    }

    const sentenceIdx = slice.sentenceIndex;
    const grammarItems =
      sentenceIdx !== undefined && study.config.grammar
        ? study.grammarBySentence.get(sentenceIdx)
        : undefined;
    const hasGrammar = Boolean(grammarItems && grammarItems.length > 0);
    const attachSentenceData =
      sentenceIdx !== undefined && (study.config.sentenceAudio || hasGrammar);

    if (attachSentenceData && sentenceIdx !== undefined) {
      const isPlaying = study.playingSentenceIndex === sentenceIdx;
      const sentKey = `${study.track}:${study.blockIndex}:${sentenceIdx}`;
      const sentenceText = study.sentences[sentenceIdx]?.text ?? '';
      return (
        <span
          key={`${slice.start}-${slice.end}`}
          data-study-sentence-key={sentKey}
          data-study-track={study.track}
          data-study-block={study.blockIndex}
          data-study-sentence-idx={sentenceIdx}
          className={`plip-study-sentence ${isPlaying ? 'plip-study-sentence-playing' : ''} ${
            hasGrammar ? 'plip-study-sentence-grammar' : ''
          }`}
        >
          {node}
          {slice.isSentenceEnd && hasGrammar && grammarItems && (
            <button
              type="button"
              data-ignore-offset="true"
              title={grammarItems.map((g) => g.pattern).join(' · ')}
              aria-label={translate('查看句式与语法解析')}
              onClick={(event) => {
                const selection = window.getSelection();
                if (selection && !selection.isCollapsed) return;
                event.stopPropagation();
                study.onClickToken?.({
                  track: study.track,
                  blockIndex: study.blockIndex,
                  language: study.language,
                  term: '',
                  sentenceText,
                  sentenceIndex: sentenceIdx,
                  grammar: grammarItems,
                  rect: event.currentTarget.getBoundingClientRect(),
                });
              }}
              className="plip-study-grammar-badge"
            >
              {translate('语法')}
            </button>
          )}
        </span>
      );
    }

    return <React.Fragment key={`${slice.start}-${slice.end}`}>{node}</React.Fragment>;
  });
}

export function ParagraphStudyInlineTrigger({
  track,
  blockIndex,
  language,
  config,
  annotation,
  sentences,
  cardExpanded,
  activePlayback,
  onPlayAudio,
  onToggleCard,
}: {
  track: StudyTrack;
  blockIndex: number;
  language?: string;
  config: StudyTrackConfig;
  annotation?: ParagraphStudyAnnotation;
  sentences: readonly StudySentenceSpan[];
  cardExpanded: boolean;
  displayMode?: 'inline' | 'cards';
  activePlayback: ActiveSentencePlayback | null;
  onPlayAudio?: (params: StudyAudioPlayParams) => void;
  onToggleCard?: (cardKey: string, rect?: DOMRect) => void;
}) {
  if (!config.enabled) return null;
  const hasSentences = sentences.length > 0;
  const aiCount =
    (config.difficultWords || config.wordTranslations ? (annotation?.difficultWords?.length ?? 0) : 0) +
    (config.keywords ? (annotation?.keywords?.length ?? 0) : 0) +
    (config.grammar ? (annotation?.grammar?.length ?? 0) : 0);

  const showQuickPlay = config.sentenceAudio && hasSentences && Boolean(onPlayAudio);
  const showCardToggle =
    Boolean(onToggleCard) &&
    (aiCount > 0 || (config.sentenceAudio && hasSentences));

  if (!showQuickPlay && !showCardToggle) return null;

  const paraKey = studyParagraphPlaybackKey(track, blockIndex);
  const isPlayingPara = Boolean(
    activePlayback && (activePlayback.groupKey === paraKey || activePlayback.key === paraKey),
  );
  const playIcon = isPlayingPara && activePlayback?.status === 'loading'
    ? 'loading'
    : isPlayingPara && activePlayback?.status === 'playing'
      ? 'stop'
      : 'play';
  const cKey = studyCardKey(track, blockIndex);

  return (
    <span
      data-ignore-offset="true"
      data-active={isPlayingPara || cardExpanded ? 'true' : undefined}
      className="plip-study-inline-actions"
    >
      {showQuickPlay && (
        <button
          type="button"
          data-ignore-offset="true"
          data-study-icon={playIcon}
          title={translate(isPlayingPara ? '停止朗读' : '朗读本段')}
          aria-label={translate(isPlayingPara ? '停止朗读' : '朗读本段')}
          aria-pressed={isPlayingPara}
          onClick={(e) => {
            e.stopPropagation();
            onPlayAudio?.({
              key: paraKey,
              text: sentences[0].text,
              language,
              rate: 1,
              queue: sentences.map((sent) => ({
                key: studySentencePlaybackKey(track, blockIndex, sent.index),
                text: sent.text,
              })),
            });
          }}
          className={`plip-study-inline-btn ${isPlayingPara ? 'is-active' : ''}`}
        />
      )}
      {showCardToggle && (
        <button
          type="button"
          data-ignore-offset="true"
          data-study-icon="sparkle"
          title={translate(cardExpanded ? '收起精读卡' : '展开本段精读卡')}
          aria-label={translate(cardExpanded ? '收起精读卡' : '展开本段精读卡')}
          aria-expanded={cardExpanded}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCard?.(cKey, e.currentTarget.getBoundingClientRect());
          }}
          className={`plip-study-inline-btn plip-study-inline-toggle ${cardExpanded ? 'is-active' : ''}`}
        >
          {translate(cardExpanded ? '收起' : '精读')}
          {!cardExpanded && aiCount > 0 && <span className="plip-study-inline-count">{aiCount}</span>}
        </button>
      )}
    </span>
  );
}
