import React, { memo, useEffect, useState } from 'react';
import type { Annotation, ChapterData, ReaderSettings } from '../../types/book';
import { BlockRenderer, ReaderImage, type BlockFormatting, type ReaderBlockLabels } from './BlockRenderer';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { TocTab } from './ReaderDrawers';
import { formatDate, useLocale } from '../../lib/i18n';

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

export function firstVisibleNarrationBlock(root: HTMLElement, view: DOMRect, paginated: boolean): number | undefined {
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
    !target.closest(imagePage ? 'button, a, .plip-mark' : 'button, a, img, .plip-mark');
}

export function reversePageDirection(direction: 'next' | 'prev') {
  return direction === 'next' ? 'prev' : 'next';
}

export type ActivePanel =
  | 'none'
  | TocTab
  | 'notes'
  | 'appearance'
  | 'translation'
  | 'search'
  | 'ai'
  | 'shortcuts';

export type ReaderJump = { blockIndex: number; textOffset?: number; translationLanguage?: TranslationLanguage };

export function annotationBlockKey(blockIndex: number, translationLanguage?: TranslationLanguage) {
  return translationLanguage ? `${translationLanguage}:${blockIndex}` : blockIndex;
}

export const EMPTY_ANNOTATIONS: Annotation[] = [];
export const NOOP_ANNOTATION = () => {};
export const NOOP_FOOTNOTE = () => {};

export const AdjacentChapterSection = React.memo(function AdjacentChapterSection({
  chapter,
  chapterIndex,
  totalChapters,
  pageWidth,
  fontSize,
  lineHeight,
  blockFormatting,
  labels,
  fontClass,
  isNext,
  translations,
  translationLanguage,
  onClickImage,
  onClickSurface,
}: {
  chapter: ChapterData;
  chapterIndex: number;
  totalChapters: number;
  pageWidth: ReaderSettings['pageWidth'];
  fontSize: number;
  lineHeight: number;
  blockFormatting: BlockFormatting;
  labels: ReaderBlockLabels;
  fontClass: string;
  isNext: boolean;
  translations?: Record<number, string>;
  translationLanguage?: TranslationLanguage;
  onClickImage: (src: string, caption?: string) => void;
  onClickSurface: (e: React.MouseEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      data-page-width={pageWidth}
      onClick={onClickSurface}
      style={{ fontSize: `${fontSize}px`, lineHeight }}
      className={`plip-content plip-reading-width ${fontClass} relative mx-auto w-full max-w-full min-w-0 overflow-x-clip py-4 sm:py-6 ${
        isNext ? 'mt-8 border-t border-[var(--plip-border)]/45 pt-8 sm:mt-10 sm:pt-10' : 'mb-8 border-b border-[var(--plip-border)]/45 pb-8 sm:mb-10 sm:pb-10'
      }`}
    >
      <div className="mb-5 flex items-center justify-between gap-2 text-[11px] text-[var(--plip-ink-muted)] font-sans">
        <span className="truncate">{chapter.title}</span>
        <span className="shrink-0 tabular-nums">
          {chapterIndex + 1} / {totalChapters}
        </span>
      </div>
      {chapter.blocks.map((block, bIdx) =>
        block.type === 'image' ? (
          <ReaderImage
            key={`${chapterIndex}-${bIdx}`}
            block={block}
            blockIndex={bIdx}
            isFlashing={false}
            previewLabel={labels.previewImage}
            onClickImage={onClickImage}
          />
        ) : (
          <React.Fragment key={`${chapterIndex}-${bIdx}`}>
            <BlockRenderer
              block={block}
              blockIndex={bIdx}
              annotations={EMPTY_ANNOTATIONS}
              settings={blockFormatting}
              labels={labels}
              isTtsActive={false}
              ttsActiveSentenceText={null}
              isFlashing={false}
              hasTranslation={Boolean(translations?.[bIdx])}
              searchHighlight=""
              onClickAnnotation={NOOP_ANNOTATION}
              onOpenThought={NOOP_ANNOTATION}
              onClickFootnote={NOOP_FOOTNOTE}
            />
            {translations?.[bIdx] && (
              <p
                lang={translationLanguage}
                dir="auto"
                data-translation-for={bIdx}
                data-ignore-offset="true"
                className="plip-paragraph-translation"
                style={{ marginBottom: `${blockFormatting.paragraphSpacing}em` }}
              >
                {translations[bIdx]}
              </p>
            )}
          </React.Fragment>
        )
      )}
    </div>
  );
});

export const ReaderClock = memo(function ReaderClock() {
  useLocale();
  const [clockTime, setClockTime] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setClockTime(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="font-mono shrink-0">
      {formatDate(clockTime, { hour: '2-digit', minute: '2-digit' })}
    </span>
  );
});
