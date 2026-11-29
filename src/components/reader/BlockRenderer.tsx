import { useLocale, translate } from '../../lib/i18n';
import React, { useMemo } from 'react';
import type { Annotation, BookBlock, InlineFootnote, ReaderSettings } from '../../types/book';
import { readImageDimensions } from '../../lib/parsers/imageDimensions';
import { buildAnnotatedSegments } from '../../lib/text/annotatedText';
import { findSearchRanges, foldSearchText, type SearchRange } from '../../lib/text/librarySearch';
import { convertZhText } from '../../lib/text/zhConvert';

interface BlockRendererProps {
  block: Exclude<BookBlock, { type: 'image' }>;
  blockIndex: number;
  annotations: Annotation[];
  settings: ReaderSettings;
  isTtsActive: boolean;
  ttsActiveSentenceText?: string | null;
  isFlashing: boolean;
  searchHighlight?: string;
  onClickAnnotation: (annotation: Annotation, anchorRect: DOMRect) => void;
  onOpenThought: (annotation: Annotation) => void;
  onClickFootnote: (footnote: InlineFootnote, anchorRect: DOMRect) => void;
  onClickTtsHighlight?: () => void;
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
      <mark key={range.start} className="rounded-sm bg-amber-400/45 text-[var(--plip-ink)]">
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
  onClickTtsHighlight?: () => void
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
      <mark
        data-tts-highlight="true"
        title={translate("点击高亮文字暂停或继续朗读")}
        onClick={(e) => {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) return;
          if (onClickTtsHighlight) {
            e.stopPropagation();
            onClickTtsHighlight();
          }
        }}
        className="plip-tts-inline-highlight"
      >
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
  onClickImage: (src: string, caption?: string) => void;
}

export const ReaderImage = React.memo(function ReaderImage({ block, blockIndex, isFlashing, onClickImage }: ReaderImageProps) {
  useLocale();
  const size = useMemo(() => {
    if (block.width && block.height) return { width: block.width, height: block.height };
    return readImageDimensions(block.src);
  }, [block]);
  return (
    <figure
      data-block-idx={blockIndex}
      className={`my-6 flex flex-col items-center ${isFlashing ? 'plip-flash-block' : ''}`}
    >
      <img
        src={block.src}
        alt={block.alt || ''}
        width={size?.width}
        height={size?.height}
        data-sized-reader-image={size ? '' : undefined}
        style={size ? {
          '--plip-image-width': `${size.width}px`,
          '--plip-image-ratio': size.width / size.height,
        } as React.CSSProperties : undefined}
        onClick={(e) => {
          e.stopPropagation();
          onClickImage(block.src, block.caption || block.alt);
        }}
        title={translate("打开插图预览")}
        className="max-h-[82dvh] max-w-full rounded-lg object-contain shadow-xs cursor-zoom-in"
        loading={size && blockIndex < 3 ? 'eager' : 'lazy'}
        decoding={size ? 'async' : undefined}
      />
      {block.caption && (
        <figcaption className="mt-2 text-center text-xs text-[var(--plip-ink-muted)]">
          {block.caption}
        </figcaption>
      )}
    </figure>
  );
});

export const BlockRenderer = React.memo(function BlockRenderer({
  block,
  blockIndex,
  annotations,
  settings,
  isTtsActive,
  ttsActiveSentenceText,
  isFlashing,
  searchHighlight,
  onClickAnnotation,
  onOpenThought,
  onClickFootnote,
  onClickTtsHighlight,
}: BlockRendererProps) {
  useLocale();
  const rawBlockText = 'text' in block ? block.text : '';
  const displayBlockText = useMemo(
    () => convertZhText(rawBlockText, settings.zhConvert),
    [rawBlockText, settings.zhConvert]
  );
  const searchRanges = useMemo(
    () => Array.from(findSearchRanges(rawBlockText, foldSearchText(searchHighlight?.trim() ?? ''))),
    [rawBlockText, searchHighlight],
  );

  // Locate the exact currently spoken sentence range inside the intact displayed paragraph
  const ttsRange = useMemo<{ start: number; end: number } | null>(() => {
    if (!isTtsActive || !displayBlockText) return null;
    if (!ttsActiveSentenceText) {
      return { start: 0, end: displayBlockText.length };
    }
    const convertedSentence = convertZhText(ttsActiveSentenceText, settings.zhConvert).trim();
    if (!convertedSentence) return { start: 0, end: displayBlockText.length };
    const idx = displayBlockText.indexOf(convertedSentence);
    if (idx !== -1) {
      return { start: idx, end: idx + convertedSentence.length };
    }
    // Fuzzy fallback if whitespace differs slightly
    const compactTarget = convertedSentence.slice(0, Math.min(14, convertedSentence.length));
    const idx2 = displayBlockText.indexOf(compactTarget);
    if (idx2 !== -1) {
      return {
        start: idx2,
        end: Math.min(displayBlockText.length, idx2 + convertedSentence.length),
      };
    }
    return { start: 0, end: displayBlockText.length };
  }, [displayBlockText, isTtsActive, settings.zhConvert, ttsActiveSentenceText]);

  const segments = useMemo(
    () => buildAnnotatedSegments(displayBlockText, annotations),
    [displayBlockText, annotations]
  );

  const footnotes = 'footnotes' in block ? block.footnotes : undefined;

  const renderSegments = () => (
    <>
      {segments.map((seg, idx) => {
        const content = renderSegmentTextWithTts(
          seg.text,
          seg.start,
          searchRanges,
          ttsRange,
          onClickTtsHighlight
        );
        return (
          <React.Fragment key={`${seg.start}-${seg.end}-${idx}`}>
            {seg.annotation ? (
              <span
                data-annotation-id={seg.annotation.id}
                className={`plip-mark plip-mark-${seg.annotation.style}-${seg.annotation.color}`}
                onClick={(e) => {
                  const sel = window.getSelection();
                  if (sel && !sel.isCollapsed) return;
                  e.stopPropagation();
                  onClickAnnotation(seg.annotation!, e.currentTarget.getBoundingClientRect());
                }}
              >
                {content}
              </span>
            ) : (
              content
            )}

            {settings.showInlineThoughts &&
              seg.endingThoughts.map((thoughtAnno) => (
                <button
                  key={`thought-${thoughtAnno.id}`}
                  type="button"
                  data-ignore-offset="true"
                  className="plip-thought-badge"
                  title={translate("查看 {length} 条想法", { length: thoughtAnno.thoughts.length })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenThought(thoughtAnno);
                  }}
                >
                  {thoughtAnno.thoughts.length}
                </button>
              ))}
          </React.Fragment>
        );
      })}

      {footnotes &&
        footnotes.map((fn, i) => (
          <button
            key={`fn-${i}`}
            type="button"
            data-ignore-offset="true"
            className="plip-footnote-btn"
            title={translate("点击查看注释浮窗")}
            onClick={(e) => {
              e.stopPropagation();
              onClickFootnote(fn, e.currentTarget.getBoundingClientRect());
            }}
          >
            {translate("注")}{i + 1}
          </button>
        ))}
    </>
  );

  const extraStateClasses = isFlashing ? 'plip-flash-block' : '';
  const spacingStyle = {
    marginBottom: `${settings.paragraphSpacing}em`,
    letterSpacing: `${settings.letterSpacing ?? 0.02}em`,
  };

  if (block.type === 'divider') {
    return (
      <hr
        data-block-idx={blockIndex}
        className="my-7 border-0 border-t border-[var(--plip-border-strong)] opacity-60"
      />
    );
  }

  if (block.type === 'heading') {
    const headingClass =
      block.level === 1
        ? 'text-[1.45em] font-bold leading-snug mt-2 mb-6 pb-3 border-b border-[var(--plip-border)]'
        : block.level === 2
        ? 'text-[1.22em] font-bold leading-snug mt-7 mb-4'
        : 'text-[1.08em] font-semibold leading-snug mt-5 mb-3';
    return (
      <h2
        data-block-idx={blockIndex}
        data-plain-text={displayBlockText}
        className={`${headingClass} ${extraStateClasses}`}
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
        className={`rounded-lg bg-[var(--plip-quote-bg)] px-4 py-3 text-[0.94em] text-[var(--plip-ink-soft)] ${extraStateClasses}`}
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
        className={`plip-font-mono overflow-x-auto rounded-xl bg-[var(--plip-code-bg)] p-4 text-[0.82em] leading-relaxed ${extraStateClasses}`}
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
        className={`flex gap-2.5 pl-2 ${extraStateClasses}`}
      >
        <span
          data-ignore-offset="true"
          className="shrink-0 select-none font-medium text-[var(--plip-ink-muted)]"
        >
          {block.ordered ? block.marker || '•' : '•'}
        </span>
        <span className="flex-1">{renderSegments()}</span>
      </div>
    );
  }

  const shouldIndent = settings.textIndent && !block.align && !block.isPoetry;

  return (
    <p
      data-block-idx={blockIndex}
      data-plain-text={displayBlockText}
      style={{
        ...spacingStyle,
        textIndent: shouldIndent ? '2em' : undefined,
        textAlign: block.align ?? (settings.justify ? 'justify' : 'left'),
      }}
      className={`break-words ${extraStateClasses}`}
    >
      {renderSegments()}
    </p>
  );
});
