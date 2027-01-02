import { useCallback, useEffect, useRef, useState } from 'react';
import { computeSettleDuration, projectInertia, smoothVelocity } from '../../../lib/gesturePhysics';
import type { MediaPlaybackController } from '../../../hooks/useMediaPlayback';
import {
  DEFAULT_VIDEO_RATIO,
  FLOAT_COMPACT_MIN_WIDTH,
  FLOAT_MAX_HEIGHT,
  FLOAT_MAX_WIDTH,
  FLOAT_MIN_HEIGHT,
  FLOAT_MIN_WIDTH,
  fitFloatBoundsToRatio,
  pinchFloatBounds,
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
  /** Optional tap handler when the floating video is tapped without dragging. */
  onTap?: () => void;
}

const PINCH_NEAR_MARGIN_PX = 48;

function pointInRect(x: number, y: number, rect: DOMRect, margin = 0): boolean {
  return x >= rect.left - margin
    && x <= rect.right + margin
    && y >= rect.top - margin
    && y <= rect.bottom + margin;
}

export function useVideoFloatWindow({
  videoRatio,
  controller,
  revealHud,
  onTap,
}: UseVideoFloatWindowOptions) {
  const [floatBounds, setFloatBounds] = useState<FloatBounds>(() => readFloatBounds(DEFAULT_VIDEO_RATIO));
  const floatBoundsRef = useRef(floatBounds);
  floatBoundsRef.current = floatBounds;
  const preferredFloatWidthRef = useRef(floatBounds.width);
  /** Once the user explicitly pinches/zooms/resizes on this viewport, preserve that size across mobile visualViewport resizes. */
  const userSizedRef = useRef(false);
  const floatElRef = useRef<HTMLDivElement | null>(null);
  const videoRatioRef = useRef(videoRatio);
  videoRatioRef.current = videoRatio;
  const dragRef = useRef<{
    x: number;
    y: number;
    left: number;
    top: number;
    lastX: number;
    lastY: number;
    lastTime: number;
    vx: number;
    vy: number;
    dx: number;
    dy: number;
    moved: boolean;
    fromGrip: boolean;
  } | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const glideAnimRef = useRef<Animation | null>(null);
  const resizeRef = useRef<{
    corner: ResizeCorner;
    startX: number;
    startY: number;
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const pinchRef = useRef<{
    origin: FloatBounds;
    startDistance: number;
    startMid: { x: number; y: number };
  } | null>(null);
  const pinchActiveRef = useRef(false);
  const lastPinchEndAtRef = useRef(0);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const revealHudRef = useRef(revealHud);
  revealHudRef.current = revealHud;
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;

  const cancelDragAndResize = useCallback(() => {
    dragRef.current = null;
    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;
    if (glideAnimRef.current) {
      glideAnimRef.current.cancel();
      glideAnimRef.current = null;
      floatElRef.current?.style.removeProperty('transform');
    }
    resizeRef.current = null;
  }, []);

  // Clean up any active global pointer listeners if the player unmounts mid-drag.
  useEffect(() => () => {
    cancelDragAndResize();
  }, [cancelDragAndResize]);

  // Two-finger pinch-to-zoom (with simultaneous pan) on touch devices.
  // Listens on window with non-passive touch handlers so the second finger can
  // land slightly outside a compact mobile PiP box and still pinch cleanly.
  useEffect(() => {
    const startPinchFromTouches = (touches: TouchList, rect: DOMRect) => {
      const t0 = touches[0]!;
      const t1 = touches[1]!;
      cancelDragAndResize();
      pinchActiveRef.current = true;
      pinchRef.current = {
        origin: {
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        startDistance: Math.max(12, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)),
        startMid: {
          x: (t0.clientX + t1.clientX) / 2,
          y: (t0.clientY + t1.clientY) / 2,
        },
      };
    };

    const onTouchStart = (event: TouchEvent) => {
      const box = floatElRef.current;
      if (!box || !box.isConnected || box.classList.contains('plip-video-float-mini')) return;
      if (event.touches.length < 2) return;
      const rect = box.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const t0 = event.touches[0]!;
      const t1 = event.touches[1]!;
      const t0Inside = box.contains(t0.target as Node | null) || pointInRect(t0.clientX, t0.clientY, rect, 4);
      const t1Inside = box.contains(t1.target as Node | null) || pointInRect(t1.clientX, t1.clientY, rect, 4);
      const t0Near = t0Inside || pointInRect(t0.clientX, t0.clientY, rect, PINCH_NEAR_MARGIN_PX);
      const t1Near = t1Inside || pointInRect(t1.clientX, t1.clientY, rect, PINCH_NEAR_MARGIN_PX);
      if (!(t0Inside || t1Inside) || !(t0Near && t1Near)) return;
      event.preventDefault();
      startPinchFromTouches(event.touches, rect);
    };

    let pinchRaf = 0;
    let pendingPinchBounds: FloatBounds | null = null;

    const flushPinchFrame = () => {
      pinchRaf = 0;
      const box = floatElRef.current;
      const next = pendingPinchBounds;
      if (!box || !next) return;
      box.style.left = `${next.left}px`;
      box.style.top = `${next.top}px`;
      box.style.width = `${next.width}px`;
      box.style.height = `${next.height}px`;
    };

    const onTouchMove = (event: TouchEvent) => {
      const pinch = pinchRef.current;
      if (!pinch) {
        if (pinchActiveRef.current) event.preventDefault();
        return;
      }
      if (event.touches.length < 2) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const t0 = event.touches[0]!;
      const t1 = event.touches[1]!;
      const dist = Math.max(12, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
      const next = pinchFloatBounds(
        pinch.origin,
        pinch.startMid,
        {
          x: (t0.clientX + t1.clientX) / 2,
          y: (t0.clientY + t1.clientY) / 2,
        },
        dist / pinch.startDistance,
        videoRatioRef.current,
        window.innerWidth,
        window.innerHeight,
      );
      userSizedRef.current = true;
      preferredFloatWidthRef.current = next.width;
      floatBoundsRef.current = next;
      pendingPinchBounds = next;
      if (!pinchRaf) pinchRaf = window.requestAnimationFrame(flushPinchFrame);
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (!pinchActiveRef.current) return;
      if (pinchRaf) {
        window.cancelAnimationFrame(pinchRaf);
        pinchRaf = 0;
        flushPinchFrame();
      }
      if (pinchRef.current && event.touches.length < 2) {
        pinchRef.current = null;
        pendingPinchBounds = null;
        setFloatBounds(floatBoundsRef.current);
        writeFloatBounds(floatBoundsRef.current);
        lastPinchEndAtRef.current = performance.now();
      }
      if (event.touches.length === 0) {
        pinchActiveRef.current = false;
        lastPinchEndAtRef.current = performance.now();
      }
    };

    const onClickCapture = (event: MouseEvent) => {
      if (!pinchActiveRef.current && performance.now() - lastPinchEndAtRef.current >= 180) return;
      const box = floatElRef.current;
      if (!box || !box.contains(event.target as Node | null)) return;
      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });
    window.addEventListener('click', onClickCapture, { capture: true });
    return () => {
      if (pinchRaf) window.cancelAnimationFrame(pinchRaf);
      window.removeEventListener('touchstart', onTouchStart, true);
      window.removeEventListener('touchmove', onTouchMove, true);
      window.removeEventListener('touchend', onTouchEnd, true);
      window.removeEventListener('touchcancel', onTouchEnd, true);
      window.removeEventListener('click', onClickCapture, true);
    };
  }, [cancelDragAndResize]);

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
          userSizedRef.current,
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
    if (pinchActiveRef.current || performance.now() - lastPinchEndAtRef.current < 150) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const box = floatElRef.current;
    const rect = box?.getBoundingClientRect();
    if (!box || !rect) return;
    activeDragCleanupRef.current?.();

    // Catch any running inertial glide mid-flight seamlessly under the finger.
    if (glideAnimRef.current) {
      glideAnimRef.current.cancel();
      glideAnimRef.current = null;
      const liveLeft = Math.round(rect.left);
      const liveTop = Math.round(rect.top);
      box.style.left = `${liveLeft}px`;
      box.style.top = `${liveTop}px`;
      box.style.removeProperty('transform');
      const liveBounds: FloatBounds = {
        left: liveLeft,
        top: liveTop,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      floatBoundsRef.current = liveBounds;
      setFloatBounds(liveBounds);
    }

    const startTime = performance.now();
    const originLeft = Math.round(rect.left);
    const originTop = Math.round(rect.top);
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    const isTouchPointer = event.pointerType === 'touch';

    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      left: originLeft,
      top: originTop,
      lastX: event.clientX,
      lastY: event.clientY,
      lastTime: startTime,
      vx: 0,
      vy: 0,
      dx: 0,
      dy: 0,
      moved: false,
      fromGrip,
    };

    let dragRaf = 0;
    const paintDrag = () => {
      dragRaf = 0;
      const drag = dragRef.current;
      if (!drag) return;
      box.style.transform = `translate3d(${drag.dx}px, ${drag.dy}px, 0)`;
    };

    const clampOrigin = (nextLeft: number, nextTop: number) => ({
      left: Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, nextLeft))),
      top: Math.round(Math.max(8, Math.min(window.innerHeight - height - 8, nextTop))),
    });

    const onMove = (move: PointerEvent) => {
      if (pinchActiveRef.current) return;
      const drag = dragRef.current;
      if (!drag) return;
      const now = performance.now();
      const rawDx = move.clientX - drag.x;
      const rawDy = move.clientY - drag.y;
      if (!drag.moved && Math.hypot(rawDx, rawDy) < 6) return;
      drag.moved = true;
      drag.vx = smoothVelocity(drag.vx, move.clientX - drag.lastX, now - drag.lastTime);
      drag.vy = smoothVelocity(drag.vy, move.clientY - drag.lastY, now - drag.lastTime);
      drag.lastX = move.clientX;
      drag.lastY = move.clientY;
      drag.lastTime = now;

      const clamped = clampOrigin(drag.left + rawDx, drag.top + rawDy);
      drag.dx = clamped.left - drag.left;
      drag.dy = clamped.top - drag.top;
      if (!dragRaf) dragRaf = window.requestAnimationFrame(paintDrag);
    };

    const cleanup = () => {
      if (dragRaf) {
        window.cancelAnimationFrame(dragRaf);
        dragRaf = 0;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (activeDragCleanupRef.current === cleanup) {
        activeDragCleanupRef.current = null;
      }
    };

    const commitFinalBounds = (finalBounds: FloatBounds) => {
      box.style.left = `${finalBounds.left}px`;
      box.style.top = `${finalBounds.top}px`;
      box.style.removeProperty('transform');
      floatBoundsRef.current = finalBounds;
      setFloatBounds(finalBounds);
      writeFloatBounds(finalBounds);
    };

    const onUp = () => {
      const drag = dragRef.current;
      dragRef.current = null;
      cleanup();
      if (pinchActiveRef.current || performance.now() - lastPinchEndAtRef.current < 150) {
        box.style.removeProperty('transform');
        return;
      }
      if (!drag || !drag.moved) {
        box.style.removeProperty('transform');
        if (drag && !drag.fromGrip) {
          if (onTapRef.current) {
            onTapRef.current();
          } else {
            revealHudRef.current();
            controllerRef.current?.toggle();
          }
        }
        return;
      }

      const inertiaX = isTouchPointer ? projectInertia(drag.vx, 120, 150) : 0;
      const inertiaY = isTouchPointer ? projectInertia(drag.vy, 120, 150) : 0;
      const target = clampOrigin(drag.left + drag.dx + inertiaX, drag.top + drag.dy + inertiaY);
      const finalDx = target.left - drag.left;
      const finalDy = target.top - drag.top;
      const finalBounds: FloatBounds = { left: target.left, top: target.top, width, height };
      const glideDistance = Math.hypot(finalDx - drag.dx, finalDy - drag.dy);

      if (
        glideDistance > 2 &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        const speed = Math.hypot(drag.vx, drag.vy);
        const duration = computeSettleDuration({
          remainingPx: glideDistance,
          velocityPxPerMs: speed,
          minMs: 250,
          maxMs: 440,
          baseSpeedPxPerMs: 0.36,
        });
        const anim = box.animate(
          [
            { transform: `translate3d(${drag.dx}px, ${drag.dy}px, 0)` },
            { transform: `translate3d(${finalDx}px, ${finalDy}px, 0)` },
          ],
          { duration, easing: 'cubic-bezier(0.22, 0.86, 0.24, 1)', fill: 'forwards' },
        );
        glideAnimRef.current = anim;
        const finishGlide = () => {
          if (glideAnimRef.current !== anim) return;
          glideAnimRef.current = null;
          anim.cancel();
          commitFinalBounds(finalBounds);
        };
        void anim.finished.then(finishGlide, () => {
          // Interrupted by a new drag or unmount.
        });
      } else {
        commitFinalBounds(finalBounds);
      }
    };
    activeDragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    event.preventDefault();
  }, []);

  const onResizeStart = useCallback((corner: ResizeCorner, event: React.PointerEvent) => {
    if (pinchActiveRef.current) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.stopPropagation();
    const rect = floatElRef.current?.getBoundingClientRect();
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
    if (pinchActiveRef.current) return;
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
    userSizedRef.current = true;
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
    userSizedRef.current = true;
    preferredFloatWidthRef.current = next.width;
    floatBoundsRef.current = next;
    setFloatBounds(next);
    writeFloatBounds(next);
  }, [videoRatio]);

  const maxZoomWidth = Math.round(
    Math.max(
      FLOAT_COMPACT_MIN_WIDTH,
      Math.min(
        FLOAT_MAX_WIDTH,
        FLOAT_MAX_HEIGHT * videoRatio,
        typeof window === 'undefined' ? FLOAT_MAX_WIDTH : window.innerWidth - 16,
        typeof window === 'undefined' ? FLOAT_MAX_HEIGHT * videoRatio : (window.innerHeight - 16) * videoRatio,
      ),
    ),
  );
  const narrowViewport = typeof window !== 'undefined' && window.innerWidth < 640;
  const minZoomWidth = Math.round(
    Math.min(
      maxZoomWidth,
      narrowViewport ? FLOAT_COMPACT_MIN_WIDTH : Math.max(FLOAT_MIN_WIDTH, FLOAT_MIN_HEIGHT * videoRatio),
    ),
  );
  const canZoomIn = floatBounds.width < maxZoomWidth;
  const canZoomOut = floatBounds.width > minZoomWidth;

  return {
    floatRef: floatElRef,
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
