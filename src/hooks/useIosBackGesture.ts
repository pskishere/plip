import { invoke } from '@tauri-apps/api/core';
import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import {
  computeCriticalSpringDurationMs,
  computeSpringStepCount,
  sampleCriticalSpringValues,
} from '../components/reader/paperSpring';
import { isIosDevice } from '../lib/iosKeyboard';
import { triggerHaptic } from '../lib/native/haptics';
import { setAndroidBackEnabled } from '../lib/native/mobileNative';
import { isAndroidRuntime, isTauriApp } from '../lib/native/tauriBridge';

export const DISMISS_DRAWER_EVENT = 'plip:dismiss-drawer';
export const DRAWER_STATE_EVENT = 'plip:drawer-state';

const BACK_EVENT = 'plip:ios-back';
const ANDROID_BACK_EVENT = 'plip:mobile-back';
const READER_BACK_EDGE_WIDTH = 22;
const GESTURE_IDLE_MS = 1200;

export function isIosReaderBackEdge(clientX: number) {
  return clientX < READER_BACK_EDGE_WIDTH && document.documentElement.hasAttribute('data-ios-native');
}

interface BackGestureEvent {
  id: number;
  phase: 'began' | 'changed' | 'finished' | 'cancelled';
  progress: number;
  velocity: number;
  source?: 'ios' | 'android';
}

type BackGestureWindow = Window & {
  __plipIosBack?: (id: number, phase: BackGestureEvent['phase'], progress: number, velocity: number) => void;
  __plipHandleAndroidBack?: () => boolean;
};

interface BackSession {
  id: number;
  route: string;
  outgoing?: HTMLElement;
  incoming?: HTMLElement;
  settling: boolean;
  committed: boolean;
  lastProgress: number;
  animations: Animation[];
  idleTimer?: number;
  resetTimer?: number;
}

function getTopDrawer() {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-app-drawer]')).at(-1);
}

function hasBlockingDrawer() {
  return Boolean(
    getTopDrawer() || document.querySelector<HTMLElement>('[data-reader-slide-drawer]'),
  );
}

function getScreen() {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-ios-back-screen]'))
    .reverse()
    .find(screen => !screen.closest('[inert]') && screen.getClientRects().length > 0);
}

function formatOutgoingTransform(progress: number): string {
  return `translate3d(${(progress * 100).toFixed(3)}%, 0, 0)`;
}

function formatIncomingTransform(progress: number): string {
  return `translate3d(${(-24 * (1 - progress)).toFixed(3)}%, 0, 0)`;
}

function applyProgress(session: BackSession, progress: number) {
  if (session.outgoing) {
    session.outgoing.style.transform = formatOutgoingTransform(progress);
  }
  if (session.incoming) {
    session.incoming.style.transform = formatIncomingTransform(progress);
  }
}

function isClosingScreen(element: HTMLElement) {
  return Boolean(
    element.closest('[data-motion-state="closing"]')
    || element.classList.contains('plip-collection-page-closing'),
  );
}

const pendingAttrCleanupRafs = new WeakMap<HTMLElement, number>();

function cancelPendingAttrCleanup(element: HTMLElement) {
  const raf = pendingAttrCleanupRafs.get(element);
  if (raf !== undefined) {
    window.cancelAnimationFrame(raf);
    pendingAttrCleanupRafs.delete(element);
  }
}

function scheduleAttrCleanup(element: HTMLElement, cleanup: () => void) {
  cancelPendingAttrCleanup(element);
  const raf1 = window.requestAnimationFrame(() => {
    const raf2 = window.requestAnimationFrame(() => {
      pendingAttrCleanupRafs.delete(element);
      cleanup();
    });
    pendingAttrCleanupRafs.set(element, raf2);
  });
  pendingAttrCleanupRafs.set(element, raf1);
}

function clearSession(session: BackSession, immediate = false) {
  window.clearTimeout(session.idleTimer);
  window.clearTimeout(session.resetTimer);
  const { outgoing, incoming } = session;
  // Clear inline transforms BEFORE cancelling WAAPI so resting styles take over cleanly
  // while `data-ios-back-*` still holds `transition: none !important`.
  if (outgoing) {
    cancelPendingAttrCleanup(outgoing);
    outgoing.style.removeProperty('transform');
  }
  if (incoming) {
    cancelPendingAttrCleanup(incoming);
    incoming.style.removeProperty('transform');
  }
  for (const animation of session.animations) animation.cancel();
  if (outgoing) {
    const releaseOutgoing = () => {
      delete outgoing.dataset.iosBackOutgoing;
      if (!isClosingScreen(outgoing)) {
        delete outgoing.dataset.motionGestureExit;
      }
    };
    if (immediate || !outgoing.isConnected) {
      releaseOutgoing();
    } else {
      scheduleAttrCleanup(outgoing, releaseOutgoing);
    }
  }
  if (incoming) {
    // Hand off attribute removal on a clean rAF after resting transform commits so
    // returning to a tab never triggers a CSS transition jolt or synchronous reflow.
    const releaseIncoming = () => {
      delete incoming.dataset.iosBackIncoming;
    };
    if (immediate || !incoming.isConnected) {
      releaseIncoming();
    } else {
      scheduleAttrCleanup(incoming, releaseIncoming);
    }
  }
}

let cancelActiveGesture: (() => void) | null = null;

// A plain back button can call this before it animates a page out, so a drag
// that stopped halfway cannot keep its offset and seam on top of the exit.
export function cancelIosBackGesture() {
  cancelActiveGesture?.();
}

export function useIosBackGesture(
  route: string,
  canAnimateScreen: () => boolean,
  onBack: () => void,
  canHandleAndroidNonStackBack?: () => boolean,
  onCommitStart?: () => void,
  androidBackActive?: boolean,
) {
  const armedEdgeWidth = useRef<number | null>(null);
  const active = useRef<BackSession | null>(null);
  const syncGesture = useEffectEvent(() => {
    const hasDrawer = hasBlockingDrawer();
    if (isAndroidRuntime()) {
      const enabled = Boolean(route || hasDrawer || canHandleAndroidNonStackBack?.());
      setAndroidBackEnabled(enabled);
      return;
    }
    // Disable iOS edge side-swipe whenever any mobile drawer is open so
    // side-swiping neither dismisses the drawer nor navigates behind it.
    const enabled = Boolean(route) && !hasDrawer;
    const next = enabled ? (route.startsWith('reader:') ? READER_BACK_EDGE_WIDTH : 0) : null;
    const previous = armedEdgeWidth.current;
    if (previous === next) return;
    armedEdgeWidth.current = next;
    void invoke('set_ios_back_gesture', { enabled, edgeWidth: next }).catch((error) => {
      if (armedEdgeWidth.current === next) armedEdgeWidth.current = previous;
      console.error('Could not configure the iOS back gesture', error);
    });
  });

  const handleBackDetail = useEffectEvent((detail: BackGestureEvent) => {
    const { id, phase, progress, velocity, source } = detail;
    if (phase === 'began') {
      if (active.current?.settling) return;
      if (active.current) clearSession(active.current, true);
      if (hasBlockingDrawer() || !route) {
        active.current = null;
        return;
      }

      const session: BackSession = {
        id,
        route,
        settling: false,
        committed: false,
        lastProgress: 0,
        animations: [],
      };
      active.current = session;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches && canAnimateScreen()) {
        const screen = getScreen();
        const underlay = Array.from(screen?.parentElement?.children ?? []).find(
          (element): element is HTMLElement =>
            element instanceof HTMLElement && element.hasAttribute('data-ios-back-reveal'),
        );
        if (screen && underlay) {
          cancelPendingAttrCleanup(screen);
          cancelPendingAttrCleanup(underlay);
          session.outgoing = screen;
          session.incoming = underlay;
          underlay.dataset.iosBackIncoming = '';
          session.outgoing.dataset.iosBackOutgoing = '';
        }
      }
    }

    const session = active.current;
    if (!session || session.id !== id || session.settling) {
      // Android predictive back can begin on a non-stack route (e.g., switching back to Shelf tab).
      if (source === 'android' && phase === 'finished' && !session) {
        (window as BackGestureWindow).__plipHandleAndroidBack?.();
      }
      return;
    }
    session.lastProgress = progress;
    applyProgress(session, progress);
    if (phase === 'began' || phase === 'changed') {
      // A recognizer that never reports its end used to leave the page frozen
      // halfway across, seam and all, with the shelf still shifted. If no
      // event arrives for a moment, settle the drag back on its own.
      window.clearTimeout(session.idleTimer);
      session.idleTimer = window.setTimeout(() => {
        if (active.current !== session || session.settling) return;
        handleBackDetail({
          id: session.id,
          phase: 'cancelled',
          progress: session.lastProgress,
          velocity: 0,
          source,
        });
      }, GESTURE_IDLE_MS);
      return;
    }

    const finished = phase === 'finished';
    if (finished) {
      triggerHaptic('light');
      onCommitStart?.();
    }
    session.settling = true;
    window.clearTimeout(session.idleTimer);
    const reset = () => {
      if (active.current !== session) return;
      active.current = null;
      clearSession(session);
    };
    const commit = () => {
      if (active.current !== session || session.committed) return;
      session.committed = true;
      if (finished) {
        if (session.outgoing) session.outgoing.dataset.motionGestureExit = '';
        flushSync(() => {
          if (!hasBlockingDrawer()) {
            onBack();
          }
        });
      }
      if (finished && session.outgoing?.isConnected && !isClosingScreen(session.outgoing)) {
        // Some routes update from a history event after the back callback returns.
        session.resetTimer = window.setTimeout(reset, 360);
      } else {
        reset();
      }
    };

    const target = finished ? 1 : 0;
    const distance = Math.abs(target - progress);
    if ((!session.outgoing && !session.incoming) || distance < 0.001) {
      commit();
      return;
    }
    const width = Math.max(240, session.outgoing?.offsetWidth || window.innerWidth || 390);
    // UIPanGestureRecognizer & Android predictive back report velocity in pt/s;
    // normalize to 1:1 progress units per second with C1 continuity into our critically-damped spring.
    const rawVelocityPerSec = Number.isFinite(velocity) ? velocity / width : 0;
    const clampedVelocityPerSec = Math.max(-6, Math.min(6, rawVelocityPerSec));
    const springConfig = {
      from: progress,
      to: target,
      velocityPerSec: clampedVelocityPerSec,
      responseSec: finished ? 0.25 : 0.24,
    };
    const duration = computeCriticalSpringDurationMs(springConfig, {
      epsilon: 0.0018,
      minMs: finished ? 150 : 140,
      maxMs: finished ? 250 : 230,
      stopOnCross: finished,
    });

    const sampledProgress = sampleCriticalSpringValues(
      springConfig,
      duration,
      computeSpringStepCount(duration),
      {
        min: 0,
        max: 1,
      },
    );
    const animations: Animation[] = [];
    if (session.outgoing) {
      const frames: Keyframe[] = sampledProgress.map(p => ({ transform: formatOutgoingTransform(p) }));
      animations.push(session.outgoing.animate(frames, {
        duration,
        easing: 'linear',
        fill: 'forwards',
      }));
    }
    if (session.incoming) {
      const frames: Keyframe[] = sampledProgress.map(p => ({ transform: formatIncomingTransform(p) }));
      animations.push(session.incoming.animate(frames, {
        duration,
        easing: 'linear',
        fill: 'forwards',
      }));
    }
    session.animations = animations;

    // The settle must always land: a keyframe that never reports done used to
    // keep the session settling forever, which also blocked every later swipe.
    const settleTimeout = window.setTimeout(commit, duration + 400);
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      window.clearTimeout(settleTimeout);
      commit();
    });
  });

  useLayoutEffect(() => {
    const supported = isTauriApp() && (isIosDevice() || isAndroidRuntime());
    if (!supported) return;
    const handleGesture = (event: Event) => {
      handleBackDetail((event as CustomEvent<BackGestureEvent>).detail);
    };
    const win = window as BackGestureWindow;
    win.__plipIosBack = (id, phase, progress, velocity) => {
      handleBackDetail({ id, phase, progress, velocity, source: 'ios' });
    };
    window.addEventListener(BACK_EVENT, handleGesture);
    window.addEventListener(ANDROID_BACK_EVENT, handleGesture);
    cancelActiveGesture = () => {
      const session = active.current;
      // A committed session already played its exit; tearing it down here
      // would snap the page back over the closing animation.
      if (!session || session.committed) return;
      active.current = null;
      clearSession(session, true);
    };
    const syncDrawers = () => {
      const session = active.current;
      if (session && hasBlockingDrawer() && !session.settling) {
        active.current = null;
        clearSession(session, true);
      }
      syncGesture();
    };
    const drawers = new MutationObserver(syncDrawers);
    drawers.observe(document.body, { childList: true });
    window.addEventListener(DRAWER_STATE_EVENT, syncDrawers);
    return () => {
      drawers.disconnect();
      delete win.__plipIosBack;
      window.removeEventListener(BACK_EVENT, handleGesture);
      window.removeEventListener(ANDROID_BACK_EVENT, handleGesture);
      window.removeEventListener(DRAWER_STATE_EVENT, syncDrawers);
      cancelActiveGesture = null;
      if (active.current) clearSession(active.current, true);
      active.current = null;
      if (armedEdgeWidth.current !== null) {
        armedEdgeWidth.current = null;
        void invoke('set_ios_back_gesture', { enabled: false }).catch(() => {});
      }
    };
  }, []);

  useLayoutEffect(() => {
    const supported = isTauriApp() && (isIosDevice() || isAndroidRuntime());
    if (!supported) return;
    if (active.current && active.current.route !== route) {
      clearSession(active.current, true);
      active.current = null;
    }
    syncGesture();
  }, [route, androidBackActive]);
}
