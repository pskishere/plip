import { useEffect, useState } from 'react';
import { isIosDevice } from './iosKeyboard';

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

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

let safeProbeEl: HTMLDivElement | null = null;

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
    'padding-top:env(safe-area-inset-top, 0px)',
    'padding-right:env(safe-area-inset-right, 0px)',
    'padding-bottom:env(safe-area-inset-bottom, 0px)',
    'padding-left:env(safe-area-inset-left, 0px)',
  ].join(';');
  document.documentElement.appendChild(el);
  safeProbeEl = el;
  return el;
}

/**
 * Measure live CSS `env(safe-area-inset-*)` values in CSS pixels.
 * Essential on asymmetric displays such as iPhone Duo Outer Screen where
 * `safe-area-inset-right` holds the ~84pt status column.
 */
export function readSafeAreaInsets(): SafeAreaInsets {
  if (typeof window === 'undefined') return ZERO_INSETS;
  const probe = ensureSafeProbe();
  if (!probe) return ZERO_INSETS;
  const cs = window.getComputedStyle(probe);
  return {
    top: parseFloat(cs.paddingTop) || 0,
    right: parseFloat(cs.paddingRight) || 0,
    bottom: parseFloat(cs.paddingBottom) || 0,
    left: parseFloat(cs.paddingLeft) || 0,
  };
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

export function isTouchPrimaryDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return matchMediaSafe('(pointer: coarse)') || isIosDevice();
}

export function getFoldableViewportState(): FoldableViewportState {
  if (typeof window === 'undefined') {
    return {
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
    };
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
    isDuoRightRail: safeInsets.right >= 56 && safeInsets.left < 20,
  };
}

function applyRootFoldableAttributes(state: FoldableViewportState) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (state.isDualHorizontal) {
    root.dataset.foldSegments = 'horizontal';
  } else if (state.isDualVertical) {
    root.dataset.foldSegments = 'vertical';
  } else {
    delete root.dataset.foldSegments;
  }

  if (state.isFoldedPosture) {
    root.dataset.foldPosture = 'folded';
  } else {
    delete root.dataset.foldPosture;
  }

  if (state.isCompactHeight) {
    root.dataset.compactHeight = '';
  } else {
    delete root.dataset.compactHeight;
  }

  if (state.isDuoRightRail) {
    root.dataset.duoRightRail = '';
  } else {
    delete root.dataset.duoRightRail;
  }

  if (state.hingeGapPx > 0) {
    root.style.setProperty('--plip-hinge-gap', `${state.hingeGapPx}px`);
  } else {
    root.style.removeProperty('--plip-hinge-gap');
  }
}

function subscribeFoldableChanges(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  let rafId = 0;
  const schedule = () => {
    if (rafId) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      onChange();
    });
  };

  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  window.visualViewport?.addEventListener('resize', schedule);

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
    window.visualViewport?.removeEventListener('resize', schedule);
    for (const mql of mqls) {
      mql.removeEventListener('change', schedule);
    }
    posture?.removeEventListener?.('change', schedule);
  };
}

export function observeFoldableViewport(): () => void {
  if (typeof window === 'undefined') return () => {};
  const sync = () => applyRootFoldableAttributes(getFoldableViewportState());
  sync();
  return subscribeFoldableChanges(sync);
}

export function useFoldableViewport(): FoldableViewportState {
  const [state, setState] = useState<FoldableViewportState>(() => getFoldableViewportState());

  useEffect(() => {
    const sync = () => {
      const next = getFoldableViewportState();
      setState((prev) =>
        prev.isTouchDevice === next.isTouchDevice &&
        prev.isDualHorizontal === next.isDualHorizontal &&
        prev.isDualVertical === next.isDualVertical &&
        prev.isFoldedPosture === next.isFoldedPosture &&
        prev.hingeGapPx === next.hingeGapPx &&
        prev.hingeCenterX === next.hingeCenterX &&
        prev.viewportWidth === next.viewportWidth &&
        prev.viewportHeight === next.viewportHeight &&
        prev.safeInsets.top === next.safeInsets.top &&
        prev.safeInsets.right === next.safeInsets.right &&
        prev.safeInsets.bottom === next.safeInsets.bottom &&
        prev.safeInsets.left === next.safeInsets.left &&
        prev.isDuoRightRail === next.isDuoRightRail
          ? prev
          : next
      );
    };
    sync();
    return subscribeFoldableChanges(sync);
  }, []);

  return state;
}
