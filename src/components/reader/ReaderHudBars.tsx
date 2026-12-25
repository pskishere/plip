import React, { useRef, type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { chapterTitle } from '../../lib/utils/chapterTitles';
import { FloatingPlayerSlot } from '../audiobook/FloatingPlayerContext';
import {
  ChevronLeft,
  ChevronRight,
  Headphones,
  Highlighter,
  List,
  Sparkles,
  Type,
} from '../icons/IconfontIcons';
import type { BookMeta } from '../../types/book';
import type {
  ReaderToolbarContext,
  ReaderToolbarContribution,
  SlotIconComponent,
} from '../../core/plugins/hostSlots';

export interface DockButtonItem {
  id: string;
  label: string;
  icon: SlotIconComponent;
  badge?: number;
  active: boolean;
  onClick: () => void;
}

export interface MobileToolAction {
  id: string;
  label: string;
  icon: SlotIconComponent;
  accent?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export function buildMobileToolActions({
  notesEnabled,
  canUseAi,
  pdfOriginalOpen,
  hasOriginalPdfText,
  pluginItems,
  toolbarContext,
  onOpenToc,
  onOpenNotes,
  onOpenAppearance,
  onListen,
  onOpenAi,
}: {
  notesEnabled: boolean;
  canUseAi: boolean;
  pdfOriginalOpen: boolean;
  hasOriginalPdfText: boolean;
  pluginItems: readonly ReaderToolbarContribution[];
  toolbarContext: ReaderToolbarContext;
  onOpenToc: () => void;
  onOpenNotes: () => void;
  onOpenAppearance: () => void;
  onListen: () => void;
  onOpenAi: () => void;
}): MobileToolAction[] {
  const actions: MobileToolAction[] = [
    { id: 'toc', label: translate('目录'), icon: List, onClick: onOpenToc },
  ];
  if (notesEnabled) {
    actions.push({ id: 'notes', label: translate('笔记'), icon: Highlighter, onClick: onOpenNotes });
  }
  actions.push(
    { id: 'appearance', label: translate('排版'), icon: Type, onClick: onOpenAppearance },
    {
      id: 'tts',
      label: translate('听书'),
      icon: Headphones,
      accent: true,
      disabled: pdfOriginalOpen && !hasOriginalPdfText,
      onClick: onListen,
    },
  );
  if (canUseAi) {
    actions.push({ id: 'ai', label: translate('AI 问书'), icon: Sparkles, onClick: onOpenAi });
  }
  for (const item of pluginItems) {
    actions.push({
      id: `plugin:${item.id}`,
      label: typeof item.label === 'function' ? item.label() : item.label,
      icon: item.icon,
      onClick: () => item.onSelect(toolbarContext),
    });
  }
  return actions;
}

export const PagedEdgeArrows = React.memo(function PagedEdgeArrows({
  comicRtl,
  isComic,
  atNavStart,
  atNavEnd,
  onNext,
  onPrev,
}: {
  comicRtl: boolean;
  isComic: boolean;
  atNavStart: boolean;
  atNavEnd: boolean;
  onNext: () => void;
  onPrev: () => void;
}) {
  return (
    <>
      <button
        onClick={() => (comicRtl ? onNext() : onPrev())}
        title={translate(comicRtl ? '下一页' : '上一页')}
        disabled={isComic && (comicRtl ? atNavEnd : atNavStart)}
        className="hidden pointer-fine:lg:flex absolute left-[max(0.625rem,env(safe-area-inset-left,0px))] lg:left-[max(0.75rem,env(safe-area-inset-left,0px))] top-1/2 z-30 -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)]/80 text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
      >
        <ChevronLeft className="h-5 w-5" />
      </button>
      <button
        onClick={() => (comicRtl ? onPrev() : onNext())}
        title={translate(comicRtl ? '上一页' : '下一页')}
        disabled={isComic && (comicRtl ? atNavStart : atNavEnd)}
        className="hidden pointer-fine:lg:flex absolute right-[max(3.5rem,calc(env(safe-area-inset-right,0px)+3.5rem))] lg:right-[max(3.75rem,calc(env(safe-area-inset-right,0px)+3.75rem))] top-1/2 z-30 -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)]/80 text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
      >
        <ChevronRight className="h-5 w-5" />
      </button>
    </>
  );
});

export const ReaderDesktopDock = React.memo(function ReaderDesktopDock({
  buttons,
  visible,
}: {
  buttons: readonly DockButtonItem[];
  visible: boolean;
}) {
  return (
    <nav
      aria-label={translate('阅读工具栏')}
      className={`hidden pointer-fine:md:flex absolute right-[max(0.75rem,env(safe-area-inset-right,0px))] lg:right-[max(1rem,env(safe-area-inset-right,0px))] top-1/2 z-30 -translate-y-1/2 flex-col items-center plip-dock transition-opacity duration-200 ${
        visible ? 'opacity-100' : 'opacity-25 hover:opacity-100'
      }`}
    >
      {buttons.map((btn) => {
        const Icon = btn.icon;
        return (
          <button
            key={btn.id}
            onClick={btn.onClick}
            aria-label={btn.label}
            className={`plip-dock-btn group relative flex items-center justify-center rounded-full transition hover:scale-105 cursor-pointer ${
              btn.active
                ? 'bg-[var(--plip-accent)] text-white'
                : 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)]'
            } ${visible ? 'shadow-[var(--plip-shadow)]' : ''}`}
          >
            <Icon className="size-[18px]" />
            {btn.badge !== undefined && !btn.active && (
              <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--plip-accent)] px-1 text-[9px] font-bold text-white">
                {btn.badge > 99 ? '99+' : btn.badge}
              </span>
            )}
            <span className="pointer-events-none absolute right-11 whitespace-nowrap rounded-lg bg-[var(--plip-popover-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--plip-popover-text)] opacity-0 translate-x-1 shadow-lg transition-[opacity,transform] duration-150 group-hover:opacity-100 group-hover:translate-x-0">
              {btn.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
});

export interface ReaderBottomHudProps {
  desktopBottomHudRef: RefObject<HTMLDivElement | null>;
  mobileBottomHudRef: RefObject<HTMLDivElement | null>;
  desktopChapterScrubbingRef: RefObject<boolean>;
  mobileChapterScrubbingRef: RefObject<boolean>;
  showHud: boolean;
  showBottomHud: boolean;
  hasMiniPlayer: boolean;
  fullHeightComic: boolean;
  isDuoRightRail: boolean;
  pdfOriginalOpen: boolean;
  isPageNavigation: boolean;
  navIndex: number;
  navCount: number;
  navPreview: number;
  pageLabel: string;
  atNavStart: boolean;
  atNavEnd: boolean;
  scrubPreviewChapter: number | null;
  toc: BookMeta['toc'];
  totalChapters: number;
  mobileActions: readonly MobileToolAction[];
  onSetScrubPreview: (next: number | null) => void;
  onSetNavIndex: (next: number, recordUndo?: boolean) => void;
  onStepNav: (step: number) => void;
}

export const ReaderBottomHud = React.memo(function ReaderBottomHud({
  desktopBottomHudRef,
  mobileBottomHudRef,
  desktopChapterScrubbingRef,
  mobileChapterScrubbingRef,
  showHud,
  showBottomHud,
  hasMiniPlayer,
  fullHeightComic,
  isDuoRightRail,
  pdfOriginalOpen,
  isPageNavigation,
  navIndex,
  navCount,
  navPreview,
  pageLabel,
  atNavStart,
  atNavEnd,
  scrubPreviewChapter,
  toc,
  totalChapters,
  mobileActions,
  onSetScrubPreview,
  onSetNavIndex,
  onStepNav,
}: ReaderBottomHudProps) {
  const showScrubber = navCount > 1 || (isPageNavigation && navCount === 1);
  const lastScrubHapticRef = useRef(0);
  const triggerScrubTick = () => {
    const now = performance.now();
    if (now - lastScrubHapticRef.current >= 38) {
      lastScrubHapticRef.current = now;
      triggerHaptic('selection');
    }
  };

  return (
    <>
      {/* Desktop floating bottom HUD: chapter/page scrubber + floating audiobook player */}
      {(showScrubber || hasMiniPlayer) && (
        <div
          ref={desktopBottomHudRef}
          inert={!showBottomHud}
          aria-hidden={showBottomHud ? undefined : true}
          className={`plip-reader-chrome plip-reader-chrome-bottom pointer-events-none absolute inset-x-0 bottom-0 z-30 hidden pointer-fine:md:flex flex-col items-center gap-3 pl-[max(24px,env(safe-area-inset-left,0px))] pr-[max(24px,env(safe-area-inset-right,0px))] pb-[max(16px,var(--plip-safe-bottom))] ${
            showBottomHud ? 'translate-y-0 opacity-100' : 'translate-y-5 opacity-0 [&_*]:!pointer-events-none'
          }`}
        >
          {showScrubber && (
            <div
              className={`${
                showBottomHud ? 'pointer-events-auto' : 'pointer-events-none'
              } relative z-30 flex w-full max-w-xl items-center gap-3 rounded-full bg-[var(--plip-surface)]/92 px-5 py-2.5 text-[11px] text-[var(--plip-ink-muted)] shadow-[0_10px_28px_rgba(15,23,42,0.12)] backdrop-blur-md`}
            >
              <button
                onClick={() => onStepNav(-1)}
                disabled={atNavStart}
                className="shrink-0 hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
              >
                {translate(isPageNavigation ? '上一页' : '上一章')}
              </button>
              <div className="relative flex-1 flex items-center">
                {scrubPreviewChapter !== null && (
                  <div className="absolute -top-10 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-[var(--plip-popover-bg)] px-3 py-1 text-[11px] text-[var(--plip-popover-text)] shadow-lg">
                    {isPageNavigation
                      ? pageLabel
                      : `${toc[scrubPreviewChapter]?.title ?? chapterTitle(scrubPreviewChapter)}（${scrubPreviewChapter + 1}/${totalChapters}）`}
                  </div>
                )}
                <input
                  type="range"
                  aria-label={isPageNavigation ? pageLabel : translate('章节')}
                  min={0}
                  max={Math.max(0, navCount - 1)}
                  disabled={navCount <= 1}
                  value={navPreview}
                  onPointerDown={() => {
                    desktopChapterScrubbingRef.current = true;
                  }}
                  onChange={(e) => {
                    const next = e.currentTarget.valueAsNumber;
                    if (desktopChapterScrubbingRef.current) onSetScrubPreview(next);
                    else if (next !== navIndex) onSetNavIndex(next, true);
                  }}
                  onPointerUp={(e) => {
                    desktopChapterScrubbingRef.current = false;
                    const next = e.currentTarget.valueAsNumber;
                    onSetScrubPreview(null);
                    if (next !== navIndex) onSetNavIndex(next, true);
                  }}
                  onPointerCancel={() => {
                    desktopChapterScrubbingRef.current = false;
                    onSetScrubPreview(null);
                  }}
                  className="w-full accent-[var(--plip-accent)] cursor-pointer h-1"
                />
              </div>
              <button
                onClick={() => onStepNav(1)}
                disabled={atNavEnd}
                className="shrink-0 hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
              >
                {translate(isPageNavigation ? '下一页' : '下一章')}
              </button>
            </div>
          )}
          <FloatingPlayerSlot />
        </div>
      )}

      {/* Touch & mobile reader controls overlay the page so toggling them never repaginates */}
      <div
        ref={mobileBottomHudRef}
        inert={!showHud}
        aria-hidden={showHud ? undefined : true}
        className={`plip-reader-chrome plip-reader-chrome-bottom pointer-events-none absolute inset-x-0 bottom-0 z-30 flex pointer-fine:md:hidden flex-col items-center gap-3 pl-[max(14px,env(safe-area-inset-left,0px))] pr-[max(14px,env(safe-area-inset-right,0px))] ${
          fullHeightComic
            ? 'pb-[max(10px,var(--plip-safe-bottom))]'
            : 'pb-[max(10px,calc(env(safe-area-inset-bottom,0px)-6px),var(--plip-android-safe-bottom,0px))]'
        } ${
          showHud ? 'translate-y-0 opacity-100' : 'translate-y-6 opacity-0 [&_*]:!pointer-events-none'
        }`}
      >
        <FloatingPlayerSlot />
        {showScrubber && scrubPreviewChapter !== null && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none max-w-[min(22rem,calc(100vw-2rem))] truncate rounded-full bg-[var(--plip-popover-bg)]/94 px-3.5 py-1.5 text-[11.5px] font-medium text-[var(--plip-popover-text)] shadow-xl backdrop-blur-md"
          >
            {isPageNavigation
              ? pageLabel
              : `${toc[scrubPreviewChapter]?.title ?? chapterTitle(scrubPreviewChapter)}（${scrubPreviewChapter + 1}/${totalChapters}）`}
          </div>
        )}
        <nav
          aria-label={translate('移动端阅读工具栏')}
          className={`${showHud ? 'pointer-events-auto' : 'pointer-events-none'} ${
            isDuoRightRail && !showScrubber ? 'hidden' : ''
          } plip-reader-toolbar relative z-30 w-full max-w-[430px] md:max-w-[520px] rounded-2xl backdrop-blur-md backdrop-saturate-150`}
        >
          {showScrubber && (
            <div
              className={`relative grid grid-cols-[minmax(3.25rem,1fr)_minmax(0,3.6fr)_minmax(3.25rem,1fr)] items-center gap-x-3 px-3 text-[11px] font-medium text-[var(--plip-ink-soft)] ${
                isDuoRightRail
                  ? 'py-1'
                  : 'after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-[var(--plip-border)]/70'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  onStepNav(-1);
                }}
                disabled={atNavStart}
                className="flex min-h-9 items-center justify-center gap-1 rounded-xl leading-tight enabled:cursor-pointer enabled:hover:text-[var(--plip-accent)] disabled:opacity-40"
              >
                <ChevronLeft aria-hidden="true" className="size-3 shrink-0" />
                <span>{translate(isPageNavigation ? '上一页' : '上一章')}</span>
              </button>
              <div className="relative flex min-w-0 flex-col items-center">
                {pdfOriginalOpen && <span className="text-[10px] leading-tight tabular-nums">{pageLabel}</span>}
                <input
                  type="range"
                  aria-label={isPageNavigation ? pageLabel : translate('章节')}
                  aria-valuetext={isPageNavigation ? pageLabel : undefined}
                  min={0}
                  max={navCount - 1}
                  disabled={navCount <= 1}
                  value={navPreview}
                  style={{ '--plip-chapter-fraction': `${(100 * navPreview) / Math.max(1, navCount - 1)}%` } as React.CSSProperties}
                  onPointerDown={() => {
                    mobileChapterScrubbingRef.current = true;
                  }}
                  onChange={(event) => {
                    const next = event.currentTarget.valueAsNumber;
                    triggerScrubTick();
                    if (mobileChapterScrubbingRef.current) onSetScrubPreview(next);
                    else if (next !== navIndex) onSetNavIndex(next, true);
                  }}
                  onPointerUp={(event) => {
                    mobileChapterScrubbingRef.current = false;
                    const next = event.currentTarget.valueAsNumber;
                    onSetScrubPreview(null);
                    if (next !== navIndex) {
                      triggerHaptic('light');
                      onSetNavIndex(next, true);
                    }
                  }}
                  onPointerCancel={() => {
                    mobileChapterScrubbingRef.current = false;
                    onSetScrubPreview(null);
                  }}
                  className="plip-mobile-chapter-range min-w-0"
                />
              </div>
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  onStepNav(1);
                }}
                disabled={atNavEnd}
                className="flex min-h-9 items-center justify-center gap-1 rounded-xl leading-tight enabled:cursor-pointer enabled:hover:text-[var(--plip-accent)] disabled:opacity-40"
              >
                <span>{translate(isPageNavigation ? '下一页' : '下一章')}</span>
                <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
              </button>
            </div>
          )}
          {!isDuoRightRail && (
            <div
              style={{ gridTemplateColumns: `repeat(${mobileActions.length}, minmax(0, 1fr))` }}
              className="plip-reader-tool-actions grid px-1 pb-0.5 text-[10px] font-medium text-[var(--plip-ink-soft)]"
            >
              {mobileActions.map((action) => {
                const Icon = action.icon;
                return (
                  <button
                    key={action.id}
                    onClick={() => {
                      triggerHaptic('selection');
                      action.onClick();
                    }}
                    disabled={action.disabled}
                    className={`flex flex-col items-center gap-1 rounded-[16px] py-1.5 transition ${
                      action.accent
                        ? 'text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] enabled:active:scale-95 disabled:opacity-40'
                        : 'cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95'
                    }`}
                  >
                    <Icon className="size-5" />
                    <span className="truncate max-w-full">{action.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </nav>
      </div>

      {/* iPhone Duo: vertical floating reader tool rail in the dedicated right-side column */}
      {isDuoRightRail && (
        <div
          inert={!showHud}
          aria-hidden={showHud ? undefined : true}
          className={`plip-reader-chrome pointer-events-none absolute right-0 top-[184px] bottom-[max(20px,env(safe-area-inset-bottom,0px))] z-30 flex w-[env(safe-area-inset-right,84px)] flex-col items-center justify-center transition-[transform,opacity] duration-200 ${
            showHud ? 'translate-x-0 opacity-100' : 'translate-x-4 opacity-0 [&_*]:!pointer-events-none'
          }`}
        >
          <nav
            aria-label={translate('移动端阅读工具栏')}
            className={`${
              showHud ? 'pointer-events-auto' : 'pointer-events-none'
            } plip-reader-toolbar plip-reader-tool-actions flex w-[62px] flex-col items-center gap-1 rounded-[26px] p-1 text-[10px] font-medium text-[var(--plip-ink-soft)] backdrop-blur-md backdrop-saturate-150`}
          >
            {mobileActions.map((action) => {
              const Icon = action.icon;
              return (
                <button
                  key={action.id}
                  onClick={() => {
                    triggerHaptic('selection');
                    action.onClick();
                  }}
                  disabled={action.disabled}
                  className={`flex h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[18px] transition ${
                    action.accent
                      ? 'text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] enabled:active:scale-95 disabled:opacity-40'
                      : 'cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95'
                  }`}
                >
                  <Icon className="size-[18px]" />
                  <span className="truncate max-w-full px-1">{action.label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      )}
    </>
  );
});
