import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { DISMISS_DRAWER_EVENT, DRAWER_STATE_EVENT } from './useIosBackGesture';

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]';
const ACTIVE_READER_SELECTOR = '.plip-reader-screen:not(.plip-reader-held):not([data-motion-state="closing"])';

function findActiveReaderScreen(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>(ACTIVE_READER_SELECTOR);
}

function readActiveReaderPaper(): string | undefined {
  return findActiveReaderScreen()?.dataset.paper || undefined;
}

function getModalLayers(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-app-drawer]'));
}

let rootInertCount = 0;
let rootInertRaf = 0;

function acquireRootInert() {
  rootInertCount += 1;
  const root = document.getElementById('root');
  if (root?.inert) return;
  if (!rootInertRaf) {
    rootInertRaf = window.requestAnimationFrame(() => {
      rootInertRaf = 0;
      if (rootInertCount > 0) {
        const currentRoot = document.getElementById('root');
        if (currentRoot && !currentRoot.inert) currentRoot.inert = true;
      }
    });
  }
}

function releaseRootInert() {
  rootInertCount = Math.max(0, rootInertCount - 1);
  if (rootInertCount > 0) return;
  if (rootInertRaf) {
    window.cancelAnimationFrame(rootInertRaf);
    rootInertRaf = 0;
  }
  const root = document.getElementById('root');
  if (root && root.inert) root.inert = false;
}

function updateModalLayersInert(layers: HTMLElement[]) {
  const top = layers.at(-1);
  for (const layer of layers) {
    const shouldInert = layer !== top;
    if (layer.inert !== shouldInert) layer.inert = shouldInert;
  }
  window.dispatchEvent(new Event(DRAWER_STATE_EVENT));
}

export interface UseModalLayerOptions {
  panelRef: RefObject<HTMLElement | null>;
  closing: boolean;
  onClose?: () => void;
  toggleKey?: string;
}

export interface UseModalLayerResult {
  inheritedPaper: string | undefined;
  closeRef: RefObject<(() => void) | undefined>;
}

/**
 * Shared modal/drawer stack layer manager:
 * - Inherits and observes the active reader screen's `data-paper` theme.
 * - Traps Tab / Shift+Tab focus, handles autofocus (with iOS safe fallback),
 *   and restores focus to the previous trigger element when dismissed.
 * - Keeps stacked `[data-app-drawer]` layers and `#root` inert except the top layer,
 *   and broadcasts `DRAWER_STATE_EVENT`.
 * - Handles Escape (respecting open comboboxes), optional `toggleKey`, and `DISMISS_DRAWER_EVENT`.
 */
export function useModalLayer({
  panelRef,
  closing,
  onClose,
  toggleKey,
}: UseModalLayerOptions): UseModalLayerResult {
  const [inheritedPaper, setInheritedPaper] = useState<string | undefined>(readActiveReaderPaper);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);

  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    if (closing) return;
    const readerScreen = findActiveReaderScreen();
    setInheritedPaper(readerScreen?.dataset.paper || undefined);
    if (!readerScreen) return;
    const observer = new MutationObserver(() => {
      setInheritedPaper(readerScreen.dataset.paper || undefined);
    });
    observer.observe(readerScreen, { attributes: true, attributeFilter: ['data-paper'] });
    return () => observer.disconnect();
  }, [closing]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || closing) return;
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement !== document.body && !panel.contains(activeElement)) {
      previousFocusRef.current = activeElement;
    }
    const isTopLayer = () => panel === getModalLayers().at(-1);
    const focusInside = (target: HTMLElement = panel) => target.focus({ preventScroll: true });
    const autofocus = panel.querySelector<HTMLElement>('[data-drawer-autofocus]');
    focusInside(document.documentElement.hasAttribute('data-ios') ? panel : autofocus ?? panel);
    updateModalLayersInert(getModalLayers());
    acquireRootInert();

    const normalizedToggleKey = toggleKey?.toLowerCase();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopLayer() || event.isComposing) return;
      const target = event.target;
      const typing = target instanceof HTMLElement && (
        target.isContentEditable || target.matches('input, textarea, select')
      );
      const togglePressed = Boolean(normalizedToggleKey)
        && !typing
        && !event.repeat
        && !event.metaKey
        && !event.ctrlKey
        && !event.altKey
        && event.key.toLowerCase() === normalizedToggleKey;
      if (event.key === 'Escape' && target instanceof Element && target.closest('[role="combobox"][aria-expanded="true"]')) return;
      if (event.key === 'Escape' || togglePressed) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeRef.current?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0,
      );
      const first = controls[0];
      const last = controls.at(-1);
      const active = document.activeElement;
      if (
        !first || active === panel || !panel.contains(active)
        || (event.shiftKey ? active === first : active === last)
      ) {
        event.preventDefault();
        focusInside(event.shiftKey ? last : first);
      }
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (isTopLayer() && event.target instanceof Node && !panel.contains(event.target)) focusInside();
    };
    const dismiss = () => {
      if (isTopLayer()) closeRef.current?.();
    };
    panel.addEventListener(DISMISS_DRAWER_EVENT, dismiss);
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      panel.removeEventListener(DISMISS_DRAWER_EVENT, dismiss);
      document.removeEventListener('focusin', handleFocusIn);
      updateModalLayersInert(getModalLayers().filter((layer) => layer !== panel));
      releaseRootInert();
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active !== document.body && !panel.contains(active)) return;
        const previousFocus = previousFocusRef.current;
        const top = getModalLayers().at(-1);
        if (previousFocus?.isConnected && !previousFocus.closest('[inert]') && (!top || top.contains(previousFocus))) {
          focusInside(previousFocus);
        } else if (top) {
          focusInside(top);
        }
      });
    };
  }, [closing, panelRef, toggleKey]);

  return { inheritedPaper, closeRef };
}
