import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { PopoverPresence } from '../common/MotionPresence';
import { ChevronDown, List, LoaderCircle, RotateCcw, Search, X } from '../icons/IconfontIcons';
import type { ComicPosition } from '../../hooks/useComicReading';
import {
  TRANSLATION_PILL_EDGE_GAP,
  anchorToTranslationPillPoint,
  clampTranslationPillPoint,
  pointToTranslationPillAnchor,
  readTranslationPillAnchor,
  writeTranslationPillAnchor,
  type TranslationPillAnchor,
  type TranslationPillBounds,
  type TranslationPillPoint,
} from './translationPillGeometry';

export type UndoJumpTarget =
  | { chapterIndex: number; chapterTitle: string }
  | { comicPage: ComicPosition };

export interface ReaderTranslationPillStatus {
  label: string;
  detail?: string;
  onOpenPanel: () => void;
  onStop: () => void;
}

const DRAG_THRESHOLD_PX = 6;
const CLICK_SUPPRESS_MS = 260;

function formatBottomTranslate(bottom: number | string): string {
  return typeof bottom === 'number'
    ? `translate3d(0, ${-bottom}px, 0)`
    : `translate3d(0, calc(-1 * ${bottom}), 0)`;
}

function readStageBounds(
  boundsEl: HTMLDivElement,
  rect: DOMRect = boundsEl.getBoundingClientRect(),
): TranslationPillBounds | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const style = window.getComputedStyle(boundsEl);
  return {
    width: rect.width,
    height: rect.height,
    insets: {
      top: Number.parseFloat(style.paddingTop) || TRANSLATION_PILL_EDGE_GAP,
      right: Number.parseFloat(style.paddingRight) || TRANSLATION_PILL_EDGE_GAP,
      bottom: Number.parseFloat(style.paddingBottom) || TRANSLATION_PILL_EDGE_GAP,
      left: Number.parseFloat(style.paddingLeft) || TRANSLATION_PILL_EDGE_GAP,
    },
  };
}

interface TranslationStatusPillProps {
  status: ReaderTranslationPillStatus;
  bottomPopoverBottom: number | string;
  macOverlayTitlebar: boolean;
  winCustomTitlebar: boolean;
}

function TranslationStatusPill({
  status,
  bottomPopoverBottom,
  macOverlayTitlebar,
  winCustomTitlebar,
}: TranslationStatusPillProps) {
  const [savedAnchor, setSavedAnchor] = useState<TranslationPillAnchor | null>(() => readTranslationPillAnchor());
  const [point, setPoint] = useState<TranslationPillPoint | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const boundsRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (!savedAnchor) return;
    const boundsEl = boundsRef.current;
    const pillEl = pillRef.current;
    if (!boundsEl || !pillEl) return;

    const sync = () => {
      if (isDraggingRef.current) return;
      const bounds = readStageBounds(boundsEl);
      if (!bounds) return;
      const pillRect = pillEl.getBoundingClientRect();
      if (pillRect.width <= 0 || pillRect.height <= 0) return;
      const next = anchorToTranslationPillPoint(
        savedAnchor,
        bounds,
        { width: pillRect.width, height: pillRect.height },
      );
      setPoint((current) =>
        current && current.left === next.left && current.top === next.top ? current : next,
      );
    };

    sync();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    observer?.observe(boundsEl);
    observer?.observe(pillEl);
    window.addEventListener('resize', sync);
    window.visualViewport?.addEventListener('resize', sync);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', sync);
      window.visualViewport?.removeEventListener('resize', sync);
    };
  }, [savedAnchor]);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    suppressClickUntilRef.current = 0;
    if (isDraggingRef.current) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest('[data-pill-no-drag]')) return;

    const boundsEl = boundsRef.current;
    const pillEl = pillRef.current;
    if (!boundsEl || !pillEl) return;
    const boundsRect = boundsEl.getBoundingClientRect();
    const initialBounds = readStageBounds(boundsEl, boundsRect);
    const initialPillRect = pillEl.getBoundingClientRect();
    if (!initialBounds || initialPillRect.width <= 0 || initialPillRect.height <= 0) return;
    const initialPillSize = {
      width: initialPillRect.width,
      height: initialPillRect.height,
    };

    event.stopPropagation();

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const startLeft = initialPillRect.left - boundsRect.left;
    const startTop = initialPillRect.top - boundsRect.top;
    let moved = false;
    let captured = false;
    let latestPoint: TranslationPillPoint | null = null;
    let latestAnchor: TranslationPillAnchor | null = null;
    let moveRaf = 0;

    const paintPillPosition = () => {
      moveRaf = 0;
      if (!latestPoint) return;
      pillEl.style.transform = `translate3d(${latestPoint.left}px, ${latestPoint.top}px, 0)`;
    };

    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      const dx = move.clientX - startX;
      const dy = move.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      if (!moved) {
        moved = true;
        isDraggingRef.current = true;
        setIsDragging(true);
        // Ensure top-left origin is anchored before direct transform updates if pill started at default right/bottom.
        pillEl.style.transition = 'none';
        if (point === null) {
          pillEl.style.top = '0px';
          pillEl.style.left = '0px';
          pillEl.style.right = 'auto';
          pillEl.style.bottom = 'auto';
          pillEl.style.transform = `translate3d(${startLeft}px, ${startTop}px, 0)`;
        }
        try {
          pillEl.setPointerCapture(pointerId);
          captured = true;
        } catch {
          // Pointer capture is optional; window listeners still track the drag.
        }
      }
      latestPoint = clampTranslationPillPoint(startLeft + dx, startTop + dy, initialBounds, initialPillSize);
      latestAnchor = pointToTranslationPillAnchor(latestPoint, initialBounds, initialPillSize);
      if (!moveRaf) moveRaf = window.requestAnimationFrame(paintPillPosition);
    };

    const detachListeners = () => {
      if (moveRaf) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onBlur);
      if (captured) {
        captured = false;
        try {
          if (pillEl.hasPointerCapture(pointerId)) {
            pillEl.releasePointerCapture(pointerId);
          }
        } catch {
          // ignore if element disconnected
        }
      }
    };

    const finishDrag = () => {
      detachListeners();
      dragCleanupRef.current = null;
      if (moved) {
        pillEl.style.removeProperty('transition');
        isDraggingRef.current = false;
        setIsDragging(false);
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        if (latestPoint) {
          pillEl.style.transform = `translate3d(${latestPoint.left}px, ${latestPoint.top}px, 0)`;
          setPoint(latestPoint);
        }
        if (latestAnchor) {
          setSavedAnchor(latestAnchor);
          writeTranslationPillAnchor(latestAnchor);
        }
      }
    };

    const onUnmountCleanup = () => {
      detachListeners();
      isDraggingRef.current = false;
      if (moved && latestAnchor) {
        writeTranslationPillAnchor(latestAnchor);
      }
    };

    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      finishDrag();
    };

    const onBlur = () => {
      finishDrag();
    };

    dragCleanupRef.current?.();
    dragCleanupRef.current = onUnmountCleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onBlur);
  };

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (performance.now() < suppressClickUntilRef.current) {
      suppressClickUntilRef.current = 0;
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const isPositioned = point !== null;
  const awaitingRestore = savedAnchor !== null && !isPositioned;

  useLayoutEffect(() => {
    const el = pillRef.current;
    if (!el || !isPositioned) return;
    el.style.removeProperty('top');
    el.style.removeProperty('left');
    el.style.removeProperty('right');
    el.style.removeProperty('bottom');
  }, [isPositioned]);

  return (
    <div
      ref={boundsRef}
      className={`pointer-events-none absolute inset-0 ${isDragging ? 'z-[var(--plip-z-hud)]' : 'z-[calc(var(--plip-z-hud)_-_1)]'} ${
        macOverlayTitlebar || winCustomTitlebar
          ? 'pt-[max(2.25rem,var(--plip-top-inset,env(safe-area-inset-top,0px)),calc(var(--plip-win-titlebar-h,0px)+4px))]'
          : 'pt-[max(0.5rem,var(--plip-top-inset,env(safe-area-inset-top,0px)))]'
      } pr-[max(0.5rem,env(safe-area-inset-right,0px))] pb-[max(0.5rem,var(--plip-safe-bottom))] pl-[max(0.5rem,env(safe-area-inset-left,0px))]`}
    >
      <div
        ref={pillRef}
        role="status"
        aria-live="polite"
        draggable={false}
        onPointerDown={handlePointerDown}
        onTouchStart={(event) => event.stopPropagation()}
        onClickCapture={handleClickCapture}
        style={
          isPositioned
            ? { transform: `translate3d(${point.left}px, ${point.top}px, 0)` }
            : awaitingRestore
              ? undefined
              : { transform: formatBottomTranslate(bottomPopoverBottom) }
        }
        className={`plip-eink-card absolute flex select-none touch-none items-center gap-2 rounded-full bg-[var(--plip-float-bg)] py-1.5 pl-3 pr-1.5 text-xs ${
          isDragging
            ? 'cursor-grabbing shadow-[var(--plip-modal-shadow)]'
            : 'cursor-grab shadow-[var(--plip-toolbar-shadow)] active:cursor-grabbing'
        } ${
          awaitingRestore
            ? 'invisible pointer-events-none top-0 left-0 max-w-[calc(100%-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)-16px)]'
            : isPositioned
              ? 'pointer-events-auto top-0 left-0 max-w-[calc(100%-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)-16px)]'
              : `pointer-events-auto bottom-0 right-[max(0.75rem,calc(env(safe-area-inset-right,0px)+0.75rem))] pointer-fine:md:right-18 max-w-[calc(100%-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)-24px)] ${
                  isDragging
                    ? ''
                    : 'transition-[transform,opacity] duration-[360ms] [transition-timing-function:var(--plip-spring-screen)]'
                }`
        }`}
      >
        <button
          type="button"
          onClick={status.onOpenPanel}
          title={translate('阅读翻译')}
          className={`flex min-w-0 select-none touch-none items-center gap-1.5 text-left transition ${
            isDragging ? 'cursor-grabbing' : 'cursor-grab active:cursor-grabbing hover:text-[var(--plip-accent)]'
          }`}
        >
          <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--plip-accent)] motion-safe:animate-spin" />
          <span className="truncate font-medium text-[var(--plip-ink)]">
            {status.label}
          </span>
          {status.detail && (
            <span className="shrink-0 rounded-full bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-[var(--plip-ink-soft)]">
              {status.detail}
            </span>
          )}
        </button>
        <button
          type="button"
          data-pill-no-drag
          aria-label={translate('停止翻译')}
          title={translate('停止翻译')}
          onClick={status.onStop}
          className="plip-nav-hit relative inline-flex h-6 shrink-0 cursor-pointer items-center rounded-full bg-[var(--plip-surface-muted)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
        >
          {translate('停止')}
        </button>
      </div>
    </div>
  );
}

export interface ReaderStagePillsProps {
  showAudioHint: boolean;
  isAudioPlayingForThisBook: boolean;
  macOverlayTitlebar?: boolean;
  winCustomTitlebar?: boolean;
  onToggleAudioPlay?: () => void;
  bottomPopoverBottom: number | string;
  translationStatus?: ReaderTranslationPillStatus | null;
}

/** Pills rendered inside the reading stage wrapper (hidden when PDF/web covers the stage). */
export const ReaderStagePills = React.memo(function ReaderStagePills({
  showAudioHint,
  isAudioPlayingForThisBook,
  macOverlayTitlebar = false,
  winCustomTitlebar = false,
  onToggleAudioPlay,
  bottomPopoverBottom,
  translationStatus,
}: ReaderStagePillsProps) {
  return (
    <>
      <div
        className="plip-safe-x pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-hud)] flex justify-center px-3 transition-[transform,opacity] duration-[360ms] [transition-timing-function:var(--plip-spring-screen)]"
        style={{ transform: formatBottomTranslate(bottomPopoverBottom) }}
      >
        <PopoverPresence>{showAudioHint && (
          <button
            type="button"
            style={{ '--plip-popover-origin': '50% 100%', '--plip-popover-offset': '8px' } as React.CSSProperties}
            onClick={() => onToggleAudioPlay?.()}
            className="plip-eink-card pointer-events-auto truncate max-w-full rounded-full bg-[var(--plip-popover-bg)] px-4 py-1.5 text-xs font-medium text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)] hover:opacity-95 transition cursor-pointer"
          >
            {isAudioPlayingForThisBook ? translate('暂停听书') : translate('继续听书')}
          </button>
        )}</PopoverPresence>
      </div>

      {translationStatus && (
        <TranslationStatusPill
          status={translationStatus}
          bottomPopoverBottom={bottomPopoverBottom}
          macOverlayTitlebar={macOverlayTitlebar}
          winCustomTitlebar={winCustomTitlebar}
        />
      )}
    </>
  );
});

export interface RemoteProgressTarget {
  key: string;
  chapterIndex: number;
  blockIndex: number;
  percent: number;
  chapterTitle: string;
}

export interface ReaderGlobalPillsProps {
  showSearchBar: boolean;
  searchQuery: string;
  searchHitCount: number;
  activeSearchHitIndex: number | null;
  showHud: boolean;
  macOverlayTitlebar: boolean;
  winCustomTitlebar?: boolean;
  hasWebUrlBar?: boolean;
  onRefocusSearchHit: () => void;
  onStepSearchHit: (delta: 1 | -1) => void;
  onExpandSearchList: () => void;
  onDismissSearch: () => void;
  undoJumpTarget: UndoJumpTarget | null;
  undoJumpBottom: number | string;
  onRestoreUndoJump: () => void;
  onDismissUndoJump: () => void;
  remoteProgressTarget?: RemoteProgressTarget | null;
  onAcceptRemoteProgress?: () => void;
  onDismissRemoteProgress?: () => void;
}

/** Floating navigation pills rendered above every reading surface (including PDF/web). */
export const ReaderGlobalPills = React.memo(function ReaderGlobalPills({
  showSearchBar,
  searchQuery,
  searchHitCount,
  activeSearchHitIndex,
  showHud,
  macOverlayTitlebar,
  winCustomTitlebar = false,
  hasWebUrlBar = false,
  onRefocusSearchHit,
  onStepSearchHit,
  onExpandSearchList,
  onDismissSearch,
  undoJumpTarget,
  undoJumpBottom,
  onRestoreUndoJump,
  onDismissUndoJump,
  remoteProgressTarget,
  onAcceptRemoteProgress,
  onDismissRemoteProgress,
}: ReaderGlobalPillsProps) {
  const searchTopOffset = showHud
    ? hasWebUrlBar
      ? macOverlayTitlebar
        ? '104px'
        : 'max(102px, calc(var(--plip-top-inset, env(safe-area-inset-top, 0px)) + 100px))'
      : macOverlayTitlebar
        ? '56px'
        : 'max(54px, calc(var(--plip-top-inset, env(safe-area-inset-top, 0px)) + 52px))'
    : macOverlayTitlebar
      ? '36px'
      : winCustomTitlebar
        ? 'max(12px, calc(var(--plip-top-inset, env(safe-area-inset-top, 0px)) + 10px), calc(var(--plip-win-titlebar-h, 0px) + 4px))'
        : 'max(12px, calc(var(--plip-top-inset, env(safe-area-inset-top, 0px)) + 10px))';
  const bottomPillTransform = formatBottomTranslate(undoJumpBottom);

  return (
    <>
      <div
        className="plip-safe-x pointer-events-none absolute inset-x-0 top-0 z-[var(--plip-z-hud)] flex justify-center px-3 transition-[transform,opacity] duration-[360ms] [transition-timing-function:var(--plip-spring-screen)]"
        style={{ transform: `translate3d(0, ${searchTopOffset}, 0)` }}
      >
        <PopoverPresence>{showSearchBar && (
          <div
            role="region"
            aria-label={translate('搜索导航')}
            style={{ '--plip-popover-origin': '50% 0%', '--plip-popover-offset': '-6px' } as React.CSSProperties}
            className="plip-eink-card pointer-events-auto flex max-w-full items-center gap-0.5 rounded-full bg-[var(--plip-float-bg)] py-1 pl-3 pr-1.5 text-xs text-[var(--plip-ink)] shadow-[var(--plip-toolbar-shadow)]"
          >
            <button
              type="button"
              onClick={onRefocusSearchHit}
              title={translate('重新定位到当前匹配')}
              className="flex min-w-0 items-center gap-1.5 rounded-full py-1 pr-2 text-left transition hover:text-[var(--plip-accent)] cursor-pointer"
            >
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--plip-accent)]" />
              <span className="max-w-[min(18rem,55vw)] truncate font-medium">{searchQuery.trim()}</span>
              <span className="shrink-0 rounded-full bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-[var(--plip-ink-soft)]">
                {searchHitCount > 0 && activeSearchHitIndex !== null
                  ? `${activeSearchHitIndex + 1} / ${searchHitCount}`
                  : `0 / ${searchHitCount}`}
              </span>
            </button>
            <button
              type="button"
              disabled={searchHitCount === 0}
              onClick={() => onStepSearchHit(-1)}
              aria-label={translate('上一个匹配')}
              title={translate('上一个匹配')}
              className="relative plip-nav-hit grid size-6 shrink-0 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
            >
              <ChevronDown className="h-3 w-3 rotate-180" />
            </button>
            <button
              type="button"
              disabled={searchHitCount === 0}
              onClick={() => onStepSearchHit(1)}
              aria-label={translate('下一个匹配')}
              title={translate('下一个匹配')}
              className="relative plip-nav-hit grid size-6 shrink-0 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
            >
              <ChevronDown className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onExpandSearchList}
              aria-label={translate('展开搜索结果列表')}
              title={translate('展开搜索结果列表')}
              className="relative plip-nav-hit grid size-6 shrink-0 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
            >
              <List className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onDismissSearch}
              aria-label={translate('关闭搜索')}
              title={translate('关闭搜索')}
              className="plip-close-button plip-close-clear grid shrink-0 place-items-center cursor-pointer"
            >
              <X aria-hidden="true" />
            </button>
          </div>
        )}</PopoverPresence>
      </div>

      <div
        className="plip-safe-x pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-hud)] flex justify-center px-3 transition-[transform,opacity] duration-[360ms] [transition-timing-function:var(--plip-spring-screen)]"
        style={{ transform: bottomPillTransform }}
      >
        <PopoverPresence>{undoJumpTarget && (
          <div
            style={{ '--plip-popover-origin': '50% 100%', '--plip-popover-offset': '8px' } as React.CSSProperties}
            className="plip-eink-card pointer-events-auto flex max-w-full items-center gap-2 rounded-full bg-[var(--plip-popover-bg)] py-1 pl-3.5 pr-2 text-xs text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)]"
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0 text-[var(--plip-accent)]" />
            <button
              type="button"
              onClick={onRestoreUndoJump}
              className="plip-nav-hit relative min-h-7 min-w-0 truncate font-medium hover:underline cursor-pointer"
            >
              {translate('返回 {position}', {
                position:
                  'comicPage' in undoJumpTarget
                    ? translate('第 {page} 页', { page: undoJumpTarget.comicPage.index + 1 })
                    : undoJumpTarget.chapterTitle,
              })}
            </button>
            <button
              type="button"
              aria-label={translate('关闭')}
              onClick={onDismissUndoJump}
              className="plip-nav-hit relative grid size-7 shrink-0 place-items-center rounded-full opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}</PopoverPresence>
      </div>

      <div
        className="plip-safe-x pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-hud)] flex justify-center px-3 transition-[transform,opacity] duration-[360ms] [transition-timing-function:var(--plip-spring-screen)]"
        style={{ transform: bottomPillTransform }}
      >
        <PopoverPresence>{!undoJumpTarget && remoteProgressTarget && onAcceptRemoteProgress && onDismissRemoteProgress && (
          <div
            role="status"
            style={{ '--plip-popover-origin': '50% 100%', '--plip-popover-offset': '8px' } as React.CSSProperties}
            className="plip-eink-card pointer-events-auto flex max-w-full items-center gap-2 rounded-full bg-[var(--plip-popover-bg)] py-1 pl-3.5 pr-2 text-xs text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)]"
          >
            <span className="min-w-0 truncate opacity-90">
              {translate('其他设备已读到 {position}', { position: remoteProgressTarget.chapterTitle })}
            </span>
            <button
              type="button"
              onClick={onAcceptRemoteProgress}
              className="plip-nav-hit relative min-h-7 shrink-0 rounded-full bg-[var(--plip-accent)]/15 px-2.5 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)]/25 cursor-pointer"
            >
              {translate('跳转')}
            </button>
            <button
              type="button"
              aria-label={translate('关闭')}
              onClick={onDismissRemoteProgress}
              className="plip-nav-hit relative grid size-7 shrink-0 place-items-center rounded-full opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}</PopoverPresence>
      </div>
    </>
  );
});
