import React, { useCallback, useMemo, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import type { PageWidth } from '../../types/book';
import { ImagePageSpread, type ImagePage } from './ImagePageSpread';
import { PagedEdgeArrows } from './ReaderHudBars';
import type { PageTurnState } from './hooks/useReaderPagination';
import { ReaderClock } from './readerParts';

export interface ReaderPagedStageProps {
  comicMode?: 'strip' | 'page' | 'spread';
  hasComic: boolean;
  comicRtl: boolean;
  atNavStart: boolean;
  atNavEnd: boolean;
  onEdgeNext: () => void;
  onEdgePrev: () => void;
  comicSurface: ReactNode;
  comicStatus: ReactNode;
  imagePages: Array<ImagePage | null> | null;
  imageSpreadChapterId: string;
  hasCurrentChapter: boolean;
  hasSourceUrl: boolean;
  showHud: boolean;
  pageWidth: PageWidth;
  pagedPadding: string;
  turnsAsSpread: boolean;
  isTwoColumnSpread: boolean;
  viewportMetrics: { width: number; height: number };
  pageColumnGap: number;
  pageStepPx: number;
  pagesPerSpread: number;
  pageIndex: number;
  totalPages: number;
  currentPageTurn: PageTurnState | null;
  flashingBlock: number | null;
  fontSize: number;
  lineHeight: number;
  fontClass: string;
  renderedBlocks: ReactNode[] | undefined;
  scanPageLabel: string | null;
  chapterReadingMinutes: number;
  overallPercentLabel: string;
  pagedSheetRef: RefObject<HTMLDivElement | null>;
  pagedViewportRef: RefObject<HTMLDivElement | null>;
  selectionOverlayRef: RefObject<HTMLDivElement | null>;
  pagedTrackRef: MutableRefObject<HTMLDivElement | null>;
  readerContentRef: MutableRefObject<HTMLDivElement | null>;
  paperTurnHostRef: RefObject<HTMLDivElement | null>;
  swipeClickUntilRef: MutableRefObject<number>;
  onPagedMouseDown: (event: React.MouseEvent<HTMLDivElement>) => void;
  onPagedPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
  onTouchStart: (event: React.TouchEvent) => void;
  onPagedTouchMove: (event: React.TouchEvent<HTMLDivElement>) => void;
  onTouchEnd: (event: React.TouchEvent) => void;
  onTouchCancel: () => void;
  onReadingSurfaceClick: (event: React.MouseEvent<HTMLDivElement>) => void;
  onReaderMouseUp: () => void;
  onPreviewImage: (src: string, caption?: string) => void;
}

export const ReaderPagedStage = React.memo(function ReaderPagedStage({
  comicMode,
  hasComic,
  comicRtl,
  atNavStart,
  atNavEnd,
  onEdgeNext,
  onEdgePrev,
  comicSurface,
  comicStatus,
  imagePages,
  imageSpreadChapterId,
  hasCurrentChapter,
  hasSourceUrl,
  showHud,
  pageWidth,
  pagedPadding,
  turnsAsSpread,
  isTwoColumnSpread,
  viewportMetrics,
  pageColumnGap,
  pageStepPx,
  pagesPerSpread,
  pageIndex,
  totalPages,
  currentPageTurn,
  flashingBlock,
  fontSize,
  lineHeight,
  fontClass,
  renderedBlocks,
  scanPageLabel,
  chapterReadingMinutes,
  overallPercentLabel,
  pagedSheetRef,
  pagedViewportRef,
  selectionOverlayRef,
  pagedTrackRef,
  readerContentRef,
  paperTurnHostRef,
  swipeClickUntilRef,
  onPagedMouseDown,
  onPagedPointerDown,
  onTouchStart,
  onPagedTouchMove,
  onTouchEnd,
  onTouchCancel,
  onReadingSurfaceClick,
  onReaderMouseUp,
  onPreviewImage,
}: ReaderPagedStageProps) {
  const assignTrackRef = useCallback(
    (node: HTMLDivElement | null) => {
      pagedTrackRef.current = node;
      readerContentRef.current = node;
    },
    [pagedTrackRef, readerContentRef],
  );

  const handleClickCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!event.detail || performance.now() >= swipeClickUntilRef.current) return;
      swipeClickUntilRef.current = 0;
      event.preventDefault();
      event.stopPropagation();
    },
    [swipeClickUntilRef],
  );

  const trackStyle = useMemo<React.CSSProperties>(
    () => ({
      width: `${viewportMetrics.width}px`,
      fontSize: `${fontSize}px`,
      lineHeight,
      columnCount: isTwoColumnSpread ? 2 : 1,
      columnGap: `${pageColumnGap}px`,
      columnWidth: isTwoColumnSpread
        ? `${Math.max(200, (viewportMetrics.width - pageColumnGap) / 2)}px`
        : `${viewportMetrics.width}px`,
      transform: `translate3d(-${pageIndex * pageStepPx}px, 0, 0)`,
    }),
    [fontSize, isTwoColumnSpread, lineHeight, pageColumnGap, pageIndex, pageStepPx, viewportMetrics.width],
  );

  return (
    <div
      data-comic-mode={comicMode}
      className={`relative flex min-h-0 flex-1 flex-col overflow-hidden [touch-action:pinch-zoom] ${
        imagePages || hasComic ? 'plip-image-spread-viewport' : ''
      } ${hasSourceUrl && showHud ? 'pt-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+96px)]' : ''}`}
      onMouseDown={onPagedMouseDown}
      onPointerDown={onPagedPointerDown}
      onTouchStart={onTouchStart}
      onTouchMove={onPagedTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      onClickCapture={handleClickCapture}
    >
      <div
        ref={pagedSheetRef}
        onClick={onReadingSurfaceClick}
        className="relative flex h-full w-full flex-col overflow-hidden"
      >
        <div
          data-paper-live=""
          className="plip-page-gutter plip-gutter plip-paged-gutter relative flex h-full w-full flex-col overflow-hidden"
        >
          <div
            data-page-width={pageWidth}
            data-web-article={hasSourceUrl ? '' : undefined}
            className={`plip-reading-width relative mx-auto flex h-full w-full flex-col ${pagedPadding}`}
          >
            {turnsAsSpread && <div className="plip-book-spine" aria-hidden="true" />}
            <div className="relative flex min-h-0 flex-1 flex-col">
              {/* Paginated Content Viewport */}
              <div
                ref={pagedViewportRef}
                style={{ '--plip-page-h': `${viewportMetrics.height}px` } as React.CSSProperties}
                className={`plip-dual-viewport relative flex-1 w-full min-h-0 ${hasComic ? 'flex' : ''}`}
              >
                {hasComic ? (
                  comicSurface
                ) : imagePages && hasCurrentChapter ? (
                  <div ref={readerContentRef} className="plip-content h-full">
                    <ImagePageSpread
                      chapterId={imageSpreadChapterId}
                      pages={imagePages}
                      pageIndex={pageIndex}
                      pagesPerSpread={pagesPerSpread}
                      gap={pageColumnGap}
                      turn={currentPageTurn}
                      flipStyle="curl"
                      flashingBlock={flashingBlock}
                      onPreview={onPreviewImage}
                    />
                  </div>
                ) : (
                  <div
                    ref={assignTrackRef}
                    onMouseUp={onReaderMouseUp}
                    onTouchEnd={onReaderMouseUp}
                    style={trackStyle}
                    className={`plip-dual-track plip-content ${fontClass} plip-no-page-transition`}
                  >
                    {renderedBlocks}
                  </div>
                )}
                {!hasComic && !imagePages && (
                  <div ref={selectionOverlayRef} aria-hidden="true" className="plip-highlight-overlay" />
                )}
              </div>
            </div>
          </div>
        </div>
        <div ref={paperTurnHostRef} className="plip-paper-turn-host" aria-hidden="true" inert />
      </div>

      {/* Floating Paper Running Footer (matches single-page scroll status bar; fades when HUD opens) */}
      {!hasComic && (
        <div
          aria-hidden={showHud || undefined}
          className={`plip-reader-footer pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-sticky)] flex items-center justify-between gap-2 pb-[max(8px,var(--plip-safe-bottom))] pl-[max(16px,env(safe-area-inset-left,0px))] pr-[max(16px,env(safe-area-inset-right,0px))] sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)]/85 select-none transition-opacity duration-200 ${
            showHud ? 'opacity-0' : 'opacity-100'
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <ReaderClock />
            <span className="opacity-45 shrink-0">·</span>
            <span className="shrink-0">
              {scanPageLabel ?? translate('第 {page}/{total} 页', { page: pageIndex + 1, total: totalPages })}
            </span>
            {hasCurrentChapter && chapterReadingMinutes > 0 && (
              <>
                <span className="hidden md:inline opacity-45 shrink-0">·</span>
                <span className="hidden md:inline truncate">
                  {translate('本章余约 {minutes} 分钟', {
                    minutes: Math.max(
                      1,
                      Math.round(
                        chapterReadingMinutes * Math.max(0.1, 1 - pageIndex / Math.max(1, totalPages)),
                      ),
                    ),
                  })}
                </span>
              </>
            )}
          </div>

          <span className="shrink-0 font-medium tabular-nums">{overallPercentLabel}%</span>
        </div>
      )}

      {comicStatus}
      <PagedEdgeArrows
        comicRtl={comicRtl}
        isComic={hasComic}
        atNavStart={atNavStart}
        atNavEnd={atNavEnd}
        onNext={onEdgeNext}
        onPrev={onEdgePrev}
      />
    </div>
  );
});
