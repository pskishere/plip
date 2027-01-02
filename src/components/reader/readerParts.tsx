import React, { memo, useEffect, useState } from 'react';
import type { Annotation, ChapterData, InlineFootnote, ReaderSettings } from '../../types/book';
import { BlockRenderer, ReaderImage, ReaderVideo, TranslatedParagraph, type BlockFormatting, type ReaderBlockLabels } from './BlockRenderer';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { TocTab } from './ReaderDrawers';
import { formatDate, translate, useLocale } from '../../lib/i18n';
import { useLiveProgress } from '../../lib/reader/liveProgress';
import { annotationBlockKey, type ChapterAnnotationMap } from '../../lib/reader/annotationIndex';
import { Award } from '../icons/IconfontIcons';

export function getScrollRatio(element: HTMLElement, article?: HTMLElement | null) {
  if (article) {
    const scrollRange = Math.max(1, article.offsetHeight - element.clientHeight);
    return Math.min(1, Math.max(0, (element.scrollTop - article.offsetTop) / scrollRange));
  }
  const scrollRange = Math.max(1, element.scrollHeight - element.clientHeight);
  return Math.min(1, Math.max(0, element.scrollTop / scrollRange));
}

export function* visibleTextBlocks(
  root: HTMLElement,
  bounds: DOMRect,
  paginated: boolean,
  minWidth = 0,
  minHeight = 0,
  includeTranslation = false,
) {
  const elements = root.querySelectorAll<HTMLElement>(includeTranslation
    ? '[data-block-idx][data-plain-text], [data-translation-for][data-plain-text]'
    : '[data-block-idx][data-plain-text]');
  // Blocks and their column fragments follow reading order. Skip the unseen prefix.
  let first = 0;
  let limit = elements.length;
  while (first < limit) {
    const mid = (first + limit) >>> 1;
    const fragments = elements[mid].getClientRects();
    if (!fragments.length) break;
    const last = fragments[fragments.length - 1];
    const beforeViewport = paginated ? last.right <= bounds.left + minWidth : last.bottom <= bounds.top + minHeight;
    if (beforeViewport) first = mid + 1;
    else limit = mid;
  }
  for (let i = first; i < elements.length; i++) {
    const element = elements[i];
    const fragments = element.getClientRects();
    if (!fragments.length) continue;
    if (paginated ? fragments[0].left >= bounds.right - minWidth : fragments[0].top >= bounds.bottom - minHeight) break;
    for (let rectIndex = 0; rectIndex < fragments.length; rectIndex++) {
      const fragment = fragments[rectIndex];
      if (
        Math.min(fragment.right, bounds.right) - Math.max(fragment.left, bounds.left) > minWidth &&
        Math.min(fragment.bottom, bounds.bottom) - Math.max(fragment.top, bounds.top) > minHeight
      ) {
        yield { element, fragment };
        break;
      }
    }
  }
}

export function firstVisibleNarrationBlock(
  root: HTMLElement,
  view: DOMRect,
  paginated: boolean,
  speechLanguage?: TranslationLanguage | null,
): number | undefined {
  if (speechLanguage === null) {
    for (const { element } of visibleTextBlocks(root, view, paginated, 2, 6, false)) {
      if (!element.dataset.plainText?.trim()) continue;
      return Number(element.dataset.blockIdx);
    }
  } else if (typeof speechLanguage === 'string') {
    for (const { element } of visibleTextBlocks(root, view, paginated, 2, 6, true)) {
      if (element.dataset.translationFor === undefined || element.lang !== speechLanguage) continue;
      if (!element.dataset.plainText?.trim()) continue;
      return Number(element.dataset.translationFor);
    }
  }
  for (const { element } of visibleTextBlocks(root, view, paginated, 2, 6, true)) {
    if (!element.dataset.plainText?.trim()) continue;
    return Number(element.dataset.blockIdx ?? element.dataset.translationFor);
  }
}

export function narrationViewport(viewport: HTMLElement, header: HTMLElement | null) {
  const bounds = viewport.getBoundingClientRect();
  if (!header) return bounds;
  const top = Math.max(bounds.top, header.getBoundingClientRect().bottom);
  return new DOMRect(bounds.left, top, bounds.width, Math.max(0, bounds.bottom - top));
}

export function isReadingSurfaceTap(target: EventTarget, imagePage = false) {
  const selection = window.getSelection();
  return (!selection || selection.isCollapsed) && target instanceof Element &&
    !target.closest(
      imagePage
        ? 'button, a, video, .plip-mark, .plip-study-token, .plip-study-card, .plip-study-interactive'
        : 'button, a, img, video, .plip-mark, .plip-study-token, .plip-study-card, .plip-study-interactive',
    );
}

export function reversePageDirection(direction: 'next' | 'prev') {
  return direction === 'next' ? 'prev' : 'next';
}

export type CoreReaderPanel =
  | 'none'
  | TocTab
  | 'notes'
  | 'appearance'
  | 'translation'
  | 'search'
  | 'ai'
  | 'shortcuts';

/** Built-in core panels plus any plugin-contributed custom panel id. */
export type ActivePanel = CoreReaderPanel | (string & {});

export type ReaderJump = { blockIndex: number; textOffset?: number; translationLanguage?: TranslationLanguage };

export { annotationBlockKey } from '../../lib/reader/annotationIndex';

export const EMPTY_ANNOTATIONS: Annotation[] = [];
const NOOP_ANNOTATION = () => {};
const NOOP_FOOTNOTE = () => {};

const ADJACENT_PREVIEW_BLOCK_LIMIT = 20;

export const AdjacentChapterSection = React.memo(function AdjacentChapterSection({
  chapter,
  chapterIndex,
  pageWidth,
  fontSize,
  lineHeight,
  blockFormatting,
  labels,
  fontClass,
  isNext = true,
  translations,
  translationLanguage,
  annotationsByBlock,
  onClickAnnotation = NOOP_ANNOTATION,
  onOpenThought = NOOP_ANNOTATION,
  onClickFootnote = NOOP_FOOTNOTE,
  onClickImage,
  onClickSurface,
  onReaderMouseUp,
}: {
  chapter: ChapterData;
  chapterIndex: number;
  pageWidth: ReaderSettings['pageWidth'];
  fontSize: number;
  lineHeight: number;
  blockFormatting: BlockFormatting;
  labels: ReaderBlockLabels;
  fontClass: string;
  isNext?: boolean;
  translations?: Record<number, string>;
  translationLanguage?: TranslationLanguage;
  annotationsByBlock?: ChapterAnnotationMap;
  onClickAnnotation?: (annotation: Annotation, anchorRect: DOMRect) => void;
  onOpenThought?: (annotation: Annotation) => void;
  onClickFootnote?: (footnote: InlineFootnote, anchorRect: DOMRect) => void;
  onClickImage: (src: string, caption?: string) => void;
  onClickSurface: (e: React.MouseEvent<HTMLDivElement>) => void;
  onReaderMouseUp?: () => void;
}) {
  // Cap adjacent chapter preview to the seam-facing slice so approaching a chapter
  // boundary never mounts an entire unvirtualized chapter DOM tree mid-scroll.
  const totalBlocks = chapter.blocks.length;
  const startIndex = isNext ? 0 : Math.max(0, totalBlocks - ADJACENT_PREVIEW_BLOCK_LIMIT);
  const endIndex = isNext ? Math.min(totalBlocks, ADJACENT_PREVIEW_BLOCK_LIMIT) : totalBlocks;
  const visibleBlocks =
    startIndex === 0 && endIndex === totalBlocks
      ? chapter.blocks
      : chapter.blocks.slice(startIndex, endIndex);

  return (
    <div
      data-page-width={pageWidth}
      onMouseUp={onReaderMouseUp}
      onTouchEnd={onReaderMouseUp}
      onClick={onClickSurface}
      style={{ fontSize: `${fontSize}px`, lineHeight }}
      className={`plip-content plip-reading-width ${fontClass} relative mx-auto w-full max-w-full min-w-0 overflow-x-clip py-6 sm:py-8`}
    >
      {visibleBlocks.map((block, offset) => {
        const bIdx = startIndex + offset;
        return block.type === 'image' ? (
          <ReaderImage
            key={`${chapterIndex}-${bIdx}`}
            block={block}
            blockIndex={bIdx}
            isFlashing={false}
            previewLabel={labels.previewImage}
            failedLabel={labels.imageLoadFailed}
            onClickImage={onClickImage}
          />
        ) : block.type === 'video' ? (
          <ReaderVideo
            key={`${chapterIndex}-${bIdx}`}
            block={block}
            blockIndex={bIdx}
            isFlashing={false}
          />
        ) : (
          <React.Fragment key={`${chapterIndex}-${bIdx}`}>
            <BlockRenderer
              block={block}
              blockIndex={bIdx}
              annotations={annotationsByBlock?.get(bIdx) ?? EMPTY_ANNOTATIONS}
              settings={blockFormatting}
              labels={labels}
              isTtsActive={false}
              ttsActiveSentenceText={null}
              isFlashing={false}
              hasTranslation={Boolean(translations?.[bIdx])}
              searchHighlight=""
              onClickAnnotation={onClickAnnotation}
              onOpenThought={onOpenThought}
              onClickFootnote={onClickFootnote}
            />
            {translations?.[bIdx] && translationLanguage && (
              <TranslatedParagraph
                text={translations[bIdx]}
                blockIndex={bIdx}
                language={translationLanguage}
                annotations={annotationsByBlock?.get(annotationBlockKey(bIdx, translationLanguage)) ?? EMPTY_ANNOTATIONS}
                lineHeight={blockFormatting.lineHeight}
                paragraphSpacing={blockFormatting.paragraphSpacing}
                letterSpacing={blockFormatting.letterSpacing}
                justify={blockFormatting.justify}
                showInlineThoughts={blockFormatting.showInlineThoughts}
                isNarrated={false}
                labels={labels}
                onClickAnnotation={onClickAnnotation}
                onOpenThought={onOpenThought}
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
});

export const ReaderClock = memo(function ReaderClock() {
  const locale = useLocale();
  const [clockText, setClockText] = useState(() =>
    formatDate(Date.now(), { hour: '2-digit', minute: '2-digit' }),
  );
  useEffect(() => {
    const sync = () => {
      const next = formatDate(Date.now(), { hour: '2-digit', minute: '2-digit' });
      setClockText((prev) => (prev === next ? prev : next));
    };
    sync();
    const id = window.setInterval(sync, 30000);
    return () => window.clearInterval(id);
  }, [locale]);
  return (
    <span className="font-mono tabular-nums shrink-0">
      {clockText}
    </span>
  );
});

/**
 * The reading position, isolated from the reader tree.
 *
 * Saving progress replaces the book object, and a new object re-renders the
 * whole reader. These read the position from the progress store instead, so
 * only the number moves when the reader saves.
 */
export const ReaderProgressPercent = memo(function ReaderProgressPercent({ bookId }: { bookId: string }) {
  const { percent } = useLiveProgress(bookId);
  return <span className="tabular-nums">{Math.max(0, Math.min(100, percent)).toFixed(1)}%</span>;
});

export const ReaderProgressBar = memo(function ReaderProgressBar({ bookId }: { bookId: string }) {
  const { percent } = useLiveProgress(bookId);
  return (
    <div
      className="h-full origin-left bg-[var(--plip-accent)]/45 transition-transform duration-150 will-change-transform"
      style={{ transform: `scaleX(${Math.min(1, Math.max(0, percent / 100))})` }}
    />
  );
});

export const ReaderFinishBookButton = memo(function ReaderFinishBookButton({
  bookId,
  isLastChapter,
  hasSource,
  onFinish,
}: {
  bookId: string;
  isLastChapter: boolean;
  hasSource: boolean;
  onFinish: () => void;
}) {
  const { finished } = useLiveProgress(bookId);
  if (!isLastChapter || finished || hasSource) return null;
  return (
    <button
      type="button"
      onClick={onFinish}
      className="plip-press-control mx-auto mt-6 flex items-center gap-1.5 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-success)] px-3.5 py-1.5 font-sans text-xs font-medium text-[var(--plip-on-accent)] shadow-[0_2px_8px_-2px_color-mix(in_srgb,var(--plip-success)_38%,transparent),0_1px_2px_rgba(15,23,43,0.08)] transition hover:opacity-90 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)]"
    >
      <Award className="h-3.5 w-3.5" />
      <span>{translate("读完全书")}</span>
    </button>
  );
});
