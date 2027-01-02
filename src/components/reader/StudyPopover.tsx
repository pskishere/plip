import React, { useEffect, useMemo, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { readSafeAreaInsets } from '../../lib/foldable';
import { computeStudyFloatingStyle } from './studyFloatingLayout';
import type { ActiveSentencePlayback, SentenceSpeechRate } from '../../lib/audio/sentenceAudioPlayer';
import {
  analyzeEnglishWordPhonics,
  analyzeEnglishWordPhonicsAsync,
  extractSingleEnglishWord,
  isEnglishPhonicsReady,
  subscribeEnglishPhonicsReady,
} from '../../lib/text/englishPhonics';
import type { EnglishWordPhonics } from '../../lib/text/englishPhonicsTypes';
import { PopoverPresence } from '../common/MotionPresence';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
import {
  ChevronDown,
  Loader2,
  Play,
  Sparkles,
  Square,
  Volume2,
  X,
} from '../icons/IconfontIcons';
import { PhonicsBreakdownCard } from './PhonicsBreakdownCard';
import {
  studyCardKey,
  studySentencePlaybackKey,
  studyWordPlaybackKey,
  type StudyPopoverState,
} from './studyTypes';

const NON_ENGLISH_LATIN_LANGS = new Set(['fr', 'de', 'es', 'it', 'pt', 'nl', 'vi']);

interface StudyPopoverProps {
  isPrivate?: boolean;
  popover: StudyPopoverState | null;
  activePlayback: ActiveSentencePlayback | null;
  isCardExpanded: boolean;
  canToggleCard?: boolean;
  onPlayAudio: (params: {
    key: string;
    text: string;
    language?: string;
    rate?: SentenceSpeechRate;
  }) => void;
  onToggleParagraphCard: (cardKey: string, rect?: DOMRect) => void;
  onClose: () => void;
  onToast?: (message: string) => void;
}

function PlayGlyph({ active, status }: { active: boolean; status?: 'loading' | 'playing' }) {
  if (active && status === 'loading') {
    return <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" />;
  }
  if (active && status === 'playing') {
    return <Square className="size-2.5 fill-current" aria-hidden="true" />;
  }
  return <Play className="size-2.5 fill-current" aria-hidden="true" />;
}

export const StudyPopover = React.memo(function StudyPopover({
  isPrivate,
  popover,
  activePlayback,
  isCardExpanded,
  canToggleCard = true,
  onPlayAudio,
  onToggleParagraphCard,
  onClose,
  onToast,
}: StudyPopoverProps) {
  const [viewportTick, setViewportTick] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const term = popover?.word?.term ?? popover?.keyword?.term ?? popover?.term;
  const phonicsWord = useMemo(() => {
    if (!term) return null;
    const baseLang = popover?.language?.toLowerCase().split(/[-_]/)[0];
    if (baseLang && NON_ENGLISH_LATIN_LANGS.has(baseLang)) return null;
    return extractSingleEnglishWord(term);
  }, [popover?.language, term]);

  const [phonicsState, setPhonicsState] = useState<{
    word: string | null;
    data: EnglishWordPhonics | null;
  }>({ word: null, data: null });
  const syncPhonics = useMemo<EnglishWordPhonics | null>(
    () => (phonicsWord && isEnglishPhonicsReady() ? analyzeEnglishWordPhonics(phonicsWord) : null),
    [phonicsWord],
  );
  const offlinePhonics = (phonicsState.word === phonicsWord ? phonicsState.data : null) ?? syncPhonics;

  useEffect(() => {
    if (!phonicsWord) {
      setPhonicsState((prev) => (prev.word === null && prev.data === null ? prev : { word: null, data: null }));
      return;
    }
    if (isEnglishPhonicsReady()) return;
    let alive = true;
    void analyzeEnglishWordPhonicsAsync(phonicsWord)
      .then((res: EnglishWordPhonics | null) => {
        if (alive) setPhonicsState({ word: phonicsWord, data: res });
      })
      .catch(() => {
        if (alive) setPhonicsState({ word: phonicsWord, data: null });
      });
    const unsub = subscribeEnglishPhonicsReady(() => {
      if (!alive) return;
      setPhonicsState({ word: phonicsWord, data: analyzeEnglishWordPhonics(phonicsWord) });
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [phonicsWord]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [popover]);

  useEffect(() => {
    if (!popover) return;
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
  }, [popover]);

  const popoverRef = useRef<HTMLDivElement>(null);

  useOutsideDismiss({
    open: Boolean(popover),
    onDismiss: onClose,
    isInside: (target) =>
      Boolean(
        popoverRef.current?.contains(target) ||
        (target instanceof Element &&
          target.closest('.plip-study-token, .plip-study-grammar-badge, .plip-study-hover-pill')),
      ),
  });

  const anchorTop = popover?.rect?.top;
  const anchorBottom = popover?.rect?.bottom;
  const anchorLeft = popover?.rect?.left;
  const anchorWidth = popover?.rect?.width;
  const floatingStyle = useMemo(() => {
    if (!popover) return undefined;
    void viewportTick;
    return computeStudyFloatingStyle({
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      safe: readSafeAreaInsets(),
      anchorRect:
        anchorTop !== undefined &&
        anchorBottom !== undefined &&
        anchorLeft !== undefined &&
        anchorWidth !== undefined
          ? { top: anchorTop, bottom: anchorBottom, left: anchorLeft, width: anchorWidth }
          : null,
      preferredWidth: 352,
      maxHeightCap: 460,
      preferredMinSpace: 300,
      gap: 8,
    });
  }, [anchorBottom, anchorLeft, anchorTop, anchorWidth, popover, viewportTick]);

  return (
    <PopoverPresence>
      {popover && (() => {
        const wordKey = term ? studyWordPlaybackKey(popover.track, popover.blockIndex, term) : '';
        const wordPlaying = Boolean(wordKey && activePlayback?.key === wordKey && activePlayback.rate === 1);
        const sentKey = studySentencePlaybackKey(popover.track, popover.blockIndex, popover.sentenceIndex);
        const sentNormal = activePlayback?.key === sentKey && activePlayback.rate === 1;
        const sentSlow = activePlayback?.key === sentKey && activePlayback.rate === 0.75;
        const cKey = studyCardKey(popover.track, popover.blockIndex);

        return (
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={translate('精读解析')}
            data-ignore-offset="true"
            onClick={(e) => e.stopPropagation()}
            onPointerMove={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
            style={floatingStyle}
            className="plip-study-interactive plip-study-popover fixed z-[var(--plip-z-popover)] flex flex-col overflow-hidden rounded-2xl bg-[var(--plip-surface)] text-xs shadow-[var(--plip-toolbar-shadow)]"
          >
            {/* Header */}
            <div className="flex shrink-0 items-start justify-between gap-2 px-3.5 pt-3.5 pb-2">
              <div className="min-w-0 flex-1">
                {term ? (
                  <div className="flex flex-wrap items-baseline gap-1.5">
                    <span className="text-[15px] font-semibold text-[var(--plip-ink)] [overflow-wrap:anywhere]">{term}</span>
                    {(popover.word?.translation || popover.keyword?.translation) && (
                      <span className="plip-study-trans-badge">
                        {popover.word?.translation ?? popover.keyword?.translation}
                      </span>
                    )}
                    {(popover.word?.phonetic || offlinePhonics?.ipa) && (
                      <span className="font-mono text-[11px] text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
                        {popover.word?.phonetic || offlinePhonics?.ipa}
                      </span>
                    )}
                    {popover.word?.partOfSpeech && (
                      <span className="plip-study-pos">{popover.word.partOfSpeech}</span>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 font-semibold text-[var(--plip-accent)]">
                    <Sparkles className="size-3.5" aria-hidden="true" />
                    <span>{translate(popover.track === 'source' ? '原文精读' : '译文精读')}</span>
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={translate('关闭')}
                className="plip-close-button grid shrink-0 place-items-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
              >
                <X aria-hidden="true" />
              </button>
            </div>

            {/* Scrollable Body */}
            <div
              ref={bodyRef}
              className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 ${canToggleCard ? 'pb-2.5' : 'pb-3.5'}`}
            >
            {/* Word & Keyword details */}
            {popover.word && ((popover.word.meaning && popover.word.meaning !== popover.word.translation) || popover.word.note) && (
              <div className="mb-2.5 space-y-1">
                {popover.word.meaning && popover.word.meaning !== popover.word.translation && (
                  <p className="text-[13px] leading-relaxed text-[var(--plip-ink)] [overflow-wrap:anywhere]">{popover.word.meaning}</p>
                )}
                {popover.word.note && (
                  <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">{popover.word.note}</p>
                )}
              </div>
            )}

            {popover.keyword && (
              <div className="mb-3 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2">
                <span className="mr-1.5 text-[11px] font-semibold text-[var(--plip-accent)]">
                  {translate('关键词')}
                </span>
                <span className="text-[12px] leading-relaxed text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">
                  {popover.keyword.explanation}
                </span>
              </div>
            )}

            {term && (
              <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onPlayAudio({ key: wordKey, text: term, language: popover.language, rate: 1 })}
                  aria-pressed={wordPlaying}
                  className={`plip-nav-hit relative plip-study-pill-btn ${wordPlaying ? 'is-active' : ''}`}
                >
                  <PlayGlyph active={wordPlaying} status={activePlayback?.status} />
                  <span>{translate('朗读词条')}</span>
                </button>
              </div>
            )}

            {term && offlinePhonics && (
              <div className="mb-3 pt-1 last:mb-0">
                <PhonicsBreakdownCard
                  term={term}
                  phonics={offlinePhonics}
                  variant="compact"
                  isPrivate={isPrivate}
                  onToast={onToast}
                />
              </div>
            )}

            {/* Grammar-first layout when opened directly for a sentence */}
            {!term && popover.grammar && popover.grammar.length > 0 && (
              <div className="mb-2.5 space-y-2">
                <div className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
                  {translate('语法与句式')}
                </div>
                {popover.grammar.map((g, idx) => (
                  <div key={idx} className="space-y-1">
                    <span className="plip-study-tag">{g.pattern}</span>
                    {g.structure && <p className="plip-study-structure">{g.structure}</p>}
                    <p className="text-[12.5px] leading-relaxed text-[var(--plip-ink)] [overflow-wrap:anywhere]">{g.explanation}</p>
                  </div>
                ))}
              </div>
            )}

            {/* Sentence playback */}
            {popover.sentenceText && (
              <div className="mt-3 space-y-1.5 first:mt-0">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--plip-ink-muted)]">
                    <Volume2 className="size-3" aria-hidden="true" />
                    {translate('所在句子')}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        onPlayAudio({ key: sentKey, text: popover.sentenceText, language: popover.language, rate: 1 })
                      }
                      aria-pressed={sentNormal}
                      className={`plip-nav-hit relative plip-study-pill-btn ${sentNormal ? 'is-active' : ''}`}
                    >
                      <PlayGlyph active={sentNormal} status={activePlayback?.status} />
                      <span>{translate('听这一句')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onPlayAudio({
                          key: sentKey,
                          text: popover.sentenceText,
                          language: popover.language,
                          rate: 0.75,
                        })
                      }
                      aria-pressed={sentSlow}
                      className={`plip-nav-hit relative plip-study-pill-btn ${sentSlow ? 'is-active' : ''}`}
                    >
                      <span>0.75×</span>
                    </button>
                  </div>
                </div>
                <p className="rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2 text-[12px] leading-relaxed text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">
                  {popover.sentenceText}
                </p>
              </div>
            )}

            {/* Grammar breakdown below sentence when opened from a word/keyword token */}
            {Boolean(term) && popover.grammar && popover.grammar.length > 0 && (
              <div className="mt-3 space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
                  {translate('语法与句式')}
                </div>
                {popover.grammar.map((g, idx) => (
                  <div key={idx} className="space-y-1">
                    <span className="plip-study-tag">{g.pattern}</span>
                    {g.structure && <p className="plip-study-structure">{g.structure}</p>}
                    <p className="text-[12px] leading-relaxed text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">{g.explanation}</p>
                  </div>
                ))}
              </div>
            )}
            </div>

            {/* Footer toggle for paragraph card */}
            {canToggleCard && (
              <div className="flex shrink-0 justify-end px-3.5 pt-1 pb-2.5">
                <button
                  type="button"
                  aria-expanded={isCardExpanded}
                  onClick={() => {
                    onToggleParagraphCard(cKey, popover.rect);
                    onClose();
                  }}
                  className="plip-nav-hit relative inline-flex cursor-pointer items-center gap-1 rounded-[var(--plip-control-radius-md)] px-2.5 py-1 text-[11px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft)]"
                >
                  <span>{translate(isCardExpanded ? '收起精读卡' : '展开本段精读卡')}</span>
                  <span className="plip-collapse-chev !text-current" aria-hidden="true">
                    <ChevronDown className="size-3" />
                  </span>
                </button>
              </div>
            )}
          </div>
        );
      })()}
    </PopoverPresence>
  );
});
