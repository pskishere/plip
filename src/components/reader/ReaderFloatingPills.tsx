import React from 'react';
import { translate } from '../../lib/i18n';
import { ChevronDown, List, Pause, Play, RotateCcw, Search, X } from '../icons/IconfontIcons';
import type { ComicPosition } from '../../hooks/useComicReading';

export type UndoJumpTarget =
  | { chapterIndex: number; chapterTitle: string }
  | { comicPage: ComicPosition };

export interface ReaderStagePillsProps {
  showAudioHint: boolean;
  isAudioPlayingForThisBook: boolean;
  showHud: boolean;
  onToggleAudioPlay?: () => void;
  autoScrollActive: boolean;
  autoScrollPaused: boolean;
  autoScrollSpeed: number;
  bottomPopoverPosition: string;
  onToggleAutoScrollPaused: () => void;
  onSelectAutoScrollSpeed: (speed: number) => void;
  onStopAutoScroll: () => void;
}

/** Pills rendered inside the reading stage wrapper (hidden when PDF/web covers the stage). */
export const ReaderStagePills = React.memo(function ReaderStagePills({
  showAudioHint,
  isAudioPlayingForThisBook,
  showHud,
  onToggleAudioPlay,
  autoScrollActive,
  autoScrollPaused,
  autoScrollSpeed,
  bottomPopoverPosition,
  onToggleAutoScrollPaused,
  onSelectAutoScrollSpeed,
  onStopAutoScroll,
}: ReaderStagePillsProps) {
  return (
    <>
      {showAudioHint && (
        <div
          className={`plip-safe-x pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3 transition-[bottom,opacity,transform] duration-200 ${
            showHud ? 'bottom-16' : 'bottom-12'
          }`}
        >
          <button
            onClick={() => onToggleAudioPlay?.()}
            className="pointer-events-auto truncate max-w-full rounded-full bg-[#5c6169]/82 px-4 py-1.5 text-xs font-medium text-white shadow-md backdrop-blur-md hover:bg-[#494e56] transition cursor-pointer"
          >
            {isAudioPlayingForThisBook ? translate('暂停听书') : translate('继续听书')}
          </button>
        </div>
      )}

      {autoScrollActive && (
        <div
          className={`absolute right-[max(0.75rem,calc(env(safe-area-inset-right,0px)+0.75rem))] pointer-fine:md:right-18 z-30 flex max-w-[calc(100%-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)-24px)] items-center gap-1.5 sm:gap-2 rounded-full bg-[var(--plip-surface)]/95 px-3 sm:px-3.5 py-2 text-xs shadow-xl backdrop-blur-md transition-[bottom,opacity,transform] duration-200 ${bottomPopoverPosition}`}
        >
          <span className="font-semibold text-[var(--plip-accent)] shrink-0">{translate('自动阅读')}</span>
          <button
            onClick={onToggleAutoScrollPaused}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--plip-accent)] text-white cursor-pointer"
          >
            {autoScrollPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </button>
          <div className="flex items-center gap-0.5 sm:gap-1">
            {[1, 2, 3, 4, 5].map((sp) => (
              <button
                key={sp}
                onClick={() => onSelectAutoScrollSpeed(sp)}
                className={`h-6 w-6 rounded-full text-[11px] font-semibold cursor-pointer ${
                  autoScrollSpeed === sp
                    ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)]'
                }`}
              >
                {sp}
              </button>
            ))}
          </div>
          <button
            onClick={onStopAutoScroll}
            className="rounded-full p-1 text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </>
  );
});

export interface ReaderGlobalPillsProps {
  showSearchBar: boolean;
  searchQuery: string;
  searchHitCount: number;
  activeSearchHitIndex: number | null;
  showHud: boolean;
  macOverlayTitlebar: boolean;
  onRefocusSearchHit: () => void;
  onStepSearchHit: (delta: 1 | -1) => void;
  onExpandSearchList: () => void;
  onDismissSearch: () => void;
  undoJumpTarget: UndoJumpTarget | null;
  undoJumpBottom: number | string;
  onRestoreUndoJump: () => void;
  onDismissUndoJump: () => void;
}

/** Floating navigation pills rendered above every reading surface (including PDF/web). */
export const ReaderGlobalPills = React.memo(function ReaderGlobalPills({
  showSearchBar,
  searchQuery,
  searchHitCount,
  activeSearchHitIndex,
  showHud,
  macOverlayTitlebar,
  onRefocusSearchHit,
  onStepSearchHit,
  onExpandSearchList,
  onDismissSearch,
  undoJumpTarget,
  undoJumpBottom,
  onRestoreUndoJump,
  onDismissUndoJump,
}: ReaderGlobalPillsProps) {
  return (
    <>
      {showSearchBar && (
        <div
          role="region"
          aria-label={translate('搜索导航')}
          className={`plip-safe-x pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3 transition-[top] duration-200 ${
            showHud
              ? macOverlayTitlebar
                ? 'top-14'
                : 'top-[max(54px,calc(env(safe-area-inset-top,0px)+52px))]'
              : 'top-[max(12px,calc(env(safe-area-inset-top,0px)+10px))]'
          }`}
        >
          <div className="pointer-events-auto flex max-w-full items-center gap-0.5 rounded-full border border-[var(--plip-border)] bg-[var(--plip-surface)]/95 py-1 pl-3 pr-1.5 text-xs text-[var(--plip-ink)] shadow-xl backdrop-blur-md">
            <button
              type="button"
              onClick={onRefocusSearchHit}
              title={translate('重新定位到当前匹配')}
              className="flex min-w-0 items-center gap-1.5 rounded-full py-1 pr-2 text-left transition hover:text-[var(--plip-accent)] cursor-pointer"
            >
              <Search className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              <span className="max-w-[9rem] truncate font-medium">{searchQuery.trim()}</span>
              <span className="shrink-0 rounded-full bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-[var(--plip-ink-soft)]">
                {searchHitCount > 0 && activeSearchHitIndex !== null
                  ? `${activeSearchHitIndex + 1} / ${searchHitCount}`
                  : `0 / ${searchHitCount}`}
              </span>
            </button>
            <div className="h-3.5 w-px shrink-0 bg-[var(--plip-border)]" aria-hidden="true" />
            <button
              type="button"
              disabled={searchHitCount === 0}
              onClick={() => onStepSearchHit(-1)}
              aria-label={translate('上一个匹配')}
              title={translate('上一个匹配')}
              className="grid size-6 shrink-0 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
            >
              <ChevronDown className="h-3 w-3 rotate-180" />
            </button>
            <button
              type="button"
              disabled={searchHitCount === 0}
              onClick={() => onStepSearchHit(1)}
              aria-label={translate('下一个匹配')}
              title={translate('下一个匹配')}
              className="grid size-6 shrink-0 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
            >
              <ChevronDown className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onExpandSearchList}
              aria-label={translate('展开搜索结果列表')}
              title={translate('展开搜索结果列表')}
              className="grid size-6 shrink-0 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
            >
              <List className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onDismissSearch}
              aria-label={translate('关闭搜索')}
              title={translate('关闭搜索')}
              className="grid size-6 shrink-0 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          </div>
        </div>
      )}

      {undoJumpTarget && (
        <div
          className="plip-safe-x pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3 transition-[bottom] duration-200"
          style={{ bottom: undoJumpBottom }}
        >
          <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-full bg-[var(--plip-popover-bg)] py-1 pl-3.5 pr-2 text-xs text-[var(--plip-popover-text)] shadow-xl">
            <RotateCcw className="h-3.5 w-3.5 shrink-0 text-[#52aeff]" />
            <button
              type="button"
              onClick={onRestoreUndoJump}
              className="min-h-8 min-w-0 truncate font-medium hover:underline cursor-pointer"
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
              className="grid size-8 shrink-0 place-items-center rounded-full opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
});
