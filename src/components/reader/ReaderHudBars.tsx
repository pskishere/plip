import React, { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { FloatingPlayerSlot } from '../audiobook/FloatingPlayerContext';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
import { MobileVideoPlaybackDock } from './MobileVideoPlaybackDock';
import type { MediaPlaybackController } from '../../hooks/useMediaPlayback';
import {
  Bot,
  ChevronLeft,
  ChevronRight,
  Headphones,
  Highlighter,
  List,
  MoreHorizontal,
  Type,
} from '../icons/IconfontIcons';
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
  disableListening = false,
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
  disableListening?: boolean;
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
  actions.push({ id: 'appearance', label: translate('排版'), icon: Type, onClick: onOpenAppearance });
  if (!disableListening) {
    actions.push({
      id: 'tts',
      label: translate('听书'),
      icon: Headphones,
      accent: true,
      disabled: pdfOriginalOpen && !hasOriginalPdfText,
      onClick: onListen,
    });
  }
  if (canUseAi) {
    actions.push({ id: 'ai', label: translate('AI 问书'), icon: Bot, onClick: onOpenAi });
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
        type="button"
        onClick={() => (comicRtl ? onNext() : onPrev())}
        title={translate(comicRtl ? '下一页' : '上一页')}
        aria-label={translate(comicRtl ? '下一页' : '上一页')}
        disabled={isComic && (comicRtl ? atNavEnd : atNavStart)}
        className="hidden pointer-fine:lg:flex absolute left-[max(0.625rem,env(safe-area-inset-left,0px))] lg:left-[max(0.75rem,env(safe-area-inset-left,0px))] top-1/2 z-[var(--plip-z-hud)] -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition duration-300 hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
      >
        <ChevronLeft className="h-5 w-5" />
      </button>
      <button
        type="button"
        onClick={() => (comicRtl ? onPrev() : onNext())}
        title={translate(comicRtl ? '上一页' : '下一页')}
        aria-label={translate(comicRtl ? '上一页' : '下一页')}
        disabled={isComic && (comicRtl ? atNavStart : atNavEnd)}
        className="hidden pointer-fine:lg:flex absolute right-[max(3.5rem,calc(env(safe-area-inset-right,0px)+3.5rem))] lg:right-[max(3.75rem,calc(env(safe-area-inset-right,0px)+3.75rem))] top-1/2 z-[var(--plip-z-hud)] -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition duration-300 hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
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
      className={`hidden pointer-fine:md:flex absolute right-[max(0.75rem,env(safe-area-inset-right,0px))] lg:right-[max(1rem,env(safe-area-inset-right,0px))] top-1/2 z-[var(--plip-z-hud)] -translate-y-1/2 flex-col items-center plip-dock transition-opacity duration-300 ease-out ${
        visible ? 'opacity-100' : 'opacity-25 hover:opacity-100'
      }`}
    >
      {buttons.map((btn) => {
        const Icon = btn.icon;
        return (
          <button
            key={btn.id}
            type="button"
            onClick={btn.onClick}
            aria-label={btn.label}
            className={`plip-dock-btn group relative flex items-center justify-center rounded-full transition hover:scale-105 cursor-pointer ${
              btn.active
                ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[0_2px_8px_-1px_color-mix(in_srgb,var(--plip-accent)_38%,transparent)] [[data-eink=on]_&]:shadow-none'
                : `bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)] ${visible ? 'shadow-[var(--plip-shadow)]' : 'shadow-[var(--plip-elev-ctrl)]'}`
            }`}
          >
            <Icon />
            {btn.badge !== undefined && !btn.active && (
              <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--plip-accent)] px-1 text-[10.5px] font-semibold tabular-nums text-[var(--plip-on-accent)]">
                {btn.badge > 99 ? '99+' : btn.badge}
              </span>
            )}
            <span className="pointer-events-none absolute right-[calc(100%+6px)] whitespace-nowrap rounded-lg bg-[var(--plip-popover-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--plip-popover-text)] opacity-0 translate-x-1 shadow-[var(--plip-popover-shadow)] transition-[opacity,translate] duration-250 ease-out group-hover:opacity-100 group-hover:translate-x-0 group-focus-visible:opacity-100 group-focus-visible:translate-x-0">
              {btn.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
});

function NavScrubberRange({
  ariaLabel,
  ariaValueText,
  navIndex,
  navCount,
  navPreview,
  withHaptics = false,
  onSetScrubPreview,
  onSetNavIndex,
  onScrubTick,
}: {
  ariaLabel: string;
  ariaValueText?: string;
  navIndex: number;
  navCount: number;
  navPreview: number;
  withHaptics?: boolean;
  onSetScrubPreview: (next: number | null) => void;
  onSetNavIndex: (next: number, recordUndo?: boolean) => void;
  onScrubTick?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const scrubbingRef = useRef(false);
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  const latestNavIndexRef = useRef(navIndex);
  const onSetScrubPreviewRef = useRef(onSetScrubPreview);
  const onSetNavIndexRef = useRef(onSetNavIndex);
  latestNavIndexRef.current = navIndex;
  onSetScrubPreviewRef.current = onSetScrubPreview;
  onSetNavIndexRef.current = onSetNavIndex;

  const finishScrub = useCallback(
    (commit: boolean, explicitValue?: number) => {
      if (!scrubbingRef.current) return;
      scrubbingRef.current = false;
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
      onSetScrubPreviewRef.current(null);
      if (!commit) return;
      const next = explicitValue ?? inputRef.current?.valueAsNumber;
      if (typeof next === 'number' && !Number.isNaN(next) && next !== latestNavIndexRef.current) {
        if (withHaptics) triggerHaptic('light');
        onSetNavIndexRef.current(next, true);
      }
    },
    [withHaptics],
  );

  useEffect(() => {
    return () => {
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
      if (scrubbingRef.current) {
        scrubbingRef.current = false;
        onSetScrubPreviewRef.current(null);
      }
    };
  }, []);

  const beginScrub = (event: React.PointerEvent<HTMLInputElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    scrubbingRef.current = true;
    cleanupListenersRef.current?.();
    const onWindowPointerUp = () => finishScrub(true);
    const onWindowCancel = () => finishScrub(false);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowCancel);
    window.addEventListener('blur', onWindowCancel);
    cleanupListenersRef.current = () => {
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowCancel);
      window.removeEventListener('blur', onWindowCancel);
    };
  };

  const maxIndex = Math.max(0, navCount - 1);
  const fraction = maxIndex > 0 ? (100 * navPreview) / maxIndex : 0;

  return (
    <input
      ref={inputRef}
      type="range"
      aria-label={ariaLabel}
      aria-valuetext={ariaValueText}
      min={0}
      max={maxIndex}
      disabled={navCount <= 1}
      value={navPreview}
      style={{ '--plip-chapter-fraction': `${fraction}%` } as React.CSSProperties}
      onPointerDown={beginScrub}
      onChange={(event) => {
        const next = event.currentTarget.valueAsNumber;
        onScrubTick?.();
        if (scrubbingRef.current) onSetScrubPreview(next);
        else if (next !== navIndex) onSetNavIndex(next, true);
      }}
      onPointerUp={(event) => finishScrub(true, event.currentTarget.valueAsNumber)}
      onPointerCancel={() => finishScrub(false)}
      className="plip-mobile-chapter-range min-w-0"
    />
  );
}

export interface ReaderBottomHudProps {
  desktopBottomHudRef: RefObject<HTMLDivElement | null>;
  mobileBottomHudRef: RefObject<HTMLDivElement | null>;
  showHud: boolean;
  showBottomHud: boolean;
  hasMiniPlayer: boolean;
  fullHeightComic: boolean;
  isDuoRightRail: boolean;
  isPageNavigation: boolean;
  navIndex: number;
  navCount: number;
  navPreview: number;
  pageLabel: string;
  atNavStart: boolean;
  atNavEnd: boolean;
  scrubPreviewChapter: number | null;
  mobileActions: readonly MobileToolAction[];
  mobileVideoControl?: {
    controller: MediaPlaybackController;
    miniMode: boolean;
    onToggleMiniMode: () => void;
  } | null;
  onSetScrubPreview: (next: number | null) => void;
  onSetNavIndex: (next: number, recordUndo?: boolean) => void;
  onStepNav: (step: number) => void;
}

export const ReaderBottomHud = React.memo(function ReaderBottomHud({
  desktopBottomHudRef,
  mobileBottomHudRef,
  showHud,
  showBottomHud,
  hasMiniPlayer,
  fullHeightComic,
  isDuoRightRail,
  isPageNavigation,
  navIndex,
  navCount,
  navPreview,
  pageLabel,
  atNavStart,
  atNavEnd,
  scrubPreviewChapter,
  mobileActions,
  mobileVideoControl,
  onSetScrubPreview,
  onSetNavIndex,
  onStepNav,
}: ReaderBottomHudProps) {
  // Only show the bottom scrubber for page-based media (original PDF & comics)
  // where pages are uniform and continuous; ebooks rely on TOC and the running footer.
  const showPageScrubber = isPageNavigation && navCount > 1;
  const showMobilePageScrubber = showPageScrubber && !mobileVideoControl;
  const isSingleRowMobileDock = !showMobilePageScrubber && !mobileVideoControl;
  const isDuoScrubberOnly = isDuoRightRail && showMobilePageScrubber && !mobileVideoControl;
  const lastScrubHapticRef = useRef(0);
  const triggerScrubTick = () => {
    const now = performance.now();
    if (now - lastScrubHapticRef.current >= 38) {
      lastScrubHapticRef.current = now;
      triggerHaptic('selection');
    }
  };
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const moreMenuPanelRef = useRef<HTMLDivElement>(null);
  const moreMenuTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!showHud) setMoreActionsOpen(false);
  }, [showHud]);

  useOutsideDismiss({
    open: moreActionsOpen,
    onDismiss: () => setMoreActionsOpen(false),
    isInside: (target) =>
      Boolean(moreMenuPanelRef.current?.contains(target) || moreMenuTriggerRef.current?.contains(target)),
  });

  const hasOverflowActions = mobileActions.length > 5;
  const primaryMobileActions = hasOverflowActions ? mobileActions.slice(0, 4) : mobileActions;
  const overflowMobileActions = hasOverflowActions ? mobileActions.slice(4) : [];
  const visibleMobileActionCount = hasOverflowActions ? 5 : mobileActions.length;

  return (
    <>
      {/* Desktop floating bottom HUD: page scrubber (PDF/comic) + floating audiobook player */}
      {(showPageScrubber || hasMiniPlayer) && (
        <div
          ref={desktopBottomHudRef}
          inert={!showBottomHud}
          aria-hidden={showBottomHud ? undefined : true}
          className={`plip-reader-chrome plip-reader-chrome-bottom pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-hud)] hidden pointer-fine:md:flex flex-col items-center gap-3 pl-[max(24px,env(safe-area-inset-left,0px))] pr-[max(24px,env(safe-area-inset-right,0px))] pb-[max(16px,var(--plip-safe-bottom))] ${
            showBottomHud ? 'translate-none opacity-100' : 'translate-y-5 opacity-0 [&_*]:!pointer-events-none'
          }`}
        >
          {showPageScrubber && (
            <div
              className={`${
                showBottomHud ? 'pointer-events-auto' : 'pointer-events-none'
              } plip-reader-toolbar relative z-[var(--plip-z-hud)] flex w-full max-w-xl items-center gap-2 rounded-full px-3 py-1.5 text-[11px] text-[var(--plip-ink-muted)]`}
            >
              <button
                type="button"
                onClick={() => onStepNav(-1)}
                disabled={atNavStart}
                className="inline-flex h-7 shrink-0 items-center rounded-full px-2.5 leading-none transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] disabled:opacity-35"
              >
                {translate('上一页')}
              </button>
              <div className="relative flex flex-1 items-center">
                {scrubPreviewChapter !== null && (
                  <div className="absolute -top-10 left-1/2 -translate-x-1/2 max-w-[min(22rem,calc(100vw-4rem))] truncate whitespace-nowrap rounded-full bg-[var(--plip-popover-bg)] px-3 py-1 text-[11px] tabular-nums text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)]">
                    {pageLabel}
                  </div>
                )}
                <NavScrubberRange
                  ariaLabel={pageLabel}
                  ariaValueText={pageLabel}
                  navIndex={navIndex}
                  navCount={navCount}
                  navPreview={navPreview}
                  onSetScrubPreview={onSetScrubPreview}
                  onSetNavIndex={onSetNavIndex}
                />
              </div>
              <span className="shrink-0 px-1 text-[11px] leading-none tabular-nums text-[var(--plip-ink-soft)] select-none">
                {navPreview + 1} / {navCount}
              </span>
              <button
                type="button"
                onClick={() => onStepNav(1)}
                disabled={atNavEnd}
                className="inline-flex h-7 shrink-0 items-center rounded-full px-2.5 leading-none transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] disabled:opacity-35"
              >
                {translate('下一页')}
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
        className={`plip-reader-chrome plip-reader-chrome-bottom pointer-events-none absolute inset-x-0 bottom-0 z-[var(--plip-z-hud)] flex pointer-fine:md:hidden flex-col items-center gap-3 pl-[max(14px,env(safe-area-inset-left,0px))] pr-[max(14px,env(safe-area-inset-right,0px))] ${
          fullHeightComic
            ? 'pb-[max(10px,var(--plip-safe-bottom))]'
            : 'pb-[max(10px,calc(env(safe-area-inset-bottom,0px)-6px),var(--plip-android-safe-bottom,0px))]'
        } ${
          showHud ? 'translate-none opacity-100' : 'translate-y-6 opacity-0 [&_*]:!pointer-events-none'
        }`}
      >
        <FloatingPlayerSlot />
        {showMobilePageScrubber && scrubPreviewChapter !== null && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none max-w-[min(22rem,calc(100vw-2rem))] truncate rounded-full bg-[var(--plip-popover-bg)] px-3.5 py-1.5 text-[11.5px] font-medium tabular-nums text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)]"
          >
            {pageLabel}
          </div>
        )}
        <nav
          aria-label={translate('移动端阅读工具栏')}
          className={`${showHud ? 'pointer-events-auto' : 'pointer-events-none'} ${
            isDuoRightRail && !showMobilePageScrubber && !mobileVideoControl ? 'hidden' : ''
          } ${
            isSingleRowMobileDock
              ? 'max-w-[430px] md:max-w-[460px] rounded-[26px]'
              : isDuoScrubberOnly
                ? 'max-w-[430px] md:max-w-[460px] rounded-full'
                : 'max-w-[430px] md:max-w-[460px] rounded-2xl'
          } plip-reader-toolbar relative z-[var(--plip-z-hud)] w-full`}
        >
          {mobileVideoControl && (
            <MobileVideoPlaybackDock
              controller={mobileVideoControl.controller}
              miniMode={mobileVideoControl.miniMode}
              onToggleMiniMode={mobileVideoControl.onToggleMiniMode}
              hasToolsBelow={!isDuoRightRail}
            />
          )}
          {showMobilePageScrubber && (
            <div
              className="relative flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-[var(--plip-ink-soft)]"
            >
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  onStepNav(-1);
                }}
                disabled={atNavStart}
                aria-label={translate('上一页')}
                title={translate('上一页')}
                className="plip-nav-hit relative flex size-7 shrink-0 items-center justify-center rounded-full transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-accent)] disabled:opacity-35"
              >
                <ChevronLeft aria-hidden="true" className="size-3.5" />
              </button>
              <div className="relative flex min-w-0 flex-1 items-center px-1">
                <NavScrubberRange
                  ariaLabel={pageLabel}
                  ariaValueText={pageLabel}
                  navIndex={navIndex}
                  navCount={navCount}
                  navPreview={navPreview}
                  withHaptics
                  onSetScrubPreview={onSetScrubPreview}
                  onSetNavIndex={onSetNavIndex}
                  onScrubTick={triggerScrubTick}
                />
              </div>
              <span className="shrink-0 px-1 text-[11px] leading-none tabular-nums text-[var(--plip-ink-soft)] select-none">
                {navPreview + 1} / {navCount}
              </span>
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  onStepNav(1);
                }}
                disabled={atNavEnd}
                aria-label={translate('下一页')}
                title={translate('下一页')}
                className="plip-nav-hit relative flex size-7 shrink-0 items-center justify-center rounded-full transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-accent)] disabled:opacity-35"
              >
                <ChevronRight aria-hidden="true" className="size-3.5" />
              </button>
            </div>
          )}
          {!isDuoRightRail && (
            <div className="relative">
              {moreActionsOpen && overflowMobileActions.length > 0 && (
                <div
                  ref={moreMenuPanelRef}
                  role="menu"
                  aria-label={translate('更多')}
                  className="plip-menu absolute right-1.5 bottom-[calc(100%+10px)] z-[var(--plip-z-popover)] min-w-[164px]"
                >
                  {overflowMobileActions.map((action) => {
                    const Icon = action.icon;
                    return (
                      <button
                        key={action.id}
                        type="button"
                        role="menuitem"
                        disabled={action.disabled}
                        onClick={() => {
                          triggerHaptic('selection');
                          setMoreActionsOpen(false);
                          action.onClick();
                        }}
                        className="plip-menu-item disabled:opacity-35"
                      >
                        <span className="plip-menu-slot" aria-hidden="true">
                          <Icon className="size-4 shrink-0" />
                        </span>
                        <span className="truncate">{action.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <div
                style={{ gridTemplateColumns: `repeat(${visibleMobileActionCount}, minmax(0, 1fr))` }}
                className="plip-reader-tool-actions grid gap-1 p-1.5 text-[11px] font-medium text-[var(--plip-ink-soft)]"
              >
                {primaryMobileActions.map((action) => {
                  const Icon = action.icon;
                  return (
                    <button
                      key={action.id}
                      type="button"
                      onClick={() => {
                        triggerHaptic('selection');
                        setMoreActionsOpen(false);
                        action.onClick();
                      }}
                      disabled={action.disabled}
                      className={`flex flex-col items-center justify-center gap-1 py-1.5 transition ${
                        isSingleRowMobileDock ? 'rounded-[20px]' : 'rounded-[11px]'
                      } ${
                        action.accent
                          ? 'text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] enabled:active:scale-95 disabled:opacity-35'
                          : 'enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-accent)] active:scale-95 disabled:opacity-35'
                      }`}
                    >
                      <Icon className="size-[18px] shrink-0" />
                      <span className="max-w-full truncate leading-none">{action.label}</span>
                    </button>
                  );
                })}
                {hasOverflowActions && (
                  <button
                    ref={moreMenuTriggerRef}
                    type="button"
                    aria-expanded={moreActionsOpen}
                    aria-haspopup="menu"
                    onClick={() => {
                      triggerHaptic('selection');
                      setMoreActionsOpen((open) => !open);
                    }}
                    className={`flex flex-col items-center justify-center gap-1 py-1.5 transition cursor-pointer ${
                      isSingleRowMobileDock ? 'rounded-[20px]' : 'rounded-[11px]'
                    } ${
                      moreActionsOpen
                        ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                        : 'hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95'
                    }`}
                  >
                    <MoreHorizontal className="size-[18px] shrink-0" />
                    <span className="max-w-full truncate leading-none">{translate('更多')}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </nav>
      </div>

      {/* iPhone Duo: vertical floating reader tool rail in the dedicated right-side column */}
      {isDuoRightRail && (
        <div
          inert={!showHud}
          aria-hidden={showHud ? undefined : true}
          className={`plip-reader-chrome pointer-events-none absolute right-0 top-[184px] bottom-[max(20px,env(safe-area-inset-bottom,0px))] z-[var(--plip-z-hud)] flex w-[env(safe-area-inset-right,84px)] flex-col items-center justify-center ${
            showHud ? 'translate-x-0 opacity-100' : 'translate-x-4 opacity-0 [&_*]:!pointer-events-none'
          }`}
        >
          <nav
            aria-label={translate('移动端阅读工具栏')}
            className={`${
              showHud ? 'pointer-events-auto' : 'pointer-events-none'
            } plip-reader-toolbar flex w-[62px] flex-col items-center gap-1 rounded-[26px] p-1 text-[10.5px] font-medium text-[var(--plip-ink-soft)]`}
          >
            {mobileActions.map((action) => {
              const Icon = action.icon;
              return (
                <button
                  key={action.id}
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    action.onClick();
                  }}
                  disabled={action.disabled}
                  className={`flex h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[18px] transition ${
                    action.accent
                      ? 'text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] enabled:active:scale-95 disabled:opacity-40'
                      : 'cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 disabled:opacity-40'
                  }`}
                >
                  <Icon className="size-[18px] shrink-0" />
                  <span className="max-w-full truncate px-1">{action.label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      )}
    </>
  );
});
