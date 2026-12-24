import { useCallback, useEffect, useRef, useState } from 'react';
import type { MediaPlaybackController } from '../../../hooks/useMediaPlayback';
import {
  DEFAULT_VIDEO_RATIO,
  FLOAT_MAX_HEIGHT,
  FLOAT_MAX_WIDTH,
  FLOAT_MIN_HEIGHT,
  FLOAT_MIN_WIDTH,
  fitFloatBoundsToRatio,
  readFloatBounds,
  reflowFloatBoundsForViewport,
  resizeFloatBoundsFromCorner,
  sameFloatBounds,
  writeFloatBounds,
  zoomFloatBounds,
  type FloatBounds,
  type ResizeCorner,
} from '../videoFloatGeometry';

export interface UseVideoFloatWindowOptions {
  videoRatio: number;
  controller: MediaPlaybackController;
  revealHud: () => void;
}

export function useVideoFloatWindow({
  videoRatio,
  controller,
  revealHud,
}: UseVideoFloatWindowOptions) {
  const [floatBounds, setFloatBounds] = useState<FloatBounds>(() => readFloatBounds(DEFAULT_VIDEO_RATIO));
  const floatBoundsRef = useRef(floatBounds);
  floatBoundsRef.current = floatBounds;
  const preferredFloatWidthRef = useRef(floatBounds.width);
  const floatRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; left: number; top: number; moved: boolean; fromGrip: boolean } | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const resizeRef = useRef<{
    corner: ResizeCorner;
    startX: number;
    startY: number;
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const revealHudRef = useRef(revealHud);
  revealHudRef.current = revealHud;

  // Clean up any active global pointer listeners if the player unmounts mid-drag.
  useEffect(() => () => {
    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;
  }, []);

  // Snap the floating window to the video's own shape once the media reports it.
  useEffect(() => {
    const next = fitFloatBoundsToRatio(floatBoundsRef.current, videoRatio, window.innerWidth, window.innerHeight);
    if (!sameFloatBounds(floatBoundsRef.current, next)) {
      floatBoundsRef.current = next;
      setFloatBounds(next);
    }
    writeFloatBounds(next);
  }, [videoRatio]);

  // Reflow whenever the app window changes size so the floating video stays inside the viewport.
  useEffect(() => {
    const reflow = () => {
      setFloatBounds((previous) => {
        const next = reflowFloatBoundsForViewport(
          previous,
          preferredFloatWidthRef.current,
          videoRatio,
          window.innerWidth,
          window.innerHeight,
        );
        return sameFloatBounds(previous, next) ? previous : next;
      });
    };
    reflow();
    window.addEventListener('resize', reflow);
    window.visualViewport?.addEventListener('resize', reflow);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reflow) : null;
    observer?.observe(document.documentElement);
    return () => {
      window.removeEventListener('resize', reflow);
      window.visualViewport?.removeEventListener('resize', reflow);
      observer?.disconnect();
    };
  }, [videoRatio]);

  const onDragStart = useCallback((event: React.PointerEvent, fromGrip: boolean) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const rect = floatRef.current?.getBoundingClientRect();
    if (!rect) return;
    activeDragCleanupRef.current?.();
    dragRef.current = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false, fromGrip };
    const { width, height } = rect;
    const onMove = (move: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = move.clientX - drag.x;
      const dy = move.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      drag.moved = true;
      const next: FloatBounds = {
        left: Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, drag.left + dx))),
        top: Math.round(Math.max(8, Math.min(window.innerHeight - height - 8, drag.top + dy))),
        width: Math.round(width),
        height: Math.round(height),
      };
      floatBoundsRef.current = next;
      setFloatBounds(next);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (activeDragCleanupRef.current === cleanup) {
        activeDragCleanupRef.current = null;
      }
    };
    const onUp = () => {
      const drag = dragRef.current;
      dragRef.current = null;
      cleanup();
      writeFloatBounds(floatBoundsRef.current);
      if (drag && !drag.moved && !drag.fromGrip) {
        revealHudRef.current();
        controllerRef.current?.toggle();
      }
    };
    activeDragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    event.preventDefault();
  }, []);

  const onResizeStart = useCallback((corner: ResizeCorner, event: React.PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.stopPropagation();
    const rect = floatRef.current?.getBoundingClientRect();
    if (!rect) return;
    resizeRef.current = {
      corner,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }, []);

  const onResizeMove = useCallback((event: React.PointerEvent) => {
    const r = resizeRef.current;
    if (!r) return;
    const next = resizeFloatBoundsFromCorner(
      r,
      r.corner,
      event.clientX - r.startX,
      event.clientY - r.startY,
      videoRatio,
      window.innerWidth,
      window.innerHeight,
    );
    preferredFloatWidthRef.current = next.width;
    floatBoundsRef.current = next;
    setFloatBounds(next);
  }, [videoRatio]);

  const onResizeEnd = useCallback(() => {
    resizeRef.current = null;
    writeFloatBounds(floatBoundsRef.current);
  }, []);

  const zoomBy = useCallback((factor: number) => {
    const next = zoomFloatBounds(
      floatBoundsRef.current,
      factor,
      videoRatio,
      window.innerWidth,
      window.innerHeight,
    );
    preferredFloatWidthRef.current = next.width;
    floatBoundsRef.current = next;
    setFloatBounds(next);
    writeFloatBounds(next);
  }, [videoRatio]);

  const maxZoomWidth = Math.round(
    Math.max(
      140,
      Math.min(
        FLOAT_MAX_WIDTH,
        FLOAT_MAX_HEIGHT * videoRatio,
        typeof window === 'undefined' ? FLOAT_MAX_WIDTH : window.innerWidth - 16,
        typeof window === 'undefined' ? FLOAT_MAX_HEIGHT * videoRatio : (window.innerHeight - 16) * videoRatio,
      ),
    ),
  );
  const canZoomIn = floatBounds.width < maxZoomWidth;
  const canZoomOut = floatBounds.width > Math.round(Math.max(FLOAT_MIN_WIDTH, FLOAT_MIN_HEIGHT * videoRatio));

  return {
    floatRef,
    floatBounds,
    canZoomIn,
    canZoomOut,
    onDragStart,
    onResizeStart,
    onResizeMove,
    onResizeEnd,
    zoomBy,
  };
}
