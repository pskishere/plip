import { memo, useEffect, useRef, type ComponentType, type CSSProperties, type RefObject } from 'react';
import { List, LoaderCircle, Moon, Sun, Upload } from '../components/icons/IconfontIcons';
import { MotionPresence, PopoverPresence } from '../components/common/MotionPresence';
import { ModalDialog, ModalHeader } from '../components/common/ModalDialog';
import { PlipLogo } from '../components/common/PlipLogo';
import type { PluginGlyphProps } from '../components/common/PluginGlyph';
import type { HostOverlayContext, HostOverlayContribution } from '../core/plugins/hostSlots';
import { translate } from '../lib/i18n';
import { isIosDevice } from '../lib/iosKeyboard';
import { dampedRubberBand } from '../lib/gesturePhysics';
import { triggerHaptic } from '../lib/native/haptics';
import { scrollActiveViewToTop } from '../lib/native/mobileNative';
import { getOfficialWebsiteHref } from '../lib/web/siteLinks';
import type { AppTab, ImportFailure } from '../appRoutes';
import { registerMobileTabPillDriver } from './mobileTabSwipeBridge';

export interface AppNavItem {
  id: AppTab;
  label: string;
  icon: ComponentType<PluginGlyphProps>;
  badge?: number;
  dot?: boolean;
}

export function HostOverlayRenderer({
  overlay,
  context,
}: {
  overlay: HostOverlayContribution;
  context: HostOverlayContext;
}) {
  return overlay.render(context);
}

export const FrozenOverlay = memo(
  function FrozenOverlay({
    overlay,
    context,
  }: {
    active: boolean;
    overlay: HostOverlayContribution;
    context: HostOverlayContext;
  }) {
    return <HostOverlayRenderer overlay={overlay} context={context} />;
  },
  (prev, next) => !prev.active && !next.active && prev.overlay === next.overlay,
);

export const AppDesktopRail = memo(function AppDesktopRail({
  inTauri,
  isPwaStandalone,
  macOverlayTitlebar,
  navItems,
  activeTab,
  isDark,
  railNavRef,
  railIndicatorRef,
  onSelectTab,
  onToggleAppearance,
}: {
  inTauri: boolean;
  isPwaStandalone: boolean;
  macOverlayTitlebar: boolean;
  navItems: readonly AppNavItem[];
  activeTab: AppTab;
  isDark: boolean;
  railNavRef: RefObject<HTMLElement | null>;
  railIndicatorRef: RefObject<HTMLSpanElement | null>;
  onSelectTab: (tab: AppTab) => void;
  onToggleAppearance: () => void;
}) {
  return (
    <aside className="plip-workspace-rail plip-safe-top plip-no-scrollbar hidden shrink-0 flex-col overflow-y-auto sm:flex sm:w-[80px] lg:w-[178px]">
      <div
        data-tauri-drag-region
        className={macOverlayTitlebar ? 'h-0 pointer-fine:h-7 shrink-0' : 'h-0 shrink-0'}
      />

      <div
        data-tauri-drag-region="deep"
        className="plip-rail-brand flex items-center justify-center gap-1.5 px-2 pb-3.5 select-none lg:justify-start lg:px-3"
      >
        {!inTauri ? (
          (() => {
            const websiteHref = getOfficialWebsiteHref();
            const openInNewTab = isPwaStandalone || websiteHref.startsWith('http');
            return (
              <a
                href={websiteHref}
                target={openInNewTab ? '_blank' : undefined}
                rel={openInNewTab ? 'noopener noreferrer' : undefined}
                title={translate('访问 Plip 官网')}
                aria-label={translate('访问 Plip 官网')}
                className="flex items-center gap-1.5 rounded-lg transition-opacity hover:opacity-80 cursor-pointer"
              >
                <PlipLogo size={44} className="shrink-0 drop-shadow-xs" />
                <span className="hidden truncate text-[21px] leading-tight font-semibold tracking-[0.01em] lg:inline">
                  Plip
                </span>
              </a>
            );
          })()
        ) : (
          <>
            <PlipLogo size={44} className="shrink-0 drop-shadow-xs" />
            <span className="hidden truncate text-[21px] leading-tight font-semibold tracking-[0.01em] lg:inline">
              Plip
            </span>
          </>
        )}
      </div>

      <nav ref={railNavRef} className="plip-rail-nav relative flex flex-1 flex-col gap-1.5 lg:gap-1 px-2 lg:px-2.5">
        <span ref={railIndicatorRef} aria-hidden="true" className="plip-rail-indicator" />
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => onSelectTab(item.id)}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              className="plip-rail-item relative z-[1] flex w-full items-center justify-center rounded-lg px-1.5 py-2 text-[11.5px] leading-tight font-medium lg:justify-between lg:px-3 lg:py-1.5 lg:text-[13px]"
            >
              <span className="flex flex-col lg:flex-row items-center gap-1 lg:gap-2.5">
                <span className="relative inline-flex">
                  <Icon className="size-[21px] lg:size-[18px]" />
                  {item.dot && (
                    <span
                      aria-hidden="true"
                      className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-[var(--plip-accent)] ring-2 ring-[var(--plip-surface)] lg:hidden"
                    />
                  )}
                </span>
                <span>{item.label}</span>
              </span>
              {item.dot ? (
                <span
                  aria-label={translate('发现新版本')}
                  className="hidden size-2 shrink-0 rounded-full bg-[var(--plip-accent)] lg:inline-block"
                />
              ) : item.badge !== undefined ? (
                <span className={`hidden text-[11px] tabular-nums lg:inline ${active ? 'text-[var(--plip-ink-soft)]' : 'text-[var(--plip-ink-muted)]'}`}>
                  {item.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Minimal Single-Action Footer: Appearance Toggle Only */}
      <div className="plip-rail-footer p-2 pb-[max(8px,var(--plip-safe-bottom))] lg:px-2.5 lg:py-3">
        <button
          type="button"
          onClick={onToggleAppearance}
          aria-label={isDark ? translate('切换浅色外观') : translate('切换深色外观')}
          className="flex w-full items-center justify-center lg:justify-start gap-2 rounded-[var(--plip-control-radius-md)] px-2.5 py-1.5 text-xs font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] transition cursor-pointer"
        >
          {isDark ? <Sun className="size-[17px] lg:size-3.5 shrink-0" /> : <Moon className="size-[17px] lg:size-3.5 shrink-0" />}
          <span className="hidden lg:inline truncate">
            {isDark ? translate('浅色外观') : translate('深色外观')}
          </span>
        </button>
      </div>
    </aside>
  );
});

export const AppMobileNav = memo(function AppMobileNav({
  activeTab,
  mobileNavItems,
  drawerNavItems,
  mobileDialOpen,
  mobileDialRef,
  mobileDialTriggerRef,
  onSelectTab,
  onToggleMobileDial,
  onCloseMobileDial,
}: {
  activeTab: AppTab;
  mobileNavItems: readonly AppNavItem[];
  drawerNavItems: readonly AppNavItem[];
  mobileDialOpen: boolean;
  mobileDialRef: RefObject<HTMLDivElement | null>;
  mobileDialTriggerRef: RefObject<HTMLButtonElement | null>;
  onSelectTab: (tab: AppTab) => void;
  onToggleMobileDial: () => void;
  onCloseMobileDial: (restoreFocus?: boolean) => void;
}) {
  const mobileNavRef = useRef<HTMLElement>(null);
  const highlightRef = useRef<HTMLSpanElement>(null);
  const suppressClickUntilRef = useRef(0);
  const scrubRafRef = useRef(0);
  const pendingScrubFractionRef = useRef<number | null>(null);
  const mobileNavScrubRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    lastIdx: number;
    rectLeft: number;
    rectWidth: number;
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    lastIdx: -1,
    rectLeft: 0,
    rectWidth: 1,
  });

  const mobileActiveTab: AppTab = activeTab;
  const mobileTabIndex = mobileNavItems.findIndex((item) => item.id === mobileActiveTab);
  const mobileTabIndexRef = useRef(mobileTabIndex);
  mobileTabIndexRef.current = mobileTabIndex;
  const mobileTabCountRef = useRef(mobileNavItems.length);
  mobileTabCountRef.current = mobileNavItems.length;

  useEffect(() => {
    return registerMobileTabPillDriver((fractionalIndex, swiping) => {
      const nav = mobileNavRef.current;
      const pill = highlightRef.current;
      if (!nav || !pill || mobileTabIndexRef.current < 0) return;
      if (swiping && fractionalIndex !== null) {
        nav.dataset.scrubbing = '';
        pill.style.transform = `translate3d(calc(${fractionalIndex.toFixed(4)} * (100% + 2px)), 0, 0)`;
        nav.style.setProperty('--plip-tab-highlight-hidden', '0');
        return;
      }
      delete nav.dataset.scrubbing;
      const targetIdx =
        fractionalIndex !== null && fractionalIndex >= 0 && fractionalIndex < mobileTabCountRef.current
          ? Math.round(fractionalIndex)
          : mobileTabIndexRef.current;
      nav.style.setProperty('--plip-tab-index', String(Math.max(0, targetIdx)));
      pill.style.removeProperty('transform');
    });
  }, []);

  useEffect(() => () => {
    if (scrubRafRef.current) {
      window.cancelAnimationFrame(scrubRafRef.current);
      scrubRafRef.current = 0;
    }
  }, []);

  const mobileTabStyle = {
    '--plip-tab-count': mobileNavItems.length,
    '--plip-tab-index': mobileTabIndex,
    '--plip-tab-highlight-hidden': mobileTabIndex < 0 ? '1' : '0',
    gridTemplateColumns: `repeat(${mobileNavItems.length}, minmax(0, 1fr))`,
  } as CSSProperties;

  return (
    <div
      className={`plip-mobile-nav-wrap relative z-[var(--plip-z-hud)] flex items-center justify-center gap-2 ${
        isIosDevice() ? '' : 'sm:hidden'
      } px-3.5 pb-[max(12px,calc(env(safe-area-inset-bottom,0px)-4px),var(--plip-android-safe-bottom,0px))] sm:pb-[max(16px,var(--plip-safe-bottom))]`}
    >
      <nav
        ref={mobileNavRef}
        aria-label={translate('主导航')}
        style={mobileTabStyle}
        onTouchStart={(event) => {
          const nav = mobileNavRef.current;
          if (!nav || event.touches.length !== 1 || mobileNavItems.length < 2) return;
          const rect = nav.getBoundingClientRect();
          mobileNavScrubRef.current = {
            active: true,
            moved: false,
            startX: event.touches[0].clientX,
            startY: event.touches[0].clientY,
            lastIdx: mobileTabIndex,
            rectLeft: rect.left,
            rectWidth: Math.max(1, rect.width),
          };
        }}
        onTouchMove={(event) => {
          const scrub = mobileNavScrubRef.current;
          const nav = mobileNavRef.current;
          if (!scrub.active || !nav || event.touches.length !== 1) return;
          const touch = event.touches[0];
          const dx = touch.clientX - scrub.startX;
          const dy = touch.clientY - scrub.startY;
          if (!scrub.moved) {
            if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
              scrub.active = false;
              return;
            }
            if (Math.abs(dx) < 8) return;
            scrub.moved = true;
            nav.dataset.scrubbing = '';
          }
          const count = mobileNavItems.length;
          const raw = ((touch.clientX - scrub.rectLeft) / scrub.rectWidth) * count - 0.5;
          const maxIdx = count - 1;
          const fraction =
            raw < 0
              ? -dampedRubberBand(-raw, 0.14, 0.55)
              : raw > maxIdx
                ? maxIdx + dampedRubberBand(raw - maxIdx, 0.14, 0.55)
                : raw;
          pendingScrubFractionRef.current = fraction;
          if (!scrubRafRef.current) {
            scrubRafRef.current = window.requestAnimationFrame(() => {
              scrubRafRef.current = 0;
              const nextFraction = pendingScrubFractionRef.current;
              const pill = highlightRef.current;
              if (nextFraction === null || !pill) return;
              pill.style.transform = `translate3d(calc(${nextFraction.toFixed(4)} * (100% + 2px)), 0, 0)`;
              nav.style.setProperty('--plip-tab-highlight-hidden', '0');
            });
          }
          const nearest = Math.max(0, Math.min(maxIdx, Math.round(raw)));
          if (nearest !== scrub.lastIdx) {
            scrub.lastIdx = nearest;
            triggerHaptic('selection');
          }
        }}
        onTouchEnd={() => {
          const scrub = mobileNavScrubRef.current;
          const nav = mobileNavRef.current;
          const pill = highlightRef.current;
          if (scrubRafRef.current) {
            window.cancelAnimationFrame(scrubRafRef.current);
            scrubRafRef.current = 0;
          }
          pendingScrubFractionRef.current = null;
          if (!scrub.active) return;
          const didMove = scrub.moved;
          const chosenIdx = scrub.lastIdx;
          scrub.active = false;
          scrub.moved = false;
          if (didMove && nav) {
            suppressClickUntilRef.current = performance.now() + 220;
            delete nav.dataset.scrubbing;
            const targetIdx = chosenIdx >= 0 && chosenIdx < mobileNavItems.length ? chosenIdx : mobileTabIndex;
            nav.style.setProperty('--plip-tab-index', String(Math.max(0, targetIdx)));
            pill?.style.removeProperty('transform');
            if (mobileTabIndex < 0 && targetIdx === mobileTabIndex) {
              nav.style.setProperty('--plip-tab-highlight-hidden', '1');
            }
          }
          if (didMove && chosenIdx >= 0 && chosenIdx < mobileNavItems.length) {
            const target = mobileNavItems[chosenIdx];
            if (target && target.id !== activeTab) {
              onSelectTab(target.id);
            }
          }
        }}
        onTouchCancel={() => {
          const scrub = mobileNavScrubRef.current;
          const nav = mobileNavRef.current;
          const pill = highlightRef.current;
          if (scrubRafRef.current) {
            window.cancelAnimationFrame(scrubRafRef.current);
            scrubRafRef.current = 0;
          }
          pendingScrubFractionRef.current = null;
          const didMove = scrub.moved;
          scrub.active = false;
          scrub.moved = false;
          if (didMove && nav) {
            delete nav.dataset.scrubbing;
            nav.style.setProperty('--plip-tab-index', String(Math.max(0, mobileTabIndex)));
            pill?.style.removeProperty('transform');
            if (mobileTabIndex < 0) nav.style.setProperty('--plip-tab-highlight-hidden', '1');
          }
        }}
        className="plip-mobile-navigation pointer-events-auto touch-none relative z-30 grid w-[224px] sm:w-[236px] max-w-full items-center gap-0.5 rounded-[26px] p-1"
      >
        <span aria-hidden="true" className="pointer-events-none absolute inset-1 sm:inset-1.5">
          <span ref={highlightRef} className="plip-tab-highlight" />
        </span>
        {mobileNavItems.map((item) => {
          const Icon = item.icon;
          const active = mobileActiveTab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => {
                if (performance.now() < suppressClickUntilRef.current) return;
                if (active) {
                  if (scrollActiveViewToTop()) triggerHaptic('selection');
                } else {
                  triggerHaptic('selection');
                  onSelectTab(item.id);
                }
              }}
              aria-current={active ? 'page' : undefined}
              className={`relative flex min-h-11 sm:min-h-14 flex-col items-center justify-center gap-1 sm:gap-1.5 rounded-xl sm:rounded-2xl py-1 sm:py-1.5 text-[10.5px] sm:text-[12px] leading-none transition-colors cursor-pointer ${
                active
                  ? 'text-[var(--plip-accent)] font-semibold'
                  : 'text-[var(--plip-ink-soft)] font-medium hover:text-[var(--plip-ink)]'
              }`}
            >
              <span className="relative inline-flex">
                <Icon className="size-[18px] sm:size-[22px]" aria-hidden="true" />
                {item.dot && (
                  <span
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-1 size-2 rounded-full bg-[var(--plip-accent)] ring-2 ring-[var(--plip-surface)]"
                  />
                )}
              </span>
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>
      {/* Speed dial: the extra sections fan out of one round
          button, the way a phone dialer spreads its keys. */}
      {drawerNavItems.length > 0 && (
        <div ref={mobileDialRef} className="relative shrink-0">
          {drawerNavItems.map((item, index) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const shift = -index * 48;
            const delayMs = mobileDialOpen
              ? index * 42
              : (drawerNavItems.length - 1 - index) * 24;
            return (
              <button
                key={item.id}
                type="button"
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                aria-hidden={!mobileDialOpen || undefined}
                tabIndex={mobileDialOpen ? 0 : -1}
                onClick={() => {
                  triggerHaptic('selection');
                  onSelectTab(item.id);
                  onCloseMobileDial();
                }}
                className={`plip-nav-hit absolute bottom-[calc(100%+8px)] left-1/2 z-[60] flex size-10 cursor-pointer items-center justify-center rounded-full outline-none focus:outline-none focus-visible:outline-none ${
                  mobileDialOpen ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
                }`}
                style={{
                  transform: mobileDialOpen
                    ? `translate3d(-50%, ${shift}px, 0) scale(1)`
                    : 'translate3d(-50%, 16px, 0) scale(0.55)',
                  transition: mobileDialOpen
                    ? `transform 410ms var(--plip-spring-pill) ${delayMs}ms, opacity 280ms var(--plip-motion-ease) ${delayMs}ms`
                    : `transform 290ms var(--plip-motion-exit-ease) ${delayMs}ms, opacity 230ms var(--plip-motion-exit-ease) ${delayMs}ms`,
                }}
              >
                <span
                  className={`flex size-10 items-center justify-center rounded-full ${
                    active
                      ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[var(--plip-popover-shadow)]'
                      : 'bg-[var(--plip-float-bg)] text-[var(--plip-ink-soft)] shadow-[var(--plip-toolbar-shadow)]'
                  }`}
                >
                  <Icon className="size-[18px]" aria-hidden="true" />
                </span>
              </button>
            );
          })}
          <button
            ref={mobileDialTriggerRef}
            type="button"
            aria-label={translate('主导航')}
            aria-expanded={mobileDialOpen}
            onClick={() => {
              triggerHaptic('selection');
              onToggleMobileDial();
            }}
            className={`plip-mobile-navigation plip-nav-hit pointer-events-auto relative z-[101] flex size-[42px] sm:size-11 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none focus:outline-none focus-visible:outline-none transition ${
              mobileDialOpen
                ? 'text-[var(--plip-accent)]'
                : 'text-[var(--plip-ink-soft)] active:bg-[var(--plip-surface-hover)]'
            }`}
          >
            <span
              className={`flex size-[34px] sm:size-9 items-center justify-center rounded-full transition-colors ${
                mobileDialOpen ? 'bg-[var(--plip-accent-soft)]' : ''
              }`}
            >
              <List className="size-[18px]" aria-hidden="true" />
            </span>
          </button>
        </div>
      )}
    </div>
  );
});

export function AppStatusBanners({
  isDraggingFile,
  openingBook,
  openingStatus,
}: {
  isDraggingFile: boolean;
  openingBook: boolean;
  openingStatus: string | null;
}) {
  return (
    <>
      <PopoverPresence>
        {isDraggingFile && (
          <div
            role="status"
            style={{ '--plip-popover-origin': '50% 100%', '--plip-popover-offset': '10px' } as CSSProperties}
            className="pointer-events-none fixed right-[calc(12px+env(safe-area-inset-right,0px))] left-[calc(12px+env(safe-area-inset-left,0px))] bottom-[max(16px,var(--plip-safe-bottom))] z-[75] flex justify-center sm:left-auto"
          >
            <div className="flex w-full max-w-sm items-center gap-3 rounded-2xl bg-[var(--plip-surface)] px-4 py-3 shadow-[var(--plip-toolbar-shadow)]">
              <span className="grid size-9 shrink-0 place-items-center rounded-full bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]">
                <Upload aria-hidden="true" className="size-[18px]" />
              </span>
              <div>
                <h3 className="text-sm font-semibold">{translate('松开即可导入电子书')}</h3>
                <p className="text-xs text-[var(--plip-ink-soft)]">{translate('电子书、漫画和文档')}</p>
              </div>
            </div>
          </div>
        )}
      </PopoverPresence>

      <PopoverPresence>
        {openingBook && (
          <div className="pointer-events-none fixed top-[calc(max(12px,var(--plip-top-inset,env(safe-area-inset-top,0px)))+12px)] right-[calc(12px+env(safe-area-inset-right,0px))] left-[calc(12px+env(safe-area-inset-left,0px))] z-[80] flex justify-center pointer-fine:sm:top-14">
            <p
              role="status"
              className="flex max-w-[min(24rem,calc(100vw-2rem))] items-center gap-2 rounded-2xl bg-[var(--plip-popover-bg)] px-4 py-2 text-xs font-medium text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)]"
            >
              <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
              <span className="truncate">{openingStatus ?? translate('读取中…')}</span>
            </p>
          </div>
        )}
      </PopoverPresence>
    </>
  );
}

export function AppImportReportModal({
  importReport,
  onClose,
}: {
  importReport: { imported: number; failures: ImportFailure[] } | null;
  onClose: () => void;
}) {
  return (
    <MotionPresence>
      {importReport && (
        <ModalDialog
          label={translate('导入结果')}
          descriptionId="book-import-summary"
          width="max-w-md"
          onClose={onClose}
        >
          <ModalHeader title={translate('导入结果')} onClose={onClose} />
          <p id="book-import-summary" className="px-4 py-3 text-sm text-[var(--plip-ink-soft)] sm:px-5">
            {translate('已导入 {imported}，失败 {failed}', {
              imported: importReport.imported,
              failed: importReport.failures.length,
            })}
          </p>
          <ul className="min-h-0 space-y-2 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-5">
            {importReport.failures.map(({ name, reason }, index) => (
              <li
                key={index}
                className="rounded-xl bg-[var(--plip-surface-muted)] p-3 text-sm [overflow-wrap:anywhere]"
              >
                <p className="font-medium">{name}</p>
                <p className="mt-1 text-[var(--plip-ink-soft)]">{reason}</p>
              </li>
            ))}
          </ul>
        </ModalDialog>
      )}
    </MotionPresence>
  );
}

export function AppToastOverlay({ toast }: { toast: string | null }) {
  const longToast = Boolean(toast && (toast.length > 32 || toast.includes('\n')));
  return (
    <>
      <div role="status" className="sr-only">
        {toast}
      </div>
      <PopoverPresence>
        {toast ? (
          <div
            aria-hidden="true"
            className="pointer-events-none fixed top-[calc(max(12px,var(--plip-top-inset,env(safe-area-inset-top,0px)))+8px)] right-[calc(12px+env(safe-area-inset-right,0px))] left-[calc(12px+env(safe-area-inset-left,0px))] z-[80] flex justify-center pointer-fine:sm:top-14"
          >
            <div
              dir="auto"
              tabIndex={-1}
              className={`w-fit max-w-[min(calc(100vw-2rem),22rem)] bg-[var(--plip-popover-bg)] font-medium whitespace-pre-wrap text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)] [overflow-wrap:anywhere] ${
                longToast
                  ? 'pointer-events-auto max-h-[min(40dvh,14rem)] select-text overflow-y-auto overscroll-contain rounded-2xl px-3.5 py-2 text-start text-[12.5px] leading-[1.45]'
                  : 'rounded-full px-3.5 py-1.5 text-center text-[12px] leading-[1.35]'
              }`}
            >
              {toast}
            </div>
          </div>
        ) : null}
      </PopoverPresence>
    </>
  );
}
