import { useEffect, useEffectEvent, useRef, type MutableRefObject, type PointerEvent, type RefObject, type TouchEvent } from 'react';
import { isIosReaderBackEdge } from '../../../hooks/useIosBackGesture';
import { smoothVelocity } from '../../../lib/gesturePhysics';
import {
  bouncePaperBoundary,
  createPaperBoundaryDrag,
  type PaperBoundaryDragController,
  type PaperDragController,
} from '../paperTurn';
import { completedReaderSwipe, readerSwipeDirection } from '../readerSwipe';

export function isPdfGestureBlockedTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(
    target.closest('button, a, input, textarea, select, [data-pdf-anno-id]'),
  );
}

/** A drag that starts on a PDF text glyph is a selection, not a page turn. */
function pointerOnPdfGlyph(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(
    target.closest('.plip-pdf-text-layer span')?.textContent?.trim(),
  );
}

export interface UsePdfPageGesturesOptions {
  frameRef: RefObject<HTMLDivElement | null>;
  paperSheetRef: RefObject<HTMLDivElement | null>;
  displayedPageRef: MutableRefObject<number | null>;
  pdfCountRef: MutableRefObject<number>;
  startPdfDrag: (dir: 'next' | 'prev', clientY: number) => PaperDragController | undefined;
  requestPageTurn: (dir: 'next' | 'prev', clientY?: number, fromDrag?: boolean) => void;
  extractPdfSelection: () => void;
  onClearError: () => void;
}

export function usePdfPageGestures({
  frameRef,
  paperSheetRef,
  displayedPageRef,
  pdfCountRef,
  startPdfDrag,
  requestPageTurn,
  extractPdfSelection,
  onClearError,
}: UsePdfPageGesturesOptions) {
  const pageDrag = useRef<{ paper?: PaperDragController; dir?: 'next' | 'prev' } | null>(null);
  const touchStart = useRef<{ x: number; y: number; pointerId: number; time: number; sheetWidth: number } | null>(null);
  const touchSwipe = useRef<{
    x: number;
    y: number;
    lockX: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    id: number;
    time: number;
    sheetWidth: number;
    dir?: 'next' | 'prev';
    paper?: PaperDragController;
    boundary?: PaperBoundaryDragController;
  } | null>(null);
  const swiped = useRef(false);
  const swipeClickUntil = useRef(0);

  const atPdfBoundary = (dir: 'next' | 'prev') => {
    const current = displayedPageRef.current;
    if (current === null) return true;
    const count = pdfCountRef.current;
    return dir === 'prev' ? current <= 1 : count > 0 && current >= count;
  };

  const startPdfDragEvent = useEffectEvent((dir: 'next' | 'prev', clientY: number) =>
    startPdfDrag(dir, clientY),
  );

  const turnFromGesture = useEffectEvent((direction: number, clientY: number, fromDrag = false) => {
    const dir: 'next' | 'prev' = direction > 0 ? 'next' : 'prev';
    if (atPdfBoundary(dir)) {
      bouncePaperBoundary(paperSheetRef.current, dir);
      return;
    }
    onClearError();
    requestPageTurn(dir, clientY, fromDrag);
  });

  // Trackpad follow-hand wheel gesture: one flick turns a single page and absorbs inertia tail.
  const wheelGesture = useRef({
    lastAt: 0,
    delta: 0,
    turnedDirection: 0,
    paper: undefined as PaperDragController | undefined,
    dir: undefined as 'next' | 'prev' | undefined,
    progress: 0,
    idleTimer: 0,
    velocity: 0,
  });

  const settleWheel = useEffectEvent((commit: boolean, clientY: number) => {
    const gesture = wheelGesture.current;
    if (gesture.idleTimer) {
      window.clearTimeout(gesture.idleTimer);
      gesture.idleTimer = 0;
    }
    const paper = gesture.paper;
    const dir = gesture.dir;
    gesture.paper = undefined;
    gesture.dir = undefined;
    const velocity = gesture.velocity;
    gesture.velocity = 0;
    gesture.progress = 0;
    gesture.delta = 0;
    if (!paper || !dir) return;
    const useDrag = paper.release(commit, Math.max(0, velocity));
    if (!commit) {
      gesture.turnedDirection = 0;
      return;
    }
    gesture.turnedDirection = dir === 'next' ? 1 : -1;
    gesture.lastAt = performance.now();
    turnFromGesture(gesture.turnedDirection, clientY, useDrag);
  });

  useEffect(() => {
    const node = frameRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      const gesture = wheelGesture.current;
      const now = performance.now();
      const primary = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (primary === 0) return;
      const direction = Math.sign(primary);
      if (!gesture.paper && now - gesture.lastAt > 180) {
        gesture.delta = 0;
        gesture.turnedDirection = 0;
      }
      gesture.lastAt = now;
      if (gesture.paper && gesture.dir) {
        const signed = gesture.dir === 'next' ? primary : -primary;
        const span = Math.max(220, Math.min((node.clientWidth || 800) * 0.5, 440));
        const next = gesture.progress + signed / span;
        if (next <= 0 && signed < -1) {
          settleWheel(false, event.clientY);
          return;
        }
        gesture.progress = Math.min(0.96, Math.max(0, next));
        gesture.velocity = gesture.velocity * 0.45 + signed * 0.55;
        gesture.paper.move(gesture.progress, event.clientY);
        if (gesture.progress >= 0.72) {
          settleWheel(true, event.clientY);
          return;
        }
        if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
        gesture.idleTimer = window.setTimeout(() => settleWheel(gesture.progress >= 0.18, event.clientY), 90);
        return;
      }
      if (direction === gesture.turnedDirection) return;
      if (Math.sign(gesture.delta) !== direction) gesture.delta = 0;
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1;
      gesture.delta += primary * units;
      if (Math.abs(gesture.delta) < 10) return;
      const dir: 'next' | 'prev' = direction > 0 ? 'next' : 'prev';
      if (atPdfBoundary(dir)) {
        gesture.turnedDirection = direction;
        gesture.delta = 0;
        bouncePaperBoundary(paperSheetRef.current, dir);
        return;
      }
      const paper = startPdfDragEvent(dir, event.clientY);
      if (!paper) {
        if (Math.abs(gesture.delta) < 32) return;
        gesture.turnedDirection = direction;
        gesture.delta = 0;
        turnFromGesture(direction, event.clientY);
        return;
      }
      gesture.paper = paper;
      gesture.dir = dir;
      gesture.progress = Math.min(0.24, Math.abs(gesture.delta) / 220);
      gesture.delta = 0;
      paper.move(gesture.progress, event.clientY);
      if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
      gesture.idleTimer = window.setTimeout(() => settleWheel(gesture.progress >= 0.18, event.clientY), 90);
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      node.removeEventListener('wheel', onWheel);
      const gesture = wheelGesture.current;
      if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
      gesture.paper?.release(false);
      gesture.paper = undefined;
      touchSwipe.current?.paper?.release(false);
      touchSwipe.current?.boundary?.release();
      touchSwipe.current = null;
      pageDrag.current?.paper?.release(false);
      pageDrag.current = null;
    };
  }, [frameRef, paperSheetRef]);

  const handleTouchSwipeStart = (event: TouchEvent<HTMLDivElement>) => {
    touchSwipe.current?.paper?.release(false);
    touchSwipe.current?.boundary?.release();
    touchSwipe.current = null;
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (isPdfGestureBlockedTarget(event.target) || isIosReaderBackEdge(touch.clientX)) return;
    const now = performance.now();
    touchSwipe.current = {
      x: touch.clientX,
      y: touch.clientY,
      lockX: touch.clientX,
      lastX: touch.clientX,
      lastTime: now,
      velocity: 0,
      id: touch.identifier,
      time: now,
      sheetWidth: paperSheetRef.current?.clientWidth || 400,
    };
  };

  const handleTouchSwipeMove = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchSwipe.current;
    if (!start) return;
    if (event.touches.length !== 1) {
      start.paper?.release(false);
      start.boundary?.release();
      touchSwipe.current = null;
      return;
    }
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      start.paper?.release(false);
      start.boundary?.release();
      touchSwipe.current = null;
      return;
    }
    const touch = Array.from(event.touches).find((item) => item.identifier === start.id);
    if (!touch) return;
    const now = performance.now();
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (!start.dir) {
      const direction = readerSwipeDirection(dx, dy);
      if (!direction) return;
      start.dir = direction;
      start.lockX = touch.clientX;
      start.lastX = touch.clientX;
      start.lastTime = now;
      start.velocity = 0;
      if (atPdfBoundary(direction)) {
        start.boundary = createPaperBoundaryDrag(paperSheetRef.current, direction);
      } else {
        start.paper = startPdfDrag(direction, start.y);
      }
    }
    const stepSigned = start.dir === 'next' ? -(touch.clientX - start.lastX) : (touch.clientX - start.lastX);
    start.velocity = smoothVelocity(start.velocity, stepSigned, now - start.lastTime);
    start.lastX = touch.clientX;
    start.lastTime = now;
    const lockedDx = touch.clientX - start.lockX;
    const signed = start.dir === 'next' ? -lockedDx : lockedDx;
    if (start.boundary) {
      start.boundary.move(Math.max(0, signed));
      return;
    }
    if (!start.paper) return;
    const width = start.sheetWidth;
    const progress = Math.max(0, signed) / Math.max(180, width * 0.9);
    start.paper.move(Math.min(0.96, progress), touch.clientY);
  };

  const handleTouchSwipeEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchSwipe.current;
    touchSwipe.current = null;
    requestAnimationFrame(extractPdfSelection);
    if (!start) return;
    const touch = Array.from(event.changedTouches).find((item) => item.identifier === start.id);
    if (!touch || event.touches.length > 0) {
      start.paper?.release(false);
      start.boundary?.release();
      return;
    }
    if (start.boundary) {
      start.boundary.release();
      swiped.current = true;
      swipeClickUntil.current = performance.now() + 320;
      return;
    }
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const elapsed = performance.now() - start.time;
    const moved = Math.hypot(dx, dy) > 12;
    if (moved) {
      swiped.current = true;
      swipeClickUntil.current = performance.now() + 320;
    }
    const hasSelection = Boolean(window.getSelection()?.toString().trim());
    const width = start.sheetWidth;
    const lockedDx = start.dir ? touch.clientX - start.lockX : dx;
    const signed = start.dir === 'next' ? -lockedDx : start.dir === 'prev' ? lockedDx : 0;
    const progress = Math.max(0, signed) / Math.max(180, width * 0.9);
    const avgVelocity = Math.abs(dx) / Math.max(1, elapsed);
    const releaseVel = Math.max(0, start.dir ? start.velocity : avgVelocity);
    const fastFlick = Math.abs(dx) >= 22 && (releaseVel > 0.32 || avgVelocity > 0.42);
    const fallbackDirection = completedReaderSwipe(dx, dy, elapsed);
    if (start.paper && start.dir) {
      const commit = !hasSelection && start.velocity >= -0.08 && (progress >= 0.18 || (signed >= 12 && fastFlick));
      start.paper.move(Math.min(0.96, progress), touch.clientY);
      const useDrag = start.paper.release(commit, releaseVel);
      if (commit) turnFromGesture(start.dir === 'next' ? 1 : -1, start.y, useDrag);
      return;
    }
    if (!hasSelection && fallbackDirection) turnFromGesture(fallbackDirection === 'next' ? 1 : -1, start.y);
  };

  const handleTouchSwipeCancel = () => {
    touchSwipe.current?.paper?.release(false);
    touchSwipe.current?.boundary?.release();
    touchSwipe.current = null;
  };

  const handleSwipeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    swiped.current = false;
    pageDrag.current?.paper?.release(false);
    pageDrag.current = null;
    if (isPdfGestureBlockedTarget(event.target)) {
      touchStart.current = null;
      return;
    }
    const mouse =
      (event.pointerType === 'mouse' || event.pointerType === 'pen') &&
      event.button === 0 &&
      !event.shiftKey &&
      !pointerOnPdfGlyph(event.target);
    if (!mouse) {
      touchStart.current = null;
      return;
    }
    touchStart.current = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
      time: performance.now(),
      sheetWidth: paperSheetRef.current?.clientWidth || 800,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleSwipeMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    let drag = pageDrag.current;
    if (!drag) {
      const direction = readerSwipeDirection(dx, dy);
      if (!direction) return;
      drag = {
        dir: direction,
        paper: atPdfBoundary(direction) ? undefined : startPdfDrag(direction, start.y),
      };
      pageDrag.current = drag;
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    }
    if (!drag.paper || !drag.dir) return;
    const width = start.sheetWidth;
    const progress = Math.max(0, drag.dir === 'next' ? -dx : dx) / Math.max(220, width);
    drag.paper.move(Math.min(0.98, progress), event.clientY);
  };

  const releaseSwipeCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleSwipeEnd = (event: PointerEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    touchStart.current = null;
    releaseSwipeCapture(event);
    const drag = pageDrag.current;
    pageDrag.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    swiped.current = Math.hypot(dx, dy) > 12;
    const hasSelection = Boolean(window.getSelection()?.toString().trim());
    const direction = completedReaderSwipe(dx, dy, performance.now() - start.time);
    if (drag?.paper) {
      const commit = !hasSelection && direction === drag.dir;
      const useDrag = drag.paper.release(commit);
      if (commit && direction) turnFromGesture(direction === 'next' ? 1 : -1, start.y, useDrag);
      return;
    }
    if (!hasSelection && direction) turnFromGesture(direction === 'next' ? 1 : -1, start.y);
  };

  const handleSwipeCancel = (event: PointerEvent<HTMLDivElement>) => {
    touchStart.current = null;
    pageDrag.current?.paper?.release(false);
    pageDrag.current = null;
    releaseSwipeCapture(event);
  };

  return {
    swipedRef: swiped,
    swipeClickUntilRef: swipeClickUntil,
    turnFromGesture,
    handleTouchSwipeStart,
    handleTouchSwipeMove,
    handleTouchSwipeEnd,
    handleTouchSwipeCancel,
    handleSwipeStart,
    handleSwipeMove,
    handleSwipeEnd,
    handleSwipeCancel,
  };
}
