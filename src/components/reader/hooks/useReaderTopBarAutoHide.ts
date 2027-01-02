import { useEffect, type MutableRefObject, type RefObject } from 'react';
import type { ActivePanel } from '../readerParts';

const TOPBAR_AUTO_HIDE_MS = 5000;

/**
 * Auto-hides ONLY the reader top bar (back/title/translate bar) 5 seconds after
 * it appears when idle, while staying visible whenever the pointer hovers over it,
 * an editable input inside it is focused, a side panel is open, or source web mode is active.
 */
export function useReaderTopBarAutoHide({
  showTopBar,
  activePanel,
  sourceWebOpen,
  leavingScreen,
  readerSurfaceRef,
  readerHeaderRef,
  topBarAutoHiddenRef,
  setTopBarAutoHidden,
}: {
  showTopBar: boolean;
  activePanel: ActivePanel;
  sourceWebOpen: boolean;
  leavingScreen: boolean;
  readerSurfaceRef: RefObject<HTMLDivElement | null>;
  readerHeaderRef: RefObject<HTMLElement | null>;
  topBarAutoHiddenRef: MutableRefObject<boolean>;
  setTopBarAutoHidden: (hidden: boolean) => void;
}) {
  useEffect(() => {
    if (!showTopBar || activePanel !== 'none' || sourceWebOpen || leavingScreen) {
      return;
    }
    const surface = readerSurfaceRef.current;
    if (!surface) return;

    const isTopBarTarget = (target: EventTarget | null): boolean =>
      target instanceof Element &&
      Boolean(
        readerHeaderRef.current?.contains(target) ||
        target.closest('[data-reader-topbar-zone="true"]'),
      );
    const isEditableTopBarTarget = (target: EventTarget | null): boolean =>
      isTopBarTarget(target) &&
      target instanceof Element &&
      target.matches('input:not([type="range"]), textarea, [contenteditable="true"]');

    let timerId: number | null = null;
    let topBarHovered = Boolean(
      window.matchMedia?.('(hover: hover)').matches && readerHeaderRef.current?.matches(':hover'),
    );
    let topBarInputFocused = isEditableTopBarTarget(document.activeElement);

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleHide = () => {
      clearTimer();
      if (topBarHovered || topBarInputFocused) return;
      timerId = window.setTimeout(() => {
        timerId = null;
        if (topBarHovered || topBarInputFocused) return;
        topBarAutoHiddenRef.current = true;
        setTopBarAutoHidden(true);
      }, TOPBAR_AUTO_HIDE_MS);
    };

    const handlePointerOver = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      if (isTopBarTarget(event.target)) {
        topBarHovered = true;
        clearTimer();
      } else if (topBarHovered) {
        topBarHovered = false;
        scheduleHide();
      }
    };

    const handlePointerOut = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      if (isTopBarTarget(event.target) && !isTopBarTarget(event.relatedTarget)) {
        topBarHovered = false;
        scheduleHide();
      }
    };

    const handleTopBarActivity = (event: Event) => {
      if (isTopBarTarget(event.target)) {
        scheduleHide();
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (isEditableTopBarTarget(event.target)) {
        topBarInputFocused = true;
        clearTimer();
      }
    };

    const handleFocusOut = (event: FocusEvent) => {
      if (topBarInputFocused && !isEditableTopBarTarget(event.target)) {
        topBarInputFocused = false;
        scheduleHide();
      }
    };

    surface.addEventListener('pointerover', handlePointerOver, true);
    surface.addEventListener('pointerout', handlePointerOut, true);
    surface.addEventListener('pointerdown', handleTopBarActivity, true);
    surface.addEventListener('keydown', handleTopBarActivity, true);
    surface.addEventListener('focusin', handleFocusIn, true);
    surface.addEventListener('focusout', handleFocusOut, true);

    scheduleHide();

    return () => {
      clearTimer();
      surface.removeEventListener('pointerover', handlePointerOver, true);
      surface.removeEventListener('pointerout', handlePointerOut, true);
      surface.removeEventListener('pointerdown', handleTopBarActivity, true);
      surface.removeEventListener('keydown', handleTopBarActivity, true);
      surface.removeEventListener('focusin', handleFocusIn, true);
      surface.removeEventListener('focusout', handleFocusOut, true);
    };
  }, [
    showTopBar,
    activePanel,
    sourceWebOpen,
    leavingScreen,
    readerSurfaceRef,
    readerHeaderRef,
    topBarAutoHiddenRef,
    setTopBarAutoHidden,
  ]);
}
