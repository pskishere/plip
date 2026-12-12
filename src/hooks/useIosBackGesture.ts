import { invoke } from '@tauri-apps/api/core';
import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { isIosDevice } from '../lib/iosKeyboard';
import { isTauriApp } from '../lib/native/tauriBridge';

export const DISMISS_DRAWER_EVENT = 'plip:dismiss-drawer';
export const DRAWER_STATE_EVENT = 'plip:drawer-state';

const BACK_EVENT = 'plip:ios-back';
const READER_BACK_EDGE_WIDTH = 14;

export function isIosReaderBackEdge(clientX: number) {
  return clientX < READER_BACK_EDGE_WIDTH && document.documentElement.hasAttribute('data-ios-native');
}

interface BackGestureEvent {
  id: number;
  phase: 'began' | 'changed' | 'finished' | 'cancelled';
  progress: number;
  velocity: number;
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
  animations: Animation[];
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

export function useIosBackGesture(
  route: string,
  canAnimateScreen: () => boolean,
  onBack: () => void,
) {
  const armedEdgeWidth = useRef<number | null>(null);
  const active = useRef<BackSession | null>(null);
  const syncGesture = useEffectEvent(() => {
    const enabled = Boolean(route || getTopDrawer());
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
    const { id, phase, progress, velocity } = (event as CustomEvent<BackGestureEvent>).detail;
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
      const session: BackSession = { id, route, drawer, readerPanel, settling: false, animations: [] };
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
    if (!session || session.id !== id || session.settling) return;
    const currentLayers = getLayers(session, progress);
    for (const [element, frame] of currentLayers) Object.assign(element.style, frame);
    if (phase === 'began' || phase === 'changed') return;

    const finished = phase === 'finished';
    session.settling = true;
    const reset = () => {
      if (active.current !== session) return;
      active.current = null;
      clearSession(session);
    };
    const commit = () => {
      if (active.current !== session) return;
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
    void Promise.allSettled(session.animations.map(animation => animation.finished)).then(commit);
  });

  useLayoutEffect(() => {
    if (!isTauriApp() || !isIosDevice()) return;
    window.addEventListener(BACK_EVENT, handleGesture);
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
      window.removeEventListener(DRAWER_STATE_EVENT, syncDrawers);
      if (active.current) clearSession(active.current);
      active.current = null;
      if (armedEdgeWidth.current !== null) {
        armedEdgeWidth.current = null;
        void invoke('set_ios_back_gesture', { enabled: false }).catch(() => {});
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!isTauriApp() || !isIosDevice()) return;
    if (active.current && active.current.route !== route) {
      clearSession(active.current);
      active.current = null;
    }
    syncGesture();
  }, [route]);
}
