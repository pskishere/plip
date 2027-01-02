import { useSyncExternalStore } from 'react';
import { isIosDevice } from './iosKeyboard';

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type DuoLayoutMode = 'none' | 'compact' | 'wide';

export interface FoldableViewportState {
  isTouchDevice: boolean;
  isDualHorizontal: boolean;
  isDualVertical: boolean;
  isFoldedPosture: boolean;
  hingeGapPx: number;
  hingeCenterX: number | null;
  safeInsets: SafeAreaInsets;
  viewportWidth: number;
  viewportHeight: number;
  usableWidth: number;
  usableHeight: number;
  isCompactHeight: boolean;
  isDuoRightRail: boolean;
  /** 'compact' = narrow Duo screen (vertical rail on the right), 'wide' = Duo side bar + content. */
  duoMode: DuoLayoutMode;
  /** This device showed a Duo status column at least once in this install. */
  isDuoDevice: boolean;
  /** Width to keep free for the Duo status column, 0 when there is none to reserve. */
  duoColumnPx: number;
}

interface ViewportSegmentRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface DevicePostureLike extends EventTarget {
  type?: string;
}

const ZERO_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

const SERVER_FALLBACK_STATE: FoldableViewportState = {
  isTouchDevice: false,
  isDualHorizontal: false,
  isDualVertical: false,
  isFoldedPosture: false,
  hingeGapPx: 0,
  hingeCenterX: null,
  safeInsets: ZERO_INSETS,
  viewportWidth: 1280,
  viewportHeight: 800,
  usableWidth: 1280,
  usableHeight: 800,
  isCompactHeight: false,
  isDuoRightRail: false,
  duoMode: 'none',
  isDuoDevice: false,
  duoColumnPx: 0,
};

const DUO_KNOWN_KEY = 'plip.duo.known';

/** The Duo is recognised by its status column, and stays recognised after the
 *  column goes away (unfolded inner screen) or the app is restarted. */
let duoKnown = false;
/** Width of the status column once measured, in CSS pixels. */
let duoColumnWidth = 0;
/** Short side of the Duo screen the column was measured on. */
let duoScreenShortSide = 0;

function loadDuoKnown(): boolean {
  if (duoKnown) return true;
  try {
    if (window.localStorage.getItem(DUO_KNOWN_KEY) === '1') {
      duoKnown = true;
      return true;
    }
  } catch {
    // Storage can be unavailable; the session flag still carries the device.
  }
  return false;
}

function rememberDuoDevice(columnPx: number, shortSide: number) {
  duoKnown = true;
  if (columnPx > duoColumnWidth) duoColumnWidth = columnPx;
  if (shortSide > 0) duoScreenShortSide = shortSide;
  try {
    window.localStorage.setItem(DUO_KNOWN_KEY, '1');
  } catch {
    // Ignore: the flag stays for this session.
  }
}

/** Dev escape hatch: `?duo=wide|compact|off` forces one Duo layout, and
 *  `?duoColumn=84` fakes a status column, so the wide shell can be checked
 *  without a foldable device attached. */
function readDuoOverride(): { mode: DuoLayoutMode; columnPx: number } | null {
  try {
    if (!import.meta.env.DEV) return null;
    const params = new URLSearchParams(window.location.search);
    const param = params.get('duo');
    if (param !== 'wide' && param !== 'compact' && param !== 'off') return null;
    const column = Number(params.get('duoColumn'));
    return {
      mode: param === 'off' ? 'none' : param,
      columnPx: Number.isFinite(column) && column > 0 ? column : 0,
    };
  } catch {
    // Ignore malformed query strings.
  }
  return null;
}

let safeProbeEl: HTMLDivElement | null = null;
let cachedSafeInsets: SafeAreaInsets | null = null;

function ensureSafeProbe(): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.documentElement) return null;
  if (safeProbeEl?.isConnected) return safeProbeEl;
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = [
    'position:fixed',
    'top:0',
    'left:0',
    'width:0',
    'height:0',
    'pointer-events:none',
    'visibility:hidden',
    'padding-top:var(--plip-top-inset, env(safe-area-inset-top, 0px))',
    'padding-right:env(safe-area-inset-right, 0px)',
    'padding-bottom:var(--plip-safe-bottom, env(safe-area-inset-bottom, 0px))',
    'padding-left:env(safe-area-inset-left, 0px)',
  ].join(';');
  document.documentElement.appendChild(el);
  safeProbeEl = el;
  return el;
}

function measureSafeAreaInsets(): SafeAreaInsets {
  if (typeof window === 'undefined') return ZERO_INSETS;
  const probe = ensureSafeProbe();
  if (!probe) return ZERO_INSETS;
  const cs = window.getComputedStyle(probe);
  const top = parseFloat(cs.paddingTop) || 0;
  const right = parseFloat(cs.paddingRight) || 0;
  const bottom = parseFloat(cs.paddingBottom) || 0;
  const left = parseFloat(cs.paddingLeft) || 0;
  if (
    cachedSafeInsets &&
    cachedSafeInsets.top === top &&
    cachedSafeInsets.right === right &&
    cachedSafeInsets.bottom === bottom &&
    cachedSafeInsets.left === left
  ) {
    return cachedSafeInsets;
  }
  cachedSafeInsets = { top, right, bottom, left };
  return cachedSafeInsets;
}

/**
 * Read cached CSS `env(safe-area-inset-*)` values in CSS pixels.
 * Populated lazily on first read and refreshed once per resize / orientation /
 * visualViewport frame inside the shared foldable store so frequent callers
 * never trigger synchronous `getComputedStyle(probe)` on scroll, hover, or render.
 */
export function readSafeAreaInsets(): SafeAreaInsets {
  if (typeof window === 'undefined') return ZERO_INSETS;
  if (cachedSafeInsets !== null) return cachedSafeInsets;
  return measureSafeAreaInsets();
}

function readViewportSegments(): ViewportSegmentRect[] {
  if (typeof window === 'undefined') return [];
  const win = window as Window & {
    viewport?: { segments?: ViewportSegmentRect[] };
    visualViewport?: (VisualViewport & { segments?: ViewportSegmentRect[] }) | null;
  };
  const segs = win.viewport?.segments ?? win.visualViewport?.segments;
  return Array.isArray(segs) ? segs : [];
}

function matchMediaSafe(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

function isTouchPrimaryDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return matchMediaSafe('(pointer: coarse)') || isIosDevice();
}

function getFoldableViewportState(): FoldableViewportState {
  if (typeof window === 'undefined') {
    return SERVER_FALLBACK_STATE;
  }

  const safeInsets = readSafeAreaInsets();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const usableWidth = Math.max(0, viewportWidth - safeInsets.left - safeInsets.right);
  const usableHeight = Math.max(0, viewportHeight - safeInsets.top - safeInsets.bottom);

  const segments = readViewportSegments();
  let isDualHorizontal = matchMediaSafe('(horizontal-viewport-segments: 2)');
  let isDualVertical = matchMediaSafe('(vertical-viewport-segments: 2)');
  let hingeGapPx = 0;
  let hingeCenterX: number | null = null;

  if (segments.length >= 2) {
    const sortedX = [...segments].sort((a, b) => a.left - b.left);
    const sortedY = [...segments].sort((a, b) => a.top - b.top);
    if (sortedX[1].left >= sortedX[0].right - 1) {
      isDualHorizontal = true;
      hingeGapPx = Math.max(0, Math.round(sortedX[1].left - sortedX[0].right));
      hingeCenterX = Math.round((sortedX[0].right + sortedX[1].left) / 2);
    } else if (sortedY[1].top >= sortedY[0].bottom - 1) {
      isDualVertical = true;
      hingeGapPx = Math.max(0, Math.round(sortedY[1].top - sortedY[0].bottom));
    }
  }

  const posture = (navigator as Navigator & { devicePosture?: DevicePostureLike }).devicePosture;
  const isFoldedPosture =
    matchMediaSafe('(device-posture: folded)') || posture?.type === 'folded';

  const isPortrait = viewportHeight >= viewportWidth;
  // The Duo keeps a tall status column (~84pt) on its right edge. In portrait
  // it shows up as a right inset with no matching left inset; in landscape the
  // column moves out of the inset report, so the device stays known instead.
  const hasStatusColumn = isPortrait && safeInsets.right >= 56 && safeInsets.left < 20;
  const shortSide = Math.min(viewportWidth, viewportHeight);
  if (hasStatusColumn) rememberDuoDevice(safeInsets.right, shortSide);

  const override = readDuoOverride();
  const isDuoDevice = override ? override.mode !== 'none' : loadDuoKnown();
  // A Duo in landscape is wide enough for a side bar next to the content.
  const isWide = viewportWidth >= 860 && viewportWidth > viewportHeight * 1.05;
  // The outer screen keeps its short side when it turns; the inner screen is
  // a different panel, so it does not carry the column over.
  const sameScreen = duoScreenShortSide > 0 && Math.abs(shortSide - duoScreenShortSide) < 60;
  const duoColumnPx = override
    ? override.columnPx
    : hasStatusColumn
      ? safeInsets.right
      : isWide && sameScreen && duoColumnWidth > 0
        ? duoColumnWidth
        : 0;

  let duoMode: DuoLayoutMode = 'none';
  if (override) {
    duoMode = override.mode;
  } else if (isDuoDevice) {
    if (isWide) duoMode = 'wide';
    else if (hasStatusColumn) duoMode = 'compact';
  }

  return {
    isTouchDevice: isTouchPrimaryDevice(),
    isDualHorizontal,
    isDualVertical,
    isFoldedPosture,
    hingeGapPx,
    hingeCenterX,
    safeInsets,
    viewportWidth,
    viewportHeight,
    usableWidth,
    usableHeight,
    isCompactHeight: usableHeight <= 500,
    // Asymmetric right-side status column (~84pt on iPhone Duo, both folded outer & unfolded inner screens).
    // Regular landscape iPhones have symmetric left & right safe insets, so `safeInsets.left < 20` excludes them.
    isDuoRightRail: duoMode === 'compact',
    duoMode,
    isDuoDevice,
    duoColumnPx,
  };
}

interface AppliedRootFoldableAttrs {
  foldSegments: string | undefined;
  foldPosture: string | undefined;
  compactHeight: boolean;
  duoRightRail: boolean;
  duoWide: boolean;
  duoColumn: string | null;
  hingeGap: string | null;
}

let lastAppliedRoot: HTMLElement | null = null;
let lastAppliedAttrs: AppliedRootFoldableAttrs | null = null;

function applyRootFoldableAttributes(state: FoldableViewportState) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const prev = lastAppliedRoot === root ? lastAppliedAttrs : null;

  const foldSegments = state.isDualHorizontal
    ? 'horizontal'
    : state.isDualVertical
      ? 'vertical'
      : undefined;
  if (!prev || prev.foldSegments !== foldSegments) {
    if (foldSegments !== undefined) {
      if (root.dataset.foldSegments !== foldSegments) root.dataset.foldSegments = foldSegments;
    } else if ('foldSegments' in root.dataset) {
      delete root.dataset.foldSegments;
    }
  }

  const foldPosture = state.isFoldedPosture ? 'folded' : undefined;
  if (!prev || prev.foldPosture !== foldPosture) {
    if (foldPosture !== undefined) {
      if (root.dataset.foldPosture !== foldPosture) root.dataset.foldPosture = foldPosture;
    } else if ('foldPosture' in root.dataset) {
      delete root.dataset.foldPosture;
    }
  }

  const compactHeight = state.isCompactHeight;
  if (!prev || prev.compactHeight !== compactHeight) {
    if (compactHeight) {
      if (root.dataset.compactHeight !== '') root.dataset.compactHeight = '';
    } else if ('compactHeight' in root.dataset) {
      delete root.dataset.compactHeight;
    }
  }

  const duoRightRail = state.isDuoRightRail;
  if (!prev || prev.duoRightRail !== duoRightRail) {
    if (duoRightRail) {
      if (root.dataset.duoRightRail !== '') root.dataset.duoRightRail = '';
    } else if ('duoRightRail' in root.dataset) {
      delete root.dataset.duoRightRail;
    }
  }

  const duoWide = state.duoMode === 'wide';
  if (!prev || prev.duoWide !== duoWide) {
    if (duoWide) {
      if (root.dataset.duoWide !== '') root.dataset.duoWide = '';
    } else if ('duoWide' in root.dataset) {
      delete root.dataset.duoWide;
    }
  }

  const duoColumn = state.duoColumnPx > 0 ? `${state.duoColumnPx}px` : null;
  if (!prev || prev.duoColumn !== duoColumn) {
    if (duoColumn !== null) {
      if (root.style.getPropertyValue('--plip-duo-column') !== duoColumn) {
        root.style.setProperty('--plip-duo-column', duoColumn);
      }
    } else if (root.style.getPropertyValue('--plip-duo-column')) {
      root.style.removeProperty('--plip-duo-column');
    }
  }

  const hingeGap = state.hingeGapPx > 0 ? `${state.hingeGapPx}px` : null;
  if (!prev || prev.hingeGap !== hingeGap) {
    if (hingeGap !== null) {
      if (root.style.getPropertyValue('--plip-hinge-gap') !== hingeGap) {
        root.style.setProperty('--plip-hinge-gap', hingeGap);
      }
    } else if (root.style.getPropertyValue('--plip-hinge-gap')) {
      root.style.removeProperty('--plip-hinge-gap');
    }
  }

  lastAppliedRoot = root;
  lastAppliedAttrs = {
    foldSegments,
    foldPosture,
    compactHeight,
    duoRightRail,
    duoWide,
    duoColumn,
    hingeGap,
  };
}

function isSameFoldableState(prev: FoldableViewportState, next: FoldableViewportState): boolean {
  return (
    prev.isTouchDevice === next.isTouchDevice &&
    prev.isDualHorizontal === next.isDualHorizontal &&
    prev.isDualVertical === next.isDualVertical &&
    prev.isFoldedPosture === next.isFoldedPosture &&
    prev.hingeGapPx === next.hingeGapPx &&
    prev.hingeCenterX === next.hingeCenterX &&
    prev.isCompactHeight === next.isCompactHeight &&
    prev.safeInsets.top === next.safeInsets.top &&
    prev.safeInsets.right === next.safeInsets.right &&
    prev.safeInsets.bottom === next.safeInsets.bottom &&
    prev.safeInsets.left === next.safeInsets.left &&
    prev.isDuoRightRail === next.isDuoRightRail &&
    prev.duoMode === next.duoMode &&
    prev.isDuoDevice === next.isDuoDevice &&
    prev.duoColumnPx === next.duoColumnPx
  );
}

function attachSharedDomListeners(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  let rafId = 0;
  const schedule = () => {
    if (rafId) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      onChange();
    });
  };

  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('orientationchange', schedule, { passive: true });
  window.addEventListener('plip:safe-area-change', schedule, { passive: true });
  window.visualViewport?.addEventListener('resize', schedule, { passive: true });

  const queries = [
    '(horizontal-viewport-segments: 2)',
    '(vertical-viewport-segments: 2)',
    '(device-posture: folded)',
    '(pointer: coarse)',
  ];
  const mqls: MediaQueryList[] = [];
  for (const q of queries) {
    try {
      const mql = window.matchMedia(q);
      mql.addEventListener('change', schedule);
      mqls.push(mql);
    } catch {
      // Unsupported media feature in older engines.
    }
  }

  const posture = (navigator as Navigator & { devicePosture?: DevicePostureLike }).devicePosture;
  posture?.addEventListener?.('change', schedule);

  return () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('orientationchange', schedule);
    window.removeEventListener('plip:safe-area-change', schedule);
    window.visualViewport?.removeEventListener('resize', schedule);
    for (const mql of mqls) {
      mql.removeEventListener('change', schedule);
    }
    posture?.removeEventListener?.('change', schedule);
  };
}

let cachedViewportState: FoldableViewportState | null = null;
let storeNeedsRefresh = false;
const storeListeners = new Set<() => void>();
let detachSharedDomListeners: (() => void) | null = null;

function getFoldableSnapshot(): FoldableViewportState {
  if (typeof window === 'undefined') return SERVER_FALLBACK_STATE;
  if (cachedViewportState === null) {
    cachedViewportState = getFoldableViewportState();
  }
  return cachedViewportState;
}

function getServerFoldableSnapshot(): FoldableViewportState {
  return SERVER_FALLBACK_STATE;
}

function refreshFoldableStore(notify: boolean) {
  if (typeof window === 'undefined') return;
  measureSafeAreaInsets();
  const next = getFoldableViewportState();
  if (cachedViewportState !== null && isSameFoldableState(cachedViewportState, next)) {
    return;
  }
  cachedViewportState = next;
  if (notify) {
    for (const listener of storeListeners) {
      listener();
    }
  }
}

function subscribeFoldableStore(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  if (storeListeners.size === 0) {
    if (storeNeedsRefresh) {
      storeNeedsRefresh = false;
      refreshFoldableStore(false);
    }
    detachSharedDomListeners = attachSharedDomListeners(() => refreshFoldableStore(true));
  }
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
    if (storeListeners.size === 0) {
      detachSharedDomListeners?.();
      detachSharedDomListeners = null;
      storeNeedsRefresh = true;
    }
  };
}

export function observeFoldableViewport(): () => void {
  if (typeof window === 'undefined') return () => {};
  const sync = () => applyRootFoldableAttributes(getFoldableSnapshot());
  const unsubscribe = subscribeFoldableStore(sync);
  sync();
  return unsubscribe;
}

export function useFoldableViewport(): FoldableViewportState {
  return useSyncExternalStore(
    subscribeFoldableStore,
    getFoldableSnapshot,
    getServerFoldableSnapshot,
  );
}
