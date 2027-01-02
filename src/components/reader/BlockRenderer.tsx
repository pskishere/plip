import React, { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { resolveBookAssetUrl } from '../../lib/native/bookAssets';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import type { Annotation, BookBlock, InlineFootnote, ReaderSettings } from '../../types/book';
import { readImageDimensions, rememberImageDimensions } from '../../lib/parsers/imageDimensions';
import { buildAnnotatedSegments, type TextSegment } from '../../lib/text/annotatedText';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import type {
  ParagraphStudyAnnotation,
  StudyDisplayMode,
  StudyTrackConfig,
} from '../../lib/ai/studyAnnotations';
import type { ActiveSentencePlayback } from '../../lib/audio/sentenceAudioPlayer';
import { findSearchRanges, foldSearchText, type SearchRange } from '../../lib/text/librarySearch';
import { buildEnglishPhonicsRuns } from '../../lib/text/englishPhonics';
import { buildChinesePinyinRuns, hasChineseChars } from '../../lib/text/studyPinyin';
import {
  matchGrammarToSentences,
  matchStudyTokenSpans,
  splitStudySentences,
} from '../../lib/text/studySpans';
import { findTtsSentenceRange } from '../../lib/text/ttsHighlightRange';
import { convertZhText } from '../../lib/text/zhConvert';
import {
  ParagraphStudyInlineTrigger,
  renderStudyRichSegment,
  type StudyInlineRenderData,
} from './studyRenderHelper';
import type { StudyAudioPlayParams, StudyTokenClickPayload } from './studyTypes';

export type ImageErrorFallbackResolver = (src: string) => Promise<string | null>;

let imageErrorFallbackResolver: ImageErrorFallbackResolver | null = null;

/**
 * Optional host hook invoked once when an http(s) image fails to load inside the
 * reader (e.g. Chrome extension falling back to an authenticated host-page fetch).
 */
export function setReaderImageErrorFallback(resolver: ImageErrorFallbackResolver | null): void {
  imageErrorFallbackResolver = resolver;
}

export type BlockFormatting = Pick<ReaderSettings,
  'zhConvert' | 'showInlineThoughts' | 'lineHeight' | 'paragraphSpacing' | 'letterSpacing' | 'textIndent' | 'justify'>;

export interface ReaderBlockLabels {
  previewImage: string;
  imageLoadFailed?: string;
  openFootnote: string;
  footnote: string;
  viewThoughts: (count: number) => string;
}

interface BlockRendererProps {
  block: Exclude<BookBlock, { type: 'image' | 'video' }>;
  blockIndex: number;
  annotations: Annotation[];
  settings: BlockFormatting;
  labels: ReaderBlockLabels;
  isTtsActive: boolean;
  ttsActiveSentenceText?: string | null;
  ttsActiveSentenceOffset?: number | null;
  isFlashing: boolean;
  hasTranslation?: boolean;
  forceLeftAlign?: boolean;
  searchHighlight?: string;
  /** Every block index this row stands for (a merged video cue covers several). */
  extraBlockIndices?: number[];
  onClickAnnotation: (annotation: Annotation, anchorRect: DOMRect) => void;
  onOpenThought: (annotation: Annotation) => void;
  onClickFootnote: (footnote: InlineFootnote, anchorRect: DOMRect) => void;
  studyConfig?: StudyTrackConfig;
  studyAnnotation?: ParagraphStudyAnnotation;
  studyPinyinReady?: boolean;
  studyPhonicsReady?: boolean;
  studyLanguage?: string;
  studyDisplayMode?: StudyDisplayMode;
  studyCardExpanded?: boolean;
  activeStudyPlayback?: ActiveSentencePlayback | null;
  onClickStudyToken?: (payload: StudyTokenClickPayload) => void;
  onPlayStudyAudio?: (params: StudyAudioPlayParams) => void;
  onToggleStudyCard?: (cardKey: string, rect?: DOMRect) => void;
}

const NO_SEARCH_RANGES: SearchRange[] = [];
let lastRawSearchQuery = '';
let lastFoldedSearchQuery = '';

function isEnglishStudyLanguage(lang: string | undefined): boolean {
  if (!lang) return false;
  const lower = lang.toLowerCase();
  return lower === 'en' || lower.startsWith('en-');
}

function cachedFoldSearchQuery(query: string): string {
  if (query !== lastRawSearchQuery) {
    lastRawSearchQuery = query;
    lastFoldedSearchQuery = foldSearchText(query.trim());
  }
  return lastFoldedSearchQuery;
}

type MarkActions = Pick<BlockRendererProps, 'labels' | 'onClickAnnotation' | 'onOpenThought'>;

function renderAnnotatedText(
  text: string,
  segments: TextSegment[] | null,
  showInlineThoughts: boolean,
  { labels, onClickAnnotation, onOpenThought }: MarkActions,
  renderText: (value: string, start: number) => React.ReactNode,
) {
  if (!segments) return renderText(text, 0);
  return segments.map(({ annotation, text, start, end, endingThoughts }) => {
    const content = renderText(text, start);
    return (
      <React.Fragment key={`${start}-${end}`}>
        {annotation ? (
          <span
            data-annotation-id={annotation.id}
            className={`plip-mark plip-mark-${annotation.style}-${annotation.color}`}
            onClick={event => {
              const selection = window.getSelection();
              if (selection && !selection.isCollapsed) return;
              event.stopPropagation();
              onClickAnnotation(annotation, event.currentTarget.getBoundingClientRect());
            }}
          >
            {content}
          </span>
        ) : content}
        {showInlineThoughts && endingThoughts.map(thought => (
          <button
            key={thought.id}
            type="button"
            data-ignore-offset="true"
            className="plip-thought-badge"
            title={labels.viewThoughts(thought.thoughts.length)}
            onClick={event => {
              event.stopPropagation();
              onOpenThought(thought);
            }}
          >
            {thought.thoughts.length}
          </button>
        ))}
      </React.Fragment>
    );
  });
}

function renderSearchHighlights(text: string, offset: number, ranges: SearchRange[]): React.ReactNode {
  if (!ranges.length) return text;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.end <= offset) continue;
    if (range.start >= offset + text.length) break;
    const start = Math.max(0, range.start - offset);
    const end = Math.min(text.length, range.end - offset);
    parts.push(text.slice(cursor, start), (
      <mark key={range.start} className="rounded-sm bg-[var(--plip-accent-soft)] text-[var(--plip-ink)]">
        {text.slice(start, end)}
      </mark>
    ));
    cursor = end;
  }
  if (!parts.length) return text;
  parts.push(text.slice(cursor));
  return parts;
}

/**
 * Renders text within [segStart, segEnd) applying an inline highlight for the narrated sentence
 * over the intersection with [ttsRange.start, ttsRange.end), preserving intact paragraph layout!
 */
function renderSegmentTextWithTts(
  text: string,
  segStart: number,
  searchRanges: SearchRange[],
  ttsRange?: { start: number; end: number } | null,
): React.ReactNode {
  if (!ttsRange) {
    return renderSearchHighlights(text, segStart, searchRanges);
  }
  const segEnd = segStart + text.length;
  const ovStart = Math.max(segStart, ttsRange.start);
  const ovEnd = Math.min(segEnd, ttsRange.end);
  if (ovStart >= ovEnd) {
    return renderSearchHighlights(text, segStart, searchRanges);
  }

  const relStart = ovStart - segStart;
  const relEnd = ovEnd - segStart;
  const before = text.slice(0, relStart);
  const mid = text.slice(relStart, relEnd);
  const after = text.slice(relEnd);

  return (
    <>
      {before ? renderSearchHighlights(before, segStart, searchRanges) : null}
      <mark data-tts-highlight="true" className="plip-tts-inline-highlight">
        {renderSearchHighlights(mid, ovStart, searchRanges)}
      </mark>
      {after ? renderSearchHighlights(after, ovEnd, searchRanges) : null}
    </>
  );
}

interface ReaderImageProps {
  block: Extract<BookBlock, { type: 'image' }>;
  blockIndex: number;
  isFlashing: boolean;
  previewLabel: string;
  failedLabel?: string;
  onClickImage: (src: string, caption?: string) => void;
}

export const ReaderImage = React.memo(function ReaderImage({ block, blockIndex, isFlashing, previewLabel, failedLabel, onClickImage }: ReaderImageProps) {
  const assetRevision = useContext(BookAssetRevisionContext);
  const [failedSrc, setFailedSrc] = useState<string>();
  const imageRef = useRef<HTMLImageElement>(null);
  const [, setMeasured] = useState(0);
  useLayoutEffect(() => {
    const img = imageRef.current;
    if (!img) return;
    const store = () => {
      const width = img.naturalWidth;
      const height = img.naturalHeight;
      if (!(width > 0 && height > 0)) return;
      const known = readImageDimensions(block.src);
      if (known && known.width === width && known.height === height) return;
      rememberImageDimensions(block.src, width, height);
      setMeasured(count => count + 1);
    };
    store();
    img.addEventListener('load', store);
    return () => img.removeEventListener('load', store);
  }, [block.src]);
  const size = block.width && block.height
    ? { width: block.width, height: block.height }
    : readImageDimensions(block.src);
  // A picture that lives on the device is known by a custom scheme, which
  // the WebView can only load through the asset protocol.
  const src = useMemo(() => resolveBookAssetUrl(block.src, assetRevision), [block.src, assetRevision]);
  const [fallbackState, setFallbackState] = useState<{ base: string; resolved: string } | null>(null);
  const fallbackAttemptedRef = useRef<string | null>(null);
  const effectiveSrc = fallbackState?.base === src ? fallbackState.resolved : src;
  return (
    <figure
      data-block-idx={blockIndex}
      className={`my-6 flex w-full min-w-0 max-w-full flex-col items-center ${isFlashing ? 'plip-flash-block' : ''}`}
    >
      {failedSrc === src ? (
        <span className="rounded-md bg-[var(--plip-surface-muted)] px-3 py-2 text-center text-xs text-[var(--plip-ink-muted)]">
          {failedLabel ?? translate('读取图片失败')}
          {block.alt && block.alt !== block.caption && ` · ${block.alt}`}
        </span>
      ) : (
        <img
          ref={imageRef}
          key={`${assetRevision}:${effectiveSrc}`}
          src={effectiveSrc}
          alt={block.alt || ''}
          width={size?.width}
          height={size?.height}
          data-sized-reader-image={size ? '' : undefined}
          style={size ? {
            '--plip-image-width': `${size.width}px`,
            '--plip-image-ratio': size.width / size.height,
          } as React.CSSProperties : undefined}
          onDoubleClick={(e) => {
            e.stopPropagation();
            onClickImage(effectiveSrc, block.caption || block.alt);
          }}
          title={previewLabel}
          className="block h-auto min-w-0 max-w-full rounded-lg object-contain shadow-xs select-none"
          onError={() => {
            const resolver = imageErrorFallbackResolver;
            if (
              resolver
              && /^https?:\/\//i.test(src)
              && effectiveSrc === src
              && fallbackAttemptedRef.current !== src
            ) {
              fallbackAttemptedRef.current = src;
              void resolver(src)
                .then((resolved) => {
                  if (resolved && resolved !== src) {
                    setFallbackState({ base: src, resolved });
                  } else {
                    setFailedSrc(src);
                  }
                })
                .catch(() => setFailedSrc(src));
              return;
            }
            setFailedSrc(src);
          }}
          loading={blockIndex < 3 ? 'eager' : 'lazy'}
          decoding="async"
          fetchPriority={blockIndex < 2 ? 'high' : undefined}
        />
      )}
      {block.caption && (
        <figcaption className="mt-2 text-center text-xs text-[var(--plip-ink-muted)]">
          {block.caption}
        </figcaption>
      )}
    </figure>
  );
});

interface ReaderVideoProps {
  block: Extract<BookBlock, { type: 'video' }>;
  blockIndex: number;
  isFlashing: boolean;
}

export const ReaderVideo = React.memo(function ReaderVideo({ block, blockIndex, isFlashing }: ReaderVideoProps) {
  const assetRevision = useContext(BookAssetRevisionContext);
  const src = useMemo(() => resolveBookAssetUrl(block.src, assetRevision), [block.src, assetRevision]);
  const poster = useMemo(
    () => (block.poster ? resolveBookAssetUrl(block.poster, assetRevision) : undefined),
    [block.poster, assetRevision],
  );
  return (
    <figure
      data-block-idx={blockIndex}
      className={`my-6 flex flex-col items-center ${isFlashing ? 'plip-flash-block' : ''}`}
    >
      <video
        src={src}
        poster={poster}
        controls
        playsInline
        preload="metadata"
        className="h-auto max-w-full rounded-lg bg-black"
      />
      {block.caption && (
        <figcaption className="mt-2 text-center text-xs text-[var(--plip-ink-muted)]">
          {block.caption}
        </figcaption>
      )}
    </figure>
  );
});

interface TranslatedParagraphProps extends MarkActions {
  text: string;
  blockIndex: number;
  language: TranslationLanguage;
  annotations: Annotation[];
  lineHeight?: number;
  paragraphSpacing: number;
  letterSpacing?: number;
  justify?: boolean;
  pairedWithRuby?: boolean;
  showInlineThoughts: boolean;
  isNarrated: boolean;
  collapseNewlines?: boolean;
  ttsActiveSentenceText?: string | null;
  ttsActiveSentenceOffset?: number | null;
  studyConfig?: StudyTrackConfig;
  studyAnnotation?: ParagraphStudyAnnotation;
  studyPinyinReady?: boolean;
  studyPhonicsReady?: boolean;
  studyDisplayMode?: StudyDisplayMode;
  studyCardExpanded?: boolean;
  activeStudyPlayback?: ActiveSentencePlayback | null;
  onClickStudyToken?: (payload: StudyTokenClickPayload) => void;
  onPlayStudyAudio?: (params: StudyAudioPlayParams) => void;
  onToggleStudyCard?: (cardKey: string, rect?: DOMRect) => void;
}

export const TranslatedParagraph = React.memo(function TranslatedParagraph({
  text, blockIndex, language, annotations, lineHeight, paragraphSpacing, letterSpacing, justify = false, pairedWithRuby = false, showInlineThoughts, isNarrated, collapseNewlines,
  ttsActiveSentenceText, ttsActiveSentenceOffset,
  studyConfig, studyAnnotation, studyPinyinReady = false, studyPhonicsReady = false, studyDisplayMode = 'inline', studyCardExpanded = false,
  activeStudyPlayback = null, onClickStudyToken, onPlayStudyAudio, onToggleStudyCard,
  labels, onClickAnnotation, onOpenThought,
}: TranslatedParagraphProps) {
  const displayText = useMemo(
    () => (collapseNewlines ? text.replace(/\s*[\r\n]+\s*/g, ' ').trim() : text),
    [text, collapseNewlines],
  );
  const segments = useMemo(() => {
    if (!annotations.length) return null;
    // A different engine or a fresh translation can change the saved offsets.
    const matching = annotations.filter(annotation =>
      annotation.quote === displayText.slice(annotation.startOffset, annotation.endOffset));
    return matching.length ? buildAnnotatedSegments(displayText, matching) : null;
  }, [displayText, annotations]);
  const ttsRange = useMemo(
    () => (isNarrated ? findTtsSentenceRange(displayText, ttsActiveSentenceText, ttsActiveSentenceOffset) : null),
    [isNarrated, displayText, ttsActiveSentenceText, ttsActiveSentenceOffset],
  );
  const studyEnabled = Boolean(studyConfig?.enabled);
  const studySentences = useMemo(
    () => (studyEnabled ? splitStudySentences(displayText) : []),
    [displayText, studyEnabled],
  );
  const studyTokenSpans = useMemo(
    () =>
      studyEnabled && studyConfig
        ? matchStudyTokenSpans(displayText, studyAnnotation, {
            showDifficultWords: studyConfig.difficultWords,
            showKeywords: studyConfig.keywords,
            showWordTranslations: studyConfig.wordTranslations,
          })
        : [],
    [displayText, studyAnnotation, studyConfig, studyEnabled],
  );
  const grammarBySentence = useMemo(
    () =>
      studyEnabled && studyConfig?.grammar
        ? matchGrammarToSentences(studyAnnotation?.grammar, studySentences)
        : new Map(),
    [studyAnnotation?.grammar, studyConfig?.grammar, studyEnabled, studySentences],
  );
  const pinyinRuns = useMemo(
    () =>
      studyEnabled && studyConfig?.pinyin && studyPinyinReady
        ? buildChinesePinyinRuns(displayText, studyConfig.pinyinDensity)
        : null,
    [displayText, studyConfig?.pinyin, studyConfig?.pinyinDensity, studyEnabled, studyPinyinReady],
  );
  const englishPhonicsRuns = useMemo(
    () =>
      studyEnabled &&
      studyConfig?.pinyin &&
      studyPhonicsReady &&
      !pinyinRuns &&
      (language ? isEnglishStudyLanguage(language) : !hasChineseChars(displayText))
        ? buildEnglishPhonicsRuns(displayText, studyConfig.pinyinDensity)
        : null,
    [
      displayText,
      language,
      pinyinRuns,
      studyConfig?.pinyin,
      studyConfig?.pinyinDensity,
      studyEnabled,
      studyPhonicsReady,
    ],
  );
  const playingSentenceIndex = useMemo(() => {
    if (!activeStudyPlayback?.key.startsWith(`sent:translation:${blockIndex}:`)) return null;
    const idx = Number(activeStudyPlayback.key.split(':')[3]);
    return Number.isInteger(idx) ? idx : null;
  }, [activeStudyPlayback?.key, blockIndex]);

  const studyRenderData: StudyInlineRenderData | null =
    studyEnabled && studyConfig
      ? {
          track: 'translation',
          blockIndex,
          language,
          config: studyConfig,
          pinyinRuns,
          englishPhonicsRuns,
          tokenSpans: studyTokenSpans,
          sentences: studySentences,
          grammarBySentence,
          playingSentenceIndex,
          onClickToken: onClickStudyToken,
        }
      : null;

  const hasRuby = Boolean(
    studyEnabled &&
      studyConfig?.pinyin &&
      (pinyinRuns?.some((r) => Boolean(r.pinyin)) ||
        englishPhonicsRuns?.some((r) => Boolean(r.ruby)) ||
        studyTokenSpans.some((t) => Boolean(t.word?.phonetic))),
  );

  const hasInlineStudyWidgets = Boolean(
    hasRuby ||
      (studyEnabled &&
        studyConfig &&
        ((studyConfig.wordTranslations && studyTokenSpans.some((t) => Boolean(t.word?.translation))) ||
          (studyConfig.grammar && grammarBySentence.size > 0))),
  );

  const isCjkTranslation = language.startsWith('zh') || language.startsWith('ja') || language.startsWith('ko');
  const resolvedLineHeight = Math.max(
    lineHeight ?? 1.8,
    hasRuby ? 2.15 : pairedWithRuby ? 2.1 : 1.95,
  );
  const resolvedLetterSpacing = isCjkTranslation
    ? Math.max(letterSpacing ?? 0.02, 0.06)
    : (letterSpacing ?? 0.02);

  const content = renderAnnotatedText(
    displayText,
    segments,
    showInlineThoughts,
    { labels, onClickAnnotation, onOpenThought },
    (segmentText, start) =>
      studyRenderData
        ? renderStudyRichSegment(segmentText, start, NO_SEARCH_RANGES, ttsRange, studyRenderData)
        : renderSegmentTextWithTts(segmentText, start, NO_SEARCH_RANGES, ttsRange),
  );
  return (
    <p
      lang={language}
      dir="auto"
      data-translation-for={blockIndex}
      data-plain-text={displayText}
      className={`plip-paragraph-translation ${studyEnabled ? 'plip-study-paragraph' : ''} ${hasRuby ? 'plip-has-ruby' : ''}`}
      style={{
        marginBottom: `${paragraphSpacing}em`,
        lineHeight: resolvedLineHeight,
        letterSpacing: `${resolvedLetterSpacing}em`,
        textAlign: justify && !hasInlineStudyWidgets ? 'justify' : 'start',
      }}
    >
      {content}
      {studyEnabled && studyConfig && (
        <ParagraphStudyInlineTrigger
          track="translation"
          blockIndex={blockIndex}
          language={language}
          config={studyConfig}
          annotation={studyAnnotation}
          sentences={studySentences}
          cardExpanded={studyCardExpanded}
          displayMode={studyDisplayMode}
          activePlayback={activeStudyPlayback}
          onPlayAudio={onPlayStudyAudio}
          onToggleCard={onToggleStudyCard}
        />
      )}
    </p>
  );
});

export const BlockRenderer = React.memo(function BlockRenderer({
  block,
  blockIndex,
  annotations,
  settings,
  labels,
  isTtsActive,
  ttsActiveSentenceText,
  ttsActiveSentenceOffset,
  isFlashing,
  hasTranslation = false,
  forceLeftAlign = false,
  searchHighlight,
  extraBlockIndices,
  onClickAnnotation,
  onOpenThought,
  onClickFootnote,
  studyConfig,
  studyAnnotation,
  studyPinyinReady = false,
  studyPhonicsReady = false,
  studyLanguage,
  studyDisplayMode = 'inline',
  studyCardExpanded = false,
  activeStudyPlayback = null,
  onClickStudyToken,
  onPlayStudyAudio,
  onToggleStudyCard,
}: BlockRendererProps) {
  const rawBlockText = 'text' in block ? block.text : '';
  const displayBlockText = useMemo(
    () => convertZhText(rawBlockText, settings.zhConvert),
    [rawBlockText, settings.zhConvert]
  );
  const searchRanges = useMemo(() => {
    if (!searchHighlight) return NO_SEARCH_RANGES;
    const folded = cachedFoldSearchQuery(searchHighlight);
    if (!folded) return NO_SEARCH_RANGES;
    const ranges = Array.from(findSearchRanges(rawBlockText, folded));
    return ranges.length ? ranges : NO_SEARCH_RANGES;
  }, [rawBlockText, searchHighlight]);

  // Locate the exact currently spoken sentence range inside the intact displayed paragraph
  const ttsRange = useMemo<{ start: number; end: number } | null>(() => {
    if (!isTtsActive || !displayBlockText) return null;
    const convertedSentence = ttsActiveSentenceText
      ? convertZhText(ttsActiveSentenceText, settings.zhConvert)
      : null;
    return findTtsSentenceRange(displayBlockText, convertedSentence, ttsActiveSentenceOffset);
  }, [displayBlockText, isTtsActive, settings.zhConvert, ttsActiveSentenceOffset, ttsActiveSentenceText]);

  const segments = useMemo(
    () => annotations.length ? buildAnnotatedSegments(displayBlockText, annotations) : null,
    [displayBlockText, annotations]
  );

  const studyEnabled = Boolean(studyConfig?.enabled && block.type !== 'code' && block.type !== 'table' && block.type !== 'divider');
  const studySentences = useMemo(
    () => (studyEnabled ? splitStudySentences(displayBlockText) : []),
    [displayBlockText, studyEnabled],
  );
  const studyTokenSpans = useMemo(
    () =>
      studyEnabled && studyConfig
        ? matchStudyTokenSpans(displayBlockText, studyAnnotation, {
            showDifficultWords: studyConfig.difficultWords,
            showKeywords: studyConfig.keywords,
            showWordTranslations: studyConfig.wordTranslations,
          })
        : [],
    [displayBlockText, studyAnnotation, studyConfig, studyEnabled],
  );
  const grammarBySentence = useMemo(
    () =>
      studyEnabled && studyConfig?.grammar
        ? matchGrammarToSentences(studyAnnotation?.grammar, studySentences)
        : new Map(),
    [studyAnnotation?.grammar, studyConfig?.grammar, studyEnabled, studySentences],
  );
  const pinyinRuns = useMemo(
    () =>
      studyEnabled && studyConfig?.pinyin && studyPinyinReady
        ? buildChinesePinyinRuns(displayBlockText, studyConfig.pinyinDensity)
        : null,
    [displayBlockText, studyConfig?.pinyin, studyConfig?.pinyinDensity, studyEnabled, studyPinyinReady],
  );
  const englishPhonicsRuns = useMemo(
    () =>
      studyEnabled &&
      studyConfig?.pinyin &&
      studyPhonicsReady &&
      !pinyinRuns &&
      (studyLanguage ? isEnglishStudyLanguage(studyLanguage) : !hasChineseChars(displayBlockText))
        ? buildEnglishPhonicsRuns(displayBlockText, studyConfig.pinyinDensity)
        : null,
    [
      displayBlockText,
      pinyinRuns,
      studyConfig?.pinyin,
      studyConfig?.pinyinDensity,
      studyEnabled,
      studyLanguage,
      studyPhonicsReady,
    ],
  );
  const playingSentenceIndex = useMemo(() => {
    if (!activeStudyPlayback?.key.startsWith(`sent:source:${blockIndex}:`)) return null;
    const idx = Number(activeStudyPlayback.key.split(':')[3]);
    return Number.isInteger(idx) ? idx : null;
  }, [activeStudyPlayback?.key, blockIndex]);

  const studyRenderData: StudyInlineRenderData | null =
    studyEnabled && studyConfig
      ? {
          track: 'source',
          blockIndex,
          language: studyLanguage,
          config: studyConfig,
          pinyinRuns,
          englishPhonicsRuns,
          tokenSpans: studyTokenSpans,
          sentences: studySentences,
          grammarBySentence,
          playingSentenceIndex,
          onClickToken: onClickStudyToken,
        }
      : null;

  const hasRuby = Boolean(
    studyEnabled &&
      studyConfig?.pinyin &&
      (pinyinRuns?.some((r) => Boolean(r.pinyin)) ||
        englishPhonicsRuns?.some((r) => Boolean(r.ruby)) ||
        studyTokenSpans.some((t) => Boolean(t.word?.phonetic))),
  );

  const hasInlineStudyWidgets = Boolean(
    hasRuby ||
      (studyEnabled &&
        studyConfig &&
        ((studyConfig.wordTranslations && studyTokenSpans.some((t) => Boolean(t.word?.translation))) ||
          (studyConfig.grammar && grammarBySentence.size > 0))),
  );

  const footnotes = 'footnotes' in block ? block.footnotes : undefined;

  const renderSegments = () => (
    <>
      {renderAnnotatedText(displayBlockText, segments, settings.showInlineThoughts,
        { labels, onClickAnnotation, onOpenThought },
        (text, start) =>
          studyRenderData
            ? renderStudyRichSegment(text, start, searchRanges, ttsRange, studyRenderData)
            : renderSegmentTextWithTts(text, start, searchRanges, ttsRange))}

      {footnotes &&
        footnotes.map((fn, i) => (
          <button
            key={`fn-${i}`}
            type="button"
            data-ignore-offset="true"
            className="plip-footnote-btn"
            title={labels.openFootnote}
            onClick={(e) => {
              e.stopPropagation();
              onClickFootnote(fn, e.currentTarget.getBoundingClientRect());
            }}
          >
            {labels.footnote}{i + 1}
          </button>
        ))}

      {studyEnabled && studyConfig && (
        <ParagraphStudyInlineTrigger
          track="source"
          blockIndex={blockIndex}
          language={studyLanguage}
          config={studyConfig}
          annotation={studyAnnotation}
          sentences={studySentences}
          cardExpanded={studyCardExpanded}
          displayMode={studyDisplayMode}
          activePlayback={activeStudyPlayback}
          onPlayAudio={onPlayStudyAudio}
          onToggleCard={onToggleStudyCard}
        />
      )}
    </>
  );

  const extraStateClasses = [
    isFlashing ? 'plip-flash-block' : '',
    studyEnabled ? 'plip-study-paragraph' : '',
    hasRuby ? 'plip-has-ruby' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const spacingStyle = useMemo(() => ({
    marginBottom: `${hasTranslation ? (hasRuby ? 0.7 : 0.6) : settings.paragraphSpacing}em`,
    letterSpacing: `${settings.letterSpacing ?? 0.02}em`,
    ...(hasRuby ? { lineHeight: Math.max(settings.lineHeight, 2.15) } : undefined),
  }), [hasRuby, hasTranslation, settings.letterSpacing, settings.lineHeight, settings.paragraphSpacing]);

  const tableData = useMemo(() => {
    if (block.type !== 'table') return null;
    const headers = block.headers.map((h) => convertZhText(h, settings.zhConvert));
    const rows = block.rows.map((r) => r.map((cell) => convertZhText(cell, settings.zhConvert)));
    const caption = block.caption ? convertZhText(block.caption, settings.zhConvert) : undefined;
    const plainSummary = [
      ...headers,
      ...rows.flatMap((row) => row),
    ].join(' ');
    return { headers, rows, caption, plainSummary };
  }, [block, settings.zhConvert]);

  if (block.type === 'divider') {
    return (
      <hr
        data-block-idx={blockIndex}
        className="my-7 h-px border-0 bg-[var(--plip-ctrl-fill)]"
      />
    );
  }

  if (block.type === 'table') {
    const { headers, rows, caption, plainSummary } = tableData!;
    return (
      <figure
        data-block-idx={blockIndex}
        data-plain-text={plainSummary}
        style={spacingStyle}
        className={`my-5 w-full min-w-0 max-w-full ${extraStateClasses}`}
      >
        <div className="w-full overflow-x-auto rounded-xl bg-[var(--plip-surface)] shadow-[var(--plip-elev-card)]">
          <table className="w-full border-collapse text-left text-[0.88em] leading-relaxed">
            {headers.length > 0 && (
              <thead>
                <tr className="bg-[var(--plip-ctrl-fill)]">
                  {headers.map((cell, cIdx) => (
                    <th
                      key={`h-${cIdx}`}
                      className="px-3 py-2 font-semibold text-[var(--plip-ink)] align-top"
                    >
                      {renderSearchHighlights(cell, 0, searchHighlight ? Array.from(findSearchRanges(cell, cachedFoldSearchQuery(searchHighlight))) : NO_SEARCH_RANGES)}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {rows.map((row, rIdx) => (
                <tr
                  key={`r-${rIdx}`}
                  className="odd:bg-transparent even:bg-[var(--plip-surface-muted)]"
                >
                  {row.map((cell, cIdx) => (
                    <td
                      key={`c-${rIdx}-${cIdx}`}
                      className="px-3 py-2 text-[var(--plip-ink-soft)] align-top break-words"
                    >
                      {renderSearchHighlights(cell, 0, searchHighlight ? Array.from(findSearchRanges(cell, cachedFoldSearchQuery(searchHighlight))) : NO_SEARCH_RANGES)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {caption && (
          <figcaption className="mt-2 text-center text-xs text-[var(--plip-ink-muted)]">
            {caption}
          </figcaption>
        )}
      </figure>
    );
  }

  if (block.type === 'heading') {
    const isLongHeading = block.level >= 3 && displayBlockText.length > 60;
    const headingClass =
      block.level === 1
        ? 'text-[1.45em] font-bold leading-[1.45] mt-2 mb-6'
        : block.level === 2
        ? 'text-[1.22em] font-bold leading-[1.5] mt-7 mb-4'
        : isLongHeading
        ? 'text-[1.04em] font-semibold mt-5 mb-3'
        : 'text-[1.08em] font-semibold leading-[1.55] mt-5 mb-3';
    const headingLineHeight = hasRuby
      ? Math.max(settings.lineHeight, 2.15)
      : isLongHeading
      ? Math.max(Number((settings.lineHeight * 0.88).toFixed(2)), 1.78)
      : undefined;
    const headingStyle = (hasTranslation || headingLineHeight !== undefined)
      ? {
          ...(hasTranslation ? { marginBottom: '0.6em' } : undefined),
          ...(headingLineHeight !== undefined ? { lineHeight: headingLineHeight } : undefined),
        }
      : undefined;
    return (
      <h2
        data-block-idx={blockIndex}
        data-plain-text={displayBlockText}
        style={headingStyle}
        className={`min-w-0 break-words ${headingClass} ${extraStateClasses}`}
      >
        {renderSegments()}
      </h2>
    );
  }

  if (block.type === 'quote') {
    return (
      <blockquote
        data-block-idx={blockIndex}
        data-plain-text={displayBlockText}
        style={spacingStyle}
        className={`min-w-0 break-words rounded-lg bg-[var(--plip-quote-bg)] px-4 py-3 text-[0.94em] text-[var(--plip-ink-soft)] ${extraStateClasses}`}
      >
        {renderSegments()}
      </blockquote>
    );
  }

  if (block.type === 'code') {
    return (
      <pre
        data-block-idx={blockIndex}
        data-plain-text={rawBlockText}
        style={spacingStyle}
        className={`plip-font-mono max-w-full overflow-x-auto rounded-xl bg-[var(--plip-code-bg)] p-4 text-[0.82em] leading-relaxed ${extraStateClasses}`}
      >
        <code>{renderSearchHighlights(block.text, 0, searchRanges)}</code>
      </pre>
    );
  }

  if (block.type === 'list-item') {
    return (
      <div
        data-block-idx={blockIndex}
        data-plain-text={displayBlockText}
        style={spacingStyle}
        className={`flex min-w-0 gap-2.5 pl-2 ${extraStateClasses}`}
      >
        <span
          data-ignore-offset="true"
          className="shrink-0 select-none font-medium text-[var(--plip-ink-muted)]"
        >
          {block.ordered ? block.marker || '•' : '•'}
        </span>
        <span className="min-w-0 flex-1 break-words">{renderSegments()}</span>
      </div>
    );
  }

  const shouldIndent = settings.textIndent && !hasTranslation && !block.align && !block.isPoetry;

  return (
    <p
      data-block-idx={blockIndex}
      data-block-idx-list={extraBlockIndices?.length ? extraBlockIndices.join(',') : undefined}
      data-plain-text={displayBlockText}
      style={{
        ...spacingStyle,
        textIndent: shouldIndent ? '2em' : undefined,
        textAlign: (forceLeftAlign || hasInlineStudyWidgets)
          ? 'left'
          : (block.align ?? (settings.justify ? 'justify' : 'left')),
      }}
      className={`break-words ${extraStateClasses}`}
    >
      {renderSegments()}
    </p>
  );
});
