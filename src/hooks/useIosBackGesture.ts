import { invoke } from '@tauri-apps/api/core';
import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { isIosDevice } from '../lib/iosKeyboard';
import { triggerHaptic } from '../lib/native/haptics';
import { setAndroidBackEnabled } from '../lib/native/mobileNative';
import { isAndroidRuntime, isTauriApp } from '../lib/native/tauriBridge';

export const DISMISS_DRAWER_EVENT = 'plip:dismiss-drawer';
export const DRAWER_STATE_EVENT = 'plip:drawer-state';

const BACK_EVENT = 'plip:ios-back';
const ANDROID_BACK_EVENT = 'plip:mobile-back';
const READER_BACK_EDGE_WIDTH = 14;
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

interface BackSession {
  id: number;
  route: string;
  drawer?: HTMLElement;
  readerPanel?: HTMLElement;
  outgoing?: HTMLElement;
  incoming?: HTMLElement;
  overlay?: HTMLElement;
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

function getScreen() {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-ios-back-screen]'))
    .reverse()
    .find(screen => !screen.closest('[inert]') && screen.getClientRects().length > 0);
}

function getLayers(session: BackSession, progress: number): [HTMLElement, Keyframe][] {
  const layers: [HTMLElement, Keyframe][] = [];
  if (session.outgoing) {
    layers.push([session.outgoing, session.overlay
      ? { translate: `${progress * 100}vw 0` }
      : { transform: `translate3d(${progress * 100}%, 0, 0)` }]);
  }
  if (session.incoming) {
    const remaining = 1 - progress;
    layers.push([session.incoming, {
      transform: `translate3d(${-28 * remaining}%, 0, 0)`,
      filter: `brightness(${1 - 0.12 * remaining})`,
    }]);
  }
  if (session.overlay) {
    layers.push([session.overlay, {
      backgroundColor: `rgba(0, 0, 0, ${0.22 * (1 - progress)})`,
      backdropFilter: `blur(${2 * (1 - progress)}px)`,
    }]);
  }
  return layers;
}

function clearSession(session: BackSession) {
  window.clearTimeout(session.idleTimer);
  window.clearTimeout(session.resetTimer);
  for (const animation of session.animations) animation.cancel();
  if (session.outgoing) {
    delete session.outgoing.dataset.iosBackOutgoing;
    if (!session.outgoing.closest('[data-motion-state="closing"]')) {
      delete session.outgoing.dataset.motionGestureExit;
    }
    session.outgoing.style.removeProperty(session.overlay ? 'translate' : 'transform');
  }
  if (session.incoming) {
    delete session.incoming.dataset.iosBackIncoming;
    session.incoming.style.removeProperty('transform');
    session.incoming.style.removeProperty('filter');
  }
  session.overlay?.style.removeProperty('background-color');
  session.overlay?.style.removeProperty('backdrop-filter');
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
) {
  const armedEdgeWidth = useRef<number | null>(null);
  const active = useRef<BackSession | null>(null);
  const syncGesture = useEffectEvent(() => {
    const hasDrawer = Boolean(getTopDrawer());
    if (isAndroidRuntime()) {
      const enabled = Boolean(route || hasDrawer || canHandleAndroidNonStackBack?.());
      setAndroidBackEnabled(enabled);
      return;
    }
    const enabled = Boolean(route || hasDrawer);
    const next = enabled ? (route.startsWith('reader:') ? READER_BACK_EDGE_WIDTH : 0) : null;
    const previous = armedEdgeWidth.current;
    if (previous === next) return;
    armedEdgeWidth.current = next;
    void invoke('set_ios_back_gesture', { enabled, edgeWidth: next }).catch((error) => {
      if (armedEdgeWidth.current === next) armedEdgeWidth.current = previous;
      console.error('Could not configure the iOS back gesture', error);
    });
  });

  const handleGesture = useEffectEvent((event: Event) => {
    const { id, phase, progress, velocity, source } = (event as CustomEvent<BackGestureEvent>).detail;
    if (phase === 'began') {
      if (active.current?.settling) return;
      if (active.current) clearSession(active.current);
      const drawer = getTopDrawer();
      if (!drawer && !route) {
        active.current = null;
        return;
      }

      const readerPanel = !drawer && route.startsWith('reader:')
        ? document.querySelector<HTMLElement>('[data-ios-back-reader-panel]') ?? undefined
        : undefined;
      const session: BackSession = { id, route, drawer, readerPanel, settling: false, committed: false, lastProgress: 0, animations: [] };
      active.current = session;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const panel = drawer?.hasAttribute('data-ios-back-dismissible') ? drawer : readerPanel;
        if (panel) {
          session.outgoing = panel;
          session.overlay = panel.parentElement ?? undefined;
        } else if (!drawer && canAnimateScreen()) {
          const screen = getScreen();
          const underlay = Array.from(screen?.parentElement?.children ?? []).find(
            (element): element is HTMLElement =>
              element instanceof HTMLElement && element.hasAttribute('data-ios-back-reveal'),
          );
          if (screen && underlay) {
            session.outgoing = screen;
            session.incoming = underlay;
            underlay.dataset.iosBackIncoming = '';
          }
        }
        if (session.outgoing) session.outgoing.dataset.iosBackOutgoing = '';
      }
    }

    const session = active.current;
    if (!session || session.id !== id || session.settling) {
      // Android predictive back can begin on a non-stack route (e.g., switching back to Shelf tab).
      if (source === 'android' && phase === 'finished' && !session) {
        const win = window as Window & { __plipHandleAndroidBack?: () => boolean };
        win.__plipHandleAndroidBack?.();
      }
      return;
    }
    session.lastProgress = progress;
    const currentLayers = getLayers(session, progress);
    for (const [element, frame] of currentLayers) Object.assign(element.style, frame);
    if (phase === 'began' || phase === 'changed') {
      // A recognizer that never reports its end used to leave the page frozen
      // halfway across, seam and all, with the shelf still shifted. If no
      // event arrives for a moment, settle the drag back on its own.
      window.clearTimeout(session.idleTimer);
      session.idleTimer = window.setTimeout(() => {
        if (active.current !== session || session.settling) return;
        window.dispatchEvent(new CustomEvent<BackGestureEvent>(source === 'android' ? ANDROID_BACK_EVENT : BACK_EVENT, {
          detail: { id: session.id, phase: 'cancelled', progress: session.lastProgress, velocity: 0, source },
        }));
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
          if (session.drawer) {
            if (session.drawer === getTopDrawer()) session.drawer.dispatchEvent(new Event(DISMISS_DRAWER_EVENT));
          } else if (!getTopDrawer() && (!session.readerPanel || session.readerPanel.isConnected)) {
            onBack();
          }
        });
      }
      if (finished && session.outgoing?.isConnected && !session.outgoing.closest('[data-motion-state="closing"]')) {
        // Some routes update from a history event after the back callback returns.
        session.resetTimer = window.setTimeout(reset, 360);
      } else {
        reset();
      }
    };

    const target = finished ? 1 : 0;
    const distance = Math.abs(target - progress);
    if (currentLayers.length === 0 || distance < 0.001) {
      commit();
      return;
    }
    const duration = Math.max(120, Math.min(285, 165 + 110 * distance - Math.abs(velocity) * 0.055));
    const targetLayers = getLayers(session, target);
    session.animations = currentLayers.map(([element, from], index) => (
      element.animate([from, targetLayers[index][1]], {
        duration,
        easing: 'cubic-bezier(0.22, 0.72, 0.28, 1)',
        fill: 'forwards',
      })
    ));
    // The settle must always land: a keyframe that never reports done used to
    // keep the session settling forever, which also blocked every later swipe.
    const settleTimeout = window.setTimeout(commit, duration + 400);
    void Promise.allSettled(session.animations.map(animation => animation.finished)).then(() => {
      window.clearTimeout(settleTimeout);
      commit();
    });
  });

  useLayoutEffect(() => {
    const supported = isTauriApp() && (isIosDevice() || isAndroidRuntime());
    if (!supported) return;
    window.addEventListener(BACK_EVENT, handleGesture);
    window.addEventListener(ANDROID_BACK_EVENT, handleGesture);
    cancelActiveGesture = () => {
      const session = active.current;
      // A committed session already played its exit; tearing it down here
      // would snap the page back over the closing animation.
      if (!session || session.committed) return;
      active.current = null;
      clearSession(session);
    };
    const syncDrawers = () => {
      const session = active.current;
      if (session?.drawer && (!session.drawer.isConnected || (!session.settling && !session.drawer.hasAttribute('data-app-drawer')))) {
        active.current = null;
        clearSession(session);
      }
      syncGesture();
    };
    const drawers = new MutationObserver(syncDrawers);
    drawers.observe(document.body, { childList: true });
    window.addEventListener(DRAWER_STATE_EVENT, syncDrawers);
    return () => {
      drawers.disconnect();
      window.removeEventListener(BACK_EVENT, handleGesture);
      window.removeEventListener(ANDROID_BACK_EVENT, handleGesture);
      window.removeEventListener(DRAWER_STATE_EVENT, syncDrawers);
      cancelActiveGesture = null;
      if (active.current) clearSession(active.current);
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
      clearSession(active.current);
      active.current = null;
    }
    syncGesture();
  }, [route]);
}
