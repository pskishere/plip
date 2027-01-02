import React, { type ReactNode, type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import type { Annotation, ChapterData, InlineFootnote, PageWidth, ZhConvertMode } from '../../types/book';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { ChapterAnnotationMap } from '../../lib/reader/annotationIndex';
import type { BlockFormatting, ReaderBlockLabels } from './BlockRenderer';
import { ChapterSegments, type ChapterSegmentsHandle } from './ChapterSegments';
import {
  AdjacentChapterSection,
  ReaderClock,
  ReaderFinishBookButton,
  ReaderProgressBar,
  ReaderProgressPercent,
} from './readerParts';

export interface ReaderScrollStageProps {
  bookId: string;
  hasSourceUrl: boolean;
  progressChapterIndex: number;
  progressBlockIndex: number;
  chapterIndex: number;
  totalChapters: number;
  currentChapterTitle?: string;
  prevScrollChapter?: ChapterData | null;
  nextScrollChapter?: ChapterData | null;
  prevChapterTranslations?: Record<number, string>;
  nextChapterTranslations?: Record<number, string>;
  prevChapterAnnotations?: ChapterAnnotationMap;
  nextChapterAnnotations?: ChapterAnnotationMap;
  translationLanguage: TranslationLanguage;
  hasInlineTranslation: boolean;
  pageWidth: PageWidth;
  fontSize: number;
  lineHeight: number;
  letterSpacing?: number;
  paragraphSpacing: number;
  zhConvert: ZhConvertMode;
  fontClass: string;
  blockFormatting: BlockFormatting;
  blockLabels: ReaderBlockLabels;
  showHud: boolean;
  hideProgress?: boolean;
  pdfOriginalOpen: boolean;
  scrollBottomPad: number;
  chapterReadingMinutes: number;
  renderedBlocks: ReactNode[] | undefined;
  segmented: boolean;
  segmentSize: number;
  pinnedSegmentBlocks: () => number[];
  jumpSegmentBlock: () => number | undefined;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  selectionOverlayRef: RefObject<HTMLDivElement | null>;
  prevChapterElRef: RefObject<HTMLElement | null>;
  nextChapterElRef: RefObject<HTMLElement | null>;
  readerContentRef: RefObject<HTMLDivElement | null>;
  previousChapterBoundaryRef: RefObject<HTMLSpanElement | null>;
  nextChapterBoundaryRef: RefObject<HTMLSpanElement | null>;
  chapterSegmentsRef: RefObject<ChapterSegmentsHandle | null>;
  onTouchStart: (event: React.TouchEvent) => void;
  onTouchEnd: (event: React.TouchEvent) => void;
  onTouchCancel: () => void;
  onReaderMouseUp: () => void;
  onScrollSurfaceClick: (event: React.MouseEvent) => void;
  onNeedsMount: () => void;
  onWindowMounted: () => void;
  onFinishBook: () => void;
  onClickAnnotation: (annotation: Annotation, rect: DOMRect) => void;
  onOpenThought: (annotation: Annotation) => void;
  onClickFootnote: (footnote: InlineFootnote, rect: DOMRect) => void;
  onClickImage: (src: string, caption?: string) => void;
}

export const ReaderScrollStage = React.memo(function ReaderScrollStage({
  bookId,
  hasSourceUrl,
  progressChapterIndex,
  progressBlockIndex,
  chapterIndex,
  totalChapters,
  currentChapterTitle,
  prevScrollChapter,
  nextScrollChapter,
  prevChapterTranslations,
  nextChapterTranslations,
  prevChapterAnnotations,
  nextChapterAnnotations,
  translationLanguage,
  hasInlineTranslation,
  pageWidth,
  fontSize,
  lineHeight,
  letterSpacing,
  paragraphSpacing,
  zhConvert,
  fontClass,
  blockFormatting,
  blockLabels,
  showHud,
  hideProgress = false,
  pdfOriginalOpen,
  scrollBottomPad,
  chapterReadingMinutes,
  renderedBlocks,
  segmented,
  segmentSize,
  pinnedSegmentBlocks,
  jumpSegmentBlock,
  scrollContainerRef,
  selectionOverlayRef,
  prevChapterElRef,
  nextChapterElRef,
  readerContentRef,
  previousChapterBoundaryRef,
  nextChapterBoundaryRef,
  chapterSegmentsRef,
  onTouchStart,
  onTouchEnd,
  onTouchCancel,
  onReaderMouseUp,
  onScrollSurfaceClick,
  onNeedsMount,
  onWindowMounted,
  onFinishBook,
  onClickAnnotation,
  onOpenThought,
  onClickFootnote,
  onClickImage,
}: ReaderScrollStageProps) {
  return (
    <>
      <div
        ref={scrollContainerRef}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
        style={{
          paddingBottom:
            chapterIndex < totalChapters - 1
              ? `max(calc(var(--plip-safe-bottom) + ${scrollBottomPad}px), 100dvh)`
              : `calc(var(--plip-safe-bottom) + ${scrollBottomPad}px)`,
          overflowAnchor: 'none',
        }}
        className={`plip-page-gutter plip-gutter relative w-full max-w-full min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none overscroll-y-contain touch-pan-y ${
          hasSourceUrl && showHud
            ? 'pt-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+96px)]'
            : 'pt-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+52px)]'
        }`}
      >
        {prevScrollChapter && (
          <section
            ref={prevChapterElRef}
            data-scroll-chapter={chapterIndex - 1}
            aria-label={prevScrollChapter.title}
            className="w-full max-w-full overflow-x-hidden"
          >
            <AdjacentChapterSection
              chapter={prevScrollChapter}
              chapterIndex={chapterIndex - 1}
              pageWidth={pageWidth}
              fontSize={fontSize}
              lineHeight={lineHeight}
              blockFormatting={blockFormatting}
              labels={blockLabels}
              fontClass={fontClass}
              isNext={false}
              translations={prevChapterTranslations}
              translationLanguage={translationLanguage}
              annotationsByBlock={prevChapterAnnotations}
              onClickAnnotation={onClickAnnotation}
              onOpenThought={onOpenThought}
              onClickFootnote={onClickFootnote}
              onClickImage={onClickImage}
              onClickSurface={onScrollSurfaceClick}
              onReaderMouseUp={onReaderMouseUp}
            />
          </section>
        )}

        <article
          ref={readerContentRef}
          data-scroll-chapter={chapterIndex}
          data-page-width={pageWidth}
          data-web-article={hasSourceUrl ? '' : undefined}
          onMouseUp={onReaderMouseUp}
          onTouchEnd={onReaderMouseUp}
          onClick={onScrollSurfaceClick}
          style={{ fontSize: `${fontSize}px`, lineHeight }}
          className={`plip-content plip-reading-width ${fontClass} relative mx-auto w-full max-w-full min-w-0 overflow-x-clip py-6 sm:py-8`}
        >
          {chapterIndex > 0 && (
            <span
              ref={previousChapterBoundaryRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-px"
            />
          )}
          {!showHud && !pdfOriginalOpen && (
            <div
              aria-hidden="true"
              className="pointer-events-none fixed inset-x-0 top-0 z-[calc(var(--plip-z-sticky)_+_1)] h-[1.5px] bg-transparent"
            >
              <ReaderProgressBar bookId={bookId} />
            </div>
          )}

          <ChapterSegments
            ref={chapterSegmentsRef}
            blocks={renderedBlocks}
            segmented={segmented}
            segmentSize={segmentSize}
            marginSegments={1}
            pinnedBlocks={pinnedSegmentBlocks}
            jumpBlock={jumpSegmentBlock}
            initialMountBlock={progressChapterIndex === chapterIndex ? progressBlockIndex : undefined}
            estimateBlockHeight={fontSize * lineHeight * 2.2}
            viewportRef={scrollContainerRef}
            chapterKey={`${bookId}:${chapterIndex}`}
            layoutKey={`${fontSize}:${lineHeight}:${letterSpacing ?? 0}:${paragraphSpacing}:${pageWidth}:${zhConvert}:${hasInlineTranslation ? 1 : 0}`}
            onNeedsMount={onNeedsMount}
            onWindowMounted={onWindowMounted}
          />

          {chapterIndex < totalChapters - 1 && (
            <span
              ref={nextChapterBoundaryRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-px"
            />
          )}
          <ReaderFinishBookButton
            bookId={bookId}
            isLastChapter={chapterIndex === totalChapters - 1}
            hasSource={hasSourceUrl}
            onFinish={onFinishBook}
          />
        </article>

        {nextScrollChapter && (
          <section
            ref={nextChapterElRef}
            data-scroll-chapter={chapterIndex + 1}
            aria-label={nextScrollChapter.title}
            className="w-full max-w-full overflow-x-hidden"
          >
            <AdjacentChapterSection
              chapter={nextScrollChapter}
              chapterIndex={chapterIndex + 1}
              pageWidth={pageWidth}
              fontSize={fontSize}
              lineHeight={lineHeight}
              blockFormatting={blockFormatting}
              labels={blockLabels}
              fontClass={fontClass}
              isNext={true}
              translations={nextChapterTranslations}
              translationLanguage={translationLanguage}
              annotationsByBlock={nextChapterAnnotations}
              onClickAnnotation={onClickAnnotation}
              onOpenThought={onOpenThought}
              onClickFootnote={onClickFootnote}
              onClickImage={onClickImage}
              onClickSurface={onScrollSurfaceClick}
              onReaderMouseUp={onReaderMouseUp}
            />
          </section>
        )}
        <div ref={selectionOverlayRef} aria-hidden="true" className="plip-highlight-overlay" />
      </div>

      <div
        aria-hidden={showHud || undefined}
        className={`plip-reader-footer-scroll pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-sticky)] flex items-center justify-between gap-2 bg-gradient-to-t from-[var(--plip-paper)]/80 via-[var(--plip-paper)]/45 to-transparent pt-2 pb-[max(8px,var(--plip-safe-bottom))] pl-[max(24px,env(safe-area-inset-left,0px))] pr-[max(24px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)]/85 font-sans select-none transition-opacity duration-200 sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))] ${
          showHud ? 'opacity-0' : 'opacity-100'
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
          <ReaderClock />
          <span className="shrink-0 opacity-45">·</span>
          <span className="truncate">{currentChapterTitle}</span>
          {!hasSourceUrl && (
            <>
              <span className="hidden sm:inline shrink-0 opacity-45">·</span>
              <span className="hidden sm:inline shrink-0 tabular-nums opacity-85">
                {translate('第 {chapter} / {total} 章', {
                  chapter: chapterIndex + 1,
                  total: totalChapters,
                })}
              </span>
              {chapterReadingMinutes >= 1 && (
                <>
                  <span className="hidden md:inline shrink-0 opacity-45">·</span>
                  <span className="hidden md:inline shrink-0 opacity-85">
                    {translate('本章余约 {minutes} 分钟', {
                      minutes: Math.max(1, Math.round(chapterReadingMinutes)),
                    })}
                  </span>
                </>
              )}
            </>
          )}
        </div>
        {!hideProgress && (
          <span className="shrink-0 font-medium tabular-nums">
            <ReaderProgressPercent bookId={bookId} />
          </span>
        )}
      </div>
    </>
  );
});
