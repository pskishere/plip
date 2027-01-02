import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import { READER_FONT_SIZE_MAX, READER_FONT_SIZE_MIN, type ReaderSettings } from '../types/book';
import { isIosDevice } from '../lib/iosKeyboard';
import { isAndroidRuntime, isIosRuntime } from '../lib/native/runtimeEnv';
import { triggerHaptic } from '../lib/native/haptics';
import { notifyMobileAppReady, scrollActiveViewToTop } from '../lib/native/mobileNative';
import type { SettingsChange } from '../hooks/usePersistedSettings';
import type { AppTab } from '../appRoutes';

/**
 * Coordinates global platform/shell lifecycle effects for App:
 * PWA dataset flags, mobile launch readiness, iOS status-bar scroll-to-top,
 * Tauri memory-pressure release, global keyboard shortcuts, desktop rail
 * sliding indicator measurement, mobile speed-dial auto-dismissal, and
 * bottom-chrome height measurement.
 */
export function useAppSystemEffects({
  inTauri,
  libraryStatus,
  pwaStandalone,
  pwaWindowControlsOverlay,
  activeTab,
  railNavKey,
  showDesktopRail,
  railNavRef,
  railIndicatorRef,
  railIndicatorReadyRef,
  mobileDialOpen,
  mobileDialShouldCollapse,
  mobileDialRef,
  closeMobileDial,
  invalidateReaderPrefetch,
  handleTriggerImport,
  setCommandPaletteOpen,
  handleUpdateSettings,
}: {
  inTauri: boolean;
  libraryStatus: 'loading' | 'ready' | 'error';
  pwaStandalone: boolean;
  pwaWindowControlsOverlay: boolean;
  activeTab: AppTab;
  railNavKey: string;
  showDesktopRail: boolean;
  railNavRef: RefObject<HTMLElement | null>;
  railIndicatorRef: RefObject<HTMLSpanElement | null>;
  railIndicatorReadyRef: RefObject<boolean>;
  mobileDialOpen: boolean;
  mobileDialShouldCollapse: boolean;
  mobileDialRef: RefObject<HTMLDivElement | null>;
  closeMobileDial: (restoreFocus?: boolean) => void;
  invalidateReaderPrefetch: (bookId?: string) => void;
  handleTriggerImport: () => void;
  setCommandPaletteOpen: Dispatch<SetStateAction<boolean>>;
  handleUpdateSettings: (update: SettingsChange<ReaderSettings>) => void;
}) {
  // Dismiss native iOS/Android launch overlay seamlessly after first hydrated frame.
  useEffect(() => {
    if (libraryStatus === 'loading') return;
    const frame = requestAnimationFrame(() => notifyMobileAppReady());
    return () => cancelAnimationFrame(frame);
  }, [libraryStatus]);

  // iOS status bar tap → smoothly scroll active list/page to top.
  useEffect(() => {
    const onStatusBarTap = () => {
      if (scrollActiveViewToTop()) triggerHaptic('selection');
    };
    window.addEventListener('plip:status-bar-tap', onStatusBarTap);
    return () => window.removeEventListener('plip:status-bar-tap', onStatusBarTap);
  }, []);

  useEffect(() => {
    if (pwaStandalone) {
      document.documentElement.dataset.pwaStandalone = '';
    } else {
      delete document.documentElement.dataset.pwaStandalone;
    }
    return () => {
      delete document.documentElement.dataset.pwaStandalone;
    };
  }, [pwaStandalone]);

  useEffect(() => {
    if (pwaWindowControlsOverlay) {
      document.documentElement.dataset.pwaWco = '';
    } else {
      delete document.documentElement.dataset.pwaWco;
    }
    return () => {
      delete document.documentElement.dataset.pwaWco;
    };
  }, [pwaWindowControlsOverlay]);

  // Forward Android `onTrimMemory` notifications to Rust and proactively shed idle native caches
  // shortly after a mobile app moves to the background (before iOS Jetsam / Android LMK triggers).
  useEffect(() => {
    if (!inTauri) return;
    let backgroundReleaseTimer: number | null = null;
    const cancelBackgroundRelease = () => {
      if (backgroundReleaseTimer != null) {
        window.clearTimeout(backgroundReleaseTimer);
        backgroundReleaseTimer = null;
      }
    };
    const onMemoryPressure = () => {
      cancelBackgroundRelease();
      invalidateReaderPrefetch();
      void invoke('release_memory_under_pressure').catch(() => {});
    };
    const onVisibilityChange = () => {
      if (!isIosRuntime() && !isAndroidRuntime()) return;
      if (document.visibilityState === 'hidden') {
        cancelBackgroundRelease();
        backgroundReleaseTimer = window.setTimeout(() => {
          backgroundReleaseTimer = null;
          if (document.visibilityState === 'hidden') {
            void invoke('release_memory_under_pressure').catch(() => {});
          }
        }, 2500);
      } else {
        cancelBackgroundRelease();
      }
    };
    window.addEventListener('plip:memory-pressure', onMemoryPressure);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelBackgroundRelease();
      window.removeEventListener('plip:memory-pressure', onMemoryPressure);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [inTauri, invalidateReaderPrefetch]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        handleTriggerImport();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+' || e.key === '-')) {
        e.preventDefault();
        const step = e.key === '-' ? -1 : 1;
        handleUpdateSettings((current) => ({
          fontSize: Math.max(READER_FONT_SIZE_MIN, Math.min(READER_FONT_SIZE_MAX, current.fontSize + step)),
        }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleTriggerImport, handleUpdateSettings, setCommandPaletteOpen]);

  // Collapse mobile speed-dial when navigating or when conflicting overlays open.
  useEffect(() => {
    if (mobileDialShouldCollapse) {
      closeMobileDial();
    }
  }, [mobileDialShouldCollapse, closeMobileDial]);

  useEffect(() => {
    closeMobileDial();
  }, [activeTab, closeMobileDial]);

  // Let page interactions pass straight through while the speed dial is open,
  // collapsing the dial as soon as the user taps, scrolls, focuses, or types elsewhere.
  useEffect(() => {
    if (!mobileDialOpen) return;
    const isInsideDial = (target: EventTarget | null) =>
      target instanceof Node && Boolean(mobileDialRef.current?.contains(target));
    const onPointerDown = (event: PointerEvent) => {
      if (!isInsideDial(event.target)) closeMobileDial();
    };
    const onWheel = () => {
      closeMobileDial();
    };
    const onScroll = () => {
      closeMobileDial();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isInsideDial(event.target)) closeMobileDial();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing) return;
        event.stopPropagation();
        closeMobileDial(true);
        return;
      }
      if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') {
        return;
      }
      if (!isInsideDial(event.target)) {
        closeMobileDial();
      }
    };
    const onResize = () => {
      if (!isIosDevice() && window.innerWidth >= 640) closeMobileDial();
    };
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, { capture: true });
      window.removeEventListener('wheel', onWheel, { capture: true });
      window.removeEventListener('scroll', onScroll, { capture: true });
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [mobileDialOpen, mobileDialRef, closeMobileDial]);

  // Desktop left-rail sliding indicator position sync.
  const railIndicatorStateRef = useRef({ lastTop: -1, lastHeight: -1, rafId: 0 });
  const syncRailIndicator = useCallback((animate: boolean) => {
    const nav = railNavRef.current;
    const indicator = railIndicatorRef.current;
    const state = railIndicatorStateRef.current;
    if (!nav || !indicator) {
      railIndicatorReadyRef.current = false;
      return;
    }
    const activeBtn = nav.querySelector<HTMLElement>('.plip-rail-item[aria-current="page"]');
    if (!activeBtn || activeBtn.offsetHeight === 0) {
      delete nav.dataset.indicator;
      railIndicatorReadyRef.current = false;
      state.lastTop = -1;
      state.lastHeight = -1;
      return;
    }
    const nextTop = activeBtn.offsetTop;
    const nextHeight = activeBtn.offsetHeight;
    if (!animate && nextTop === state.lastTop && nextHeight === state.lastHeight && nav.dataset.indicator) {
      return;
    }
    state.lastTop = nextTop;
    state.lastHeight = nextHeight;
    nav.dataset.indicator = animate ? 'animated' : 'ready';
    indicator.style.transform = `translate3d(0, ${nextTop}px, 0)`;
    indicator.style.height = `${nextHeight}px`;
    railIndicatorReadyRef.current = true;
    if (!animate) {
      if (state.rafId) window.cancelAnimationFrame(state.rafId);
      state.rafId = window.requestAnimationFrame(() => {
        state.rafId = 0;
        if (nav.dataset.indicator === 'ready') {
          nav.dataset.indicator = 'animated';
        }
      });
    }
  }, [railIndicatorReadyRef, railIndicatorRef, railNavRef]);

  useLayoutEffect(() => {
    if (!showDesktopRail) {
      railIndicatorReadyRef.current = false;
      return;
    }
    syncRailIndicator(railIndicatorReadyRef.current);
  }, [activeTab, railIndicatorReadyRef, railNavKey, showDesktopRail, syncRailIndicator]);

  useEffect(() => {
    const nav = railNavRef.current;
    if (!nav || !showDesktopRail || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncRailIndicator(false));
    observer.observe(nav);
    return () => {
      const state = railIndicatorStateRef.current;
      if (state.rafId) {
        window.cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
      observer.disconnect();
    };
  }, [railNavRef, showDesktopRail, syncRailIndicator]);

  const bindBottomChrome = useCallback((footer: HTMLDivElement | null) => {
    const stage = footer?.parentElement;
    if (!footer || !stage) return;

    let lastFooterH = -1;
    let lastNavH = -1;
    const measure = () => {
      // Batch DOM reads before style writes to avoid forced layout thrashing.
      const footerH = footer.offsetHeight;
      const mobileNav = footer.querySelector<HTMLElement>('.plip-mobile-nav-wrap');
      const navH = mobileNav ? mobileNav.offsetHeight : 0;
      if (footerH !== lastFooterH) {
        lastFooterH = footerH;
        stage.style.setProperty('--plip-bottom-chrome-height', `${footerH}px`);
      }
      if (navH !== lastNavH) {
        lastNavH = navH;
        stage.style.setProperty('--plip-mobile-nav-height', `${navH}px`);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(footer, { box: 'border-box' });
    return () => {
      observer.disconnect();
      stage.style.removeProperty('--plip-bottom-chrome-height');
      stage.style.removeProperty('--plip-mobile-nav-height');
    };
  }, []);

  return { bindBottomChrome };
}
