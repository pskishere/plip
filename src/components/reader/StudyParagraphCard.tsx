import React, { useEffect, useMemo, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
import { readSafeAreaInsets } from '../../lib/foldable';
import { computeStudyFloatingStyle } from './studyFloatingLayout';
import type {
  ParagraphStudyAnnotation,
  StudyGrammarItem,
  StudyTrack,
  StudyTrackConfig,
} from '../../lib/ai/studyAnnotations';
import type { ActiveSentencePlayback } from '../../lib/audio/sentenceAudioPlayer';
import {
  matchGrammarToSentences,
  type StudySentenceSpan,
} from '../../lib/text/studySpans';
import { PopoverPresence } from '../common/MotionPresence';
import {
  Loader2,
  Play,
  Sparkles,
  Square,
  Volume2,
  X,
} from '../icons/IconfontIcons';
import {
  studySentencePlaybackKey,
  studyWordPlaybackKey,
  type StudyAudioPlayParams,
} from './studyTypes';

interface StudyParagraphCardProps {
  open: boolean;
  anchorRect?: DOMRect | null;
  blockIndex: number;
  track: StudyTrack;
  language?: string;
  config: StudyTrackConfig | null;
  annotation?: ParagraphStudyAnnotation;
  sentences: readonly StudySentenceSpan[];
  analyzing: boolean;
  activePlayback: ActiveSentencePlayback | null;
  onPlayAudio: (params: StudyAudioPlayParams) => void;
  onClose: () => void;
}

function PlayIcon({
  playing,
  loading,
  sizeClass = 'size-3',
}: {
  playing: boolean;
  loading: boolean;
  sizeClass?: string;
}) {
  if (loading) return <Loader2 className={`${sizeClass} motion-safe:animate-spin`} aria-hidden="true" />;
  if (playing) return <Square className={`${sizeClass} fill-current`} aria-hidden="true" />;
  return <Play className={`${sizeClass} fill-current`} aria-hidden="true" />;
}

export const StudyParagraphCard = React.memo(function StudyParagraphCard({
  open,
  anchorRect,
  blockIndex,
  track,
  language,
  config,
  annotation,
  sentences,
  analyzing,
  activePlayback,
  onPlayAudio,
  onClose,
}: StudyParagraphCardProps) {
  const [viewportTick, setViewportTick] = useState(0);

  useEffect(() => {
    if (!open) return;
    let rafId = 0;
    const onResize = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        setViewportTick((tick) => tick + 1);
      });
    };
    window.addEventListener('resize', onResize, { passive: true });
    window.visualViewport?.addEventListener('resize', onResize, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
    };
  }, [open]);

  const difficultWords = config && (config.difficultWords || config.wordTranslations)
    ? (annotation?.difficultWords ?? [])
    : [];
  const keywords = config?.keywords ? (annotation?.keywords ?? []) : [];
  const grammar = config?.grammar ? (annotation?.grammar ?? []) : [];

  const grammarSentenceByItem = useMemo(() => {
    const map = new Map<StudyGrammarItem, StudySentenceSpan>();
    if (!grammar.length || !sentences.length) return map;
    const bySentenceIndex = matchGrammarToSentences(grammar, sentences);
    for (const [sentIdx, items] of bySentenceIndex.entries()) {
      const span = sentences[sentIdx];
      if (!span) continue;
      for (const item of items) {
        if (!map.has(item)) map.set(item, span);
      }
    }
    return map;
  }, [grammar, sentences]);

  const cardRef = useRef<HTMLElement>(null);

  const hasAiItems = difficultWords.length > 0 || keywords.length > 0 || grammar.length > 0;
  const showSentenceList = Boolean(config?.sentenceAudio && sentences.length > 0);
  const waitingForAi = Boolean(
    config &&
      !hasAiItems &&
      analyzing &&
      (config.wordTranslations || config.difficultWords || config.keywords || config.grammar),
  );
  const visible = Boolean(open && config && (hasAiItems || showSentenceList || waitingForAi));

  useOutsideDismiss({
    open: visible,
    onDismiss: onClose,
    isInside: (target) =>
      Boolean(
        cardRef.current?.contains(target) ||
        (target instanceof Element &&
          target.closest('.plip-study-inline-toggle, .plip-study-hover-pill')),
      ),
  });

  const anchorTop = anchorRect?.top;
  const anchorBottom = anchorRect?.bottom;
  const anchorLeft = anchorRect?.left;
  const anchorWidth = anchorRect?.width;
  const floatingStyle = useMemo(() => {
    if (!visible || !config) return undefined;
    void viewportTick;
    const vh = window.innerHeight;
    return computeStudyFloatingStyle({
      viewportWidth: window.innerWidth,
      viewportHeight: vh,
      safe: readSafeAreaInsets(),
      anchorRect:
        anchorTop !== undefined &&
        anchorBottom !== undefined &&
        anchorLeft !== undefined &&
        anchorWidth !== undefined
          ? { top: anchorTop, bottom: anchorBottom, left: anchorLeft, width: anchorWidth }
          : null,
      preferredWidth: 440,
      maxHeightCap: Math.min(Math.round(vh * 0.72), 540),
      preferredMinSpace: 320,
      gap: 10,
      compactBottomSheet: true,
    });
  }, [anchorBottom, anchorLeft, anchorTop, anchorWidth, config, viewportTick, visible]);

  return (
    <PopoverPresence>
      {visible && config && (() => {
        return (
          <aside
            ref={cardRef}
            role="dialog"
            data-ignore-offset="true"
            aria-label={translate(track === 'source' ? '原文精读' : '译文精读')}
            style={floatingStyle}
            className="plip-study-interactive plip-study-card fixed z-[var(--plip-z-popover)]"
            onClick={(e) => e.stopPropagation()}
            onPointerMove={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
          >
            <div className="plip-study-card-header">
              <span className="plip-study-card-badge">
                <Sparkles className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate(track === 'source' ? '原文精读' : '译文精读')}</span>
              </span>
              <button
                type="button"
                onClick={onClose}
                className="plip-close-button grid shrink-0 place-items-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                aria-label={translate('关闭')}
              >
                <X aria-hidden="true" />
              </button>
            </div>

            <div className="plip-study-card-body">
              {waitingForAi && (
                <p className="flex items-center gap-1.5 text-[11.5px] text-[var(--plip-ink-muted)]">
                  <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                  <span>{translate('正在生成精读解析…')}</span>
                </p>
              )}

              {/* Sentence-by-sentence playback section */}
              {showSentenceList && (
                <div className="plip-study-section">
                  <div className="plip-study-section-title">
                    <Volume2 className="size-3 shrink-0" aria-hidden="true" />
                    <span>{translate('逐句朗读')}</span>
                  </div>
                  <div className="space-y-1">
                    {sentences.map((sent) => {
                      const pKey = studySentencePlaybackKey(track, blockIndex, sent.index);
                      const isNormal = activePlayback?.key === pKey && activePlayback.rate === 1;
                      const isSlow = activePlayback?.key === pKey && activePlayback.rate === 0.75;
                      return (
                        <div key={sent.index} className="plip-study-sentence-row">
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => onPlayAudio({ key: pKey, text: sent.text, language, rate: 1 })}
                              aria-label={translate('朗读这一句')}
                              aria-pressed={isNormal}
                              className={`plip-nav-hit relative plip-study-mini-play ${isNormal ? 'is-active' : ''}`}
                            >
                              <PlayIcon
                                playing={isNormal && activePlayback?.status === 'playing'}
                                loading={isNormal && activePlayback?.status === 'loading'}
                                sizeClass="size-2.5"
                              />
                            </button>
                            <button
                              type="button"
                              onClick={() => onPlayAudio({ key: pKey, text: sent.text, language, rate: 0.75 })}
                              aria-label={translate('慢速朗读这一句')}
                              aria-pressed={isSlow}
                              className={`plip-nav-hit relative plip-study-rate-btn ${isSlow ? 'is-active' : ''}`}
                            >
                              0.75×
                            </button>
                          </div>
                          <span className="min-w-0 flex-1 text-[12px] leading-snug text-[var(--plip-ink-soft)]">
                            {sent.text}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Grammar breakdown section */}
              {grammar.length > 0 && (
                <div className="plip-study-section">
                  <div className="plip-study-section-title">{translate('语法与句式')}</div>
                  <div className="space-y-2">
                    {grammar.map((item, idx) => {
                      const matchedSentence = grammarSentenceByItem.get(item);
                      const gKey = matchedSentence
                        ? studySentencePlaybackKey(track, blockIndex, matchedSentence.index)
                        : `grammar:${track}:${blockIndex}:${idx}`;
                      const playText = matchedSentence?.text ?? item.sentence;
                      const isNormal = activePlayback?.key === gKey && activePlayback.rate === 1;
                      const isSlow = activePlayback?.key === gKey && activePlayback.rate === 0.75;
                      return (
                        <div key={idx} className="plip-study-grammar-item">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="plip-study-tag">{item.pattern}</span>
                            {config.sentenceAudio && (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => onPlayAudio({ key: gKey, text: playText, language, rate: 1 })}
                                  aria-label={translate('朗读这一句')}
                                  aria-pressed={isNormal}
                                  className={`plip-nav-hit relative plip-study-mini-play ${isNormal ? 'is-active' : ''}`}
                                >
                                  <PlayIcon
                                    playing={isNormal && activePlayback?.status === 'playing'}
                                    loading={isNormal && activePlayback?.status === 'loading'}
                                    sizeClass="size-2.5"
                                  />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onPlayAudio({ key: gKey, text: playText, language, rate: 0.75 })}
                                  aria-label={translate('慢速朗读这一句')}
                                  aria-pressed={isSlow}
                                  className={`plip-nav-hit relative plip-study-rate-btn ${isSlow ? 'is-active' : ''}`}
                                >
                                  0.75×
                                </button>
                              </div>
                            )}
                          </div>
                          {item.structure && (
                            <p className="plip-study-structure">{item.structure}</p>
                          )}
                          <p className="text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
                            {item.explanation}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Difficult words & word translations section */}
              {difficultWords.length > 0 && (
                <div className="plip-study-section">
                  <div className="plip-study-section-title">
                    {translate(config.wordTranslations ? '词语翻译与难词' : '难词释义')}
                  </div>
                  <div className="space-y-1.5">
                    {difficultWords.map((word) => {
                      const wKey = studyWordPlaybackKey(track, blockIndex, word.term);
                      const isPlaying = activePlayback?.key === wKey;
                      return (
                        <div key={word.term} className="plip-study-word-row">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-baseline gap-1.5">
                              <span className="font-semibold text-[var(--plip-ink)]">{word.term}</span>
                              {word.translation && (
                                <span className="plip-study-trans-badge">{word.translation}</span>
                              )}
                              {word.phonetic && (
                                <span className="font-mono text-[11px] text-[var(--plip-ink-muted)]">
                                  {word.phonetic}
                                </span>
                              )}
                              {word.partOfSpeech && (
                                <span className="plip-study-pos">{word.partOfSpeech}</span>
                              )}
                            </div>
                            {((word.meaning && word.meaning !== word.translation) || word.note) && (
                              <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
                                {word.meaning && word.meaning !== word.translation ? word.meaning : ''}
                                {word.note
                                  ? `${word.meaning && word.meaning !== word.translation ? ' · ' : ''}${word.note}`
                                  : ''}
                              </p>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1 pt-0.5">
                            <button
                              type="button"
                              onClick={() => onPlayAudio({ key: wKey, text: word.term, language, rate: 1 })}
                              aria-label={translate('朗读词条')}
                              aria-pressed={isPlaying}
                              className={`plip-nav-hit relative plip-study-mini-play ${isPlaying ? 'is-active' : ''}`}
                            >
                              <PlayIcon
                                playing={isPlaying && activePlayback?.status === 'playing'}
                                loading={isPlaying && activePlayback?.status === 'loading'}
                                sizeClass="size-2.5"
                              />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Keywords section */}
              {keywords.length > 0 && (
                <div className="plip-study-section">
                  <div className="plip-study-section-title">{translate('关键词')}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {keywords.map((kw) => (
                      <div key={kw.term} className="plip-study-keyword-chip">
                        <span className="font-semibold text-[var(--plip-ink)]">{kw.term}</span>
                        {kw.translation && (
                          <span className="plip-study-trans-badge">{kw.translation}</span>
                        )}
                        <span className="text-[var(--plip-ink-muted)]">·</span>
                        <span className="text-[var(--plip-ink-soft)]">{kw.explanation}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </aside>
        );
      })()}
    </PopoverPresence>
  );
});
