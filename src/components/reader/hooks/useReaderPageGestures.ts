import { useCallback, useEffect, useEffectEvent, useRef, type RefObject } from 'react';
import { smoothVelocity } from '../../../lib/gesturePhysics';
import { triggerHaptic } from '../../../lib/native/haptics';
import {
  bouncePaperBoundary,
  createPaperBoundaryDrag,
  type PaperBoundaryDragController,
  type PaperDragController,
} from '../paperTurn';
import { completedReaderSwipe, readerSwipeDirection } from '../readerSwipe';
import { isIosReaderBackEdge } from '../../../hooks/useIosBackGesture';
import type { ActivePanel } from '../readerParts';

export function isPointOverTextGlyph(clientX: number, clientY: number): boolean {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  }
  if (!node || node.nodeType !== Node.TEXT_NODE) return false;
  const text = node.textContent ?? '';
  if (!text.trim()) return false;
  const len = text.length;
  const probes = [
    Math.max(0, Math.min(len - 1, offset)),
    Math.max(0, Math.min(len - 1, offset - 1)),
  ];
  for (const idx of probes) {
    const charRange = document.createRange();
    charRange.setStart(node, idx);
    charRange.setEnd(node, Math.min(len, idx + 1));
    const r = charRange.getBoundingClientRect();
    if (
      r.width > 0 &&
      r.height > 0 &&
      clientX >= r.left - 4 &&
      clientX <= r.right + 4 &&
      clientY >= r.top - 4 &&
      clientY <= r.bottom + 4
    ) {
      return true;
    }
  }
  return false;
}

function computePhysicalDragWidth(sheetWidth: number) {
  return Math.max(220, sheetWidth);
}

export interface UseReaderPageGesturesOptions {
  isPaginatedMode: boolean;
  activePanel: ActivePanel;
  comicEnabled: boolean;
  hasPicturePages: boolean;
  viewportMetrics: { width: number; height: number };
  pagedSheetRef: RefObject<HTMLDivElement | null>;
  pageDirection: (direction: 'next' | 'prev') => 'next' | 'prev';
  isPageBoundary: (direction: 'next' | 'prev') => boolean;
  startInteractivePageDrag: (dir: 'next' | 'prev', clientY: number) => PaperDragController | undefined;
  nextPageOrChapter: (clientY?: number, useDrag?: boolean) => void;
  prevPageOrChapter: (clientY?: number, useDrag?: boolean) => void;
}

/**
 * Encapsulates all paginated/scroll touch-swipe, mouse-drag, and horizontal
 * trackpad follow-hand wheel turning gestures for `ReaderView`.
 */
export function useReaderPageGestures({
  isPaginatedMode,
  activePanel,
  comicEnabled,
  hasPicturePages,
  viewportMetrics,
  pagedSheetRef,
  pageDirection,
  isPageBoundary,
  startInteractivePageDrag,
  nextPageOrChapter,
  prevPageOrChapter,
}: UseReaderPageGesturesOptions) {
  const touchStartRef = useRef<{
    x: number;
    y: number;
    lockX: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    id: number;
    time: number;
    direction?: 'next' | 'prev';
    paper?: PaperDragController;
    boundary?: PaperBoundaryDragController;
  } | null>(null);

  const pointerDragRef = useRef<{
    x: number;
    y: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    id: number;
    time: number;
    sheetWidth: number;
    axis?: 'horizontal' | 'vertical';
    direction?: 'next' | 'prev';
    paper?: PaperDragController;
    cleanup?: () => void;
  } | null>(null);

  const pagedWheelRef = useRef({
    lastAt: 0,
    delta: 0,
    turnedDirection: 0,
    rawX: 0,
    signedDelta: 0,
    peakVelocity: 0,
    lastStepAbs: 0,
    lastSignedStep: 0,
    decelCount: 0,
    clientY: 0,
    dir: 'next' as 'next' | 'prev',
    paper: undefined as PaperDragController | undefined,
    idleTimer: 0,
  });

  const swipeClickUntil = useRef(0);
  const lastMouseDragArmRef = useRef<{ time: number; x: number; y: number; armed: boolean } | null>(null);

  const cancelPointerDrag = useCallback(() => {
    pointerDragRef.current?.cleanup?.();
    pointerDragRef.current?.paper?.release(false);
    pointerDragRef.current = null;
    document.documentElement.classList.remove('plip-paper-dragging');
  }, []);

  const cancelTouch = useCallback(() => {
    touchStartRef.current?.paper?.release(false);
    touchStartRef.current?.boundary?.release();
    touchStartRef.current = null;
  }, []);

  const cancelAllPageDrags = useCallback(() => {
    touchStartRef.current?.paper?.release(false);
    touchStartRef.current?.boundary?.release();
    touchStartRef.current = null;
    pointerDragRef.current?.cleanup?.();
    pointerDragRef.current?.paper?.release(false);
    pointerDragRef.current = null;
    document.documentElement.classList.remove('plip-paper-dragging');
    const wheel = pagedWheelRef.current;
    if (wheel.idleTimer) {
      window.clearTimeout(wheel.idleTimer);
      wheel.idleTimer = 0;
    }
    wheel.paper?.release(false);
    wheel.paper = undefined;
    wheel.rawX = 0;
    wheel.signedDelta = 0;
  }, []);

  const handlePaginatedWheelNative = useEffectEvent((e: WheelEvent) => {
    if (!isPaginatedMode || activePanel !== 'none' || e.ctrlKey) return;
    const now = performance.now();
    const gesture = pagedWheelRef.current;
    const isHorizontalTrackpad = e.deltaMode === 0 && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.15;
    // A fitted picture has nowhere to scroll; turn in place instead of curling.
    if (hasPicturePages) {
      e.preventDefault();
      if (gesture.paper) {
        gesture.paper.release(false);
        gesture.paper = undefined;
        gesture.rawX = 0;
        gesture.signedDelta = 0;
      }
    }

    if (!hasPicturePages && (isHorizontalTrackpad || gesture.paper)) {
      e.preventDefault();
      const dx = e.deltaX;
      if (dx === 0) return;

      const finishWheelDrag = (commit: boolean, releaseVelocity = 0) => {
        if (gesture.idleTimer) {
          window.clearTimeout(gesture.idleTimer);
          gesture.idleTimer = 0;
        }
        const ctrl = gesture.paper;
        gesture.paper = undefined;
        const dir = gesture.dir;
        const clientY = gesture.clientY;
        const useDrag = ctrl?.release(commit, releaseVelocity) ?? false;
        gesture.rawX = 0;
        gesture.signedDelta = 0;
        gesture.peakVelocity = 0;
        gesture.decelCount = 0;
        gesture.lastStepAbs = 0;
        gesture.lastSignedStep = 0;
        if (commit) {
          gesture.turnedDirection = dir === 'next' ? 1 : -1;
          gesture.lastAt = performance.now();
          if (pageDirection(dir) === 'next') nextPageOrChapter(clientY, useDrag);
          else prevPageOrChapter(clientY, useDrag);
        } else {
          gesture.turnedDirection = 0;
        }
      };

      const dt = Math.max(4, now - gesture.lastAt);
      if (!gesture.paper) {
        if (now - gesture.lastAt > 180) {
          gesture.rawX = 0;
          gesture.turnedDirection = 0;
        }
        gesture.lastAt = now;
        const direction = Math.sign(dx);
        // Absorb the inertial tail of the gesture that just turned a page.
        if (direction === gesture.turnedDirection) {
          gesture.rawX = 0;
          return;
        }
        if (Math.sign(gesture.rawX) !== direction) gesture.rawX = 0;
        gesture.rawX += dx;
        if (Math.abs(gesture.rawX) < 5) return;

        const dir: 'next' | 'prev' = gesture.rawX > 0 ? 'next' : 'prev';
        if (isPageBoundary(dir)) {
          if (Math.abs(gesture.rawX) >= 24) {
            gesture.turnedDirection = direction;
            gesture.rawX = 0;
            bouncePaperBoundary(pagedSheetRef.current, dir);
          }
          return;
        }

        const paper = startInteractivePageDrag(dir, e.clientY);
        if (paper) {
          gesture.paper = paper;
          gesture.dir = dir;
          gesture.clientY = e.clientY;
          gesture.signedDelta = Math.abs(gesture.rawX);
          gesture.peakVelocity = Math.abs(dx) / dt;
          gesture.lastStepAbs = Math.abs(dx);
          gesture.lastSignedStep = Math.abs(dx);
          gesture.decelCount = 0;
        } else {
          if (Math.abs(gesture.rawX) < 34) return;
          gesture.turnedDirection = direction;
          gesture.rawX = 0;
          if (pageDirection(dir) === 'next') nextPageOrChapter(e.clientY);
          else prevPageOrChapter(e.clientY);
          return;
        }
      } else {
        gesture.lastAt = now;
        const signedStep = gesture.dir === 'next' ? dx : -dx;
        const nextSigned = gesture.signedDelta + signedStep;
        if (nextSigned <= 0 && signedStep < -3) {
          finishWheelDrag(false);
          gesture.rawX = dx;
          return;
        }
        gesture.signedDelta = Math.max(0, nextSigned);
        const stepAbs = Math.abs(dx);
        const vel = signedStep / dt;
        if (signedStep < -2) {
          gesture.peakVelocity = 0;
          gesture.decelCount = 0;
        } else {
          if (vel > gesture.peakVelocity) gesture.peakVelocity = vel;
          if (signedStep > 0 && stepAbs < gesture.lastStepAbs * 0.9) {
            gesture.decelCount += 1;
          } else if (stepAbs > gesture.lastStepAbs * 1.05) {
            gesture.decelCount = 0;
          }
        }
        gesture.lastStepAbs = stepAbs;
        gesture.lastSignedStep = signedStep;
      }

      const sheetWidth = viewportMetrics.width || pagedSheetRef.current?.clientWidth || 800;
      const dragSpan = Math.max(220, Math.min(sheetWidth * 0.5, 440));
      const progress = Math.min(0.95, gesture.signedDelta / dragSpan);
      gesture.paper?.move(progress, e.clientY);

      if (
        progress >= 0.68 ||
        (gesture.peakVelocity >= 0.52 && progress >= 0.14 && gesture.decelCount >= 2 && gesture.lastSignedStep > 0)
      ) {
        finishWheelDrag(true, gesture.peakVelocity);
        return;
      }

      if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
      gesture.idleTimer = window.setTimeout(() => {
        if (!gesture.paper) return;
        const finalProgress = Math.max(progress, gesture.paper.progress());
        const shouldCommit =
          finalProgress >= 0.22 ||
          (finalProgress >= 0.08 && gesture.peakVelocity >= 0.38 && gesture.lastSignedStep >= 0);
        finishWheelDrag(shouldCommit, gesture.peakVelocity);
      }, 85);
      return;
    }

    // Discrete vertical wheel or mouse-wheel notches
    const primary = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (primary === 0) return;
    const direction = Math.sign(primary);
    if (now - gesture.lastAt > 150) {
      gesture.delta = 0;
      gesture.turnedDirection = 0;
    }
    gesture.lastAt = now;
    if (direction === gesture.turnedDirection) {
      gesture.delta = 0;
      return;
    }
    if (Math.sign(gesture.delta) !== direction) gesture.delta = 0;
    const units = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewportMetrics.height : 1;
    gesture.delta += primary * units;
    if (Math.abs(gesture.delta) < 32) return;
    gesture.turnedDirection = direction;
    gesture.delta = 0;
    if (direction > 0) nextPageOrChapter(e.clientY);
    else prevPageOrChapter(e.clientY);
  });

  useEffect(() => {
    const sheet = pagedSheetRef.current;
    if (!isPaginatedMode || !sheet) return;
    const onWheel = (event: WheelEvent) => handlePaginatedWheelNative(event);
    sheet.addEventListener('wheel', onWheel, { passive: false });
    return () => sheet.removeEventListener('wheel', onWheel);
  }, [isPaginatedMode, pagedSheetRef]);

  const shouldArmMousePageDrag = useCallback((clientX: number, clientY: number, target: HTMLElement, shiftKey: boolean) => {
    const now = performance.now();
    const cached = lastMouseDragArmRef.current;
    if (cached && now - cached.time < 32 && cached.x === clientX && cached.y === clientY) {
      return cached.armed;
    }
    const armed =
      isPaginatedMode &&
      activePanel === 'none' &&
      !shiftKey &&
      !target.closest('button, a, input, select, textarea, video, [data-annotation-id], [data-footnote-idx]') &&
      (comicEnabled || !target.closest('img')) &&
      Boolean(pagedSheetRef.current) &&
      !isPointOverTextGlyph(clientX, clientY);
    lastMouseDragArmRef.current = { time: now, x: clientX, y: clientY, armed };
    return armed;
  }, [activePanel, comicEnabled, isPaginatedMode, pagedSheetRef]);

  const handlePagedMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (shouldArmMousePageDrag(e.clientX, e.clientY, e.target as HTMLElement, e.shiftKey)) {
      e.preventDefault();
    }
  }, [shouldArmMousePageDrag]);

  const handlePagedPointerMoveNative = useEffectEvent((e: PointerEvent) => {
    const start = pointerDragRef.current;
    if (!start || e.pointerId !== start.id) return;
    if (activePanel !== 'none' || !(e.buttons & 1)) {
      cancelPointerDrag();
      return;
    }
    const now = performance.now();
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    const horizontal = Math.abs(dx);
    const vertical = Math.abs(dy);
    if (!start.axis && Math.max(horizontal, vertical) >= 4) {
      if (vertical > horizontal * 1.35) {
        start.axis = 'vertical';
        start.cleanup?.();
        pointerDragRef.current = null;
        return;
      }
      start.axis = 'horizontal';
      start.direction = dx < 0 ? 'next' : 'prev';
      document.documentElement.classList.add('plip-paper-dragging');
      window.getSelection()?.removeAllRanges();
      start.paper = startInteractivePageDrag(start.direction, e.clientY);
    }
    if (start.axis === 'horizontal') {
      const dt = Math.max(4, now - start.lastTime);
      const stepSigned = start.direction === 'next' ? -(e.clientX - start.lastX) : (e.clientX - start.lastX);
      start.velocity = start.velocity * 0.45 + (stepSigned / dt) * 0.55;
      start.lastX = e.clientX;
      start.lastTime = now;
      const dragWidth = computePhysicalDragWidth(start.sheetWidth);
      const signed = start.direction === 'next' ? -dx : dx;
      start.paper?.move(Math.max(0, signed / dragWidth), e.clientY);
    }
  });

  const handlePagedPointerUpNative = useEffectEvent((e: PointerEvent) => {
    const start = pointerDragRef.current;
    if (!start || e.pointerId !== start.id) return;
    start.cleanup?.();
    pointerDragRef.current = null;
    document.documentElement.classList.remove('plip-paper-dragging');
    if (start.axis !== 'horizontal' || activePanel !== 'none') {
      start.paper?.release(false);
      return;
    }
    const dx = e.clientX - start.x;
    const dir: 'next' | 'prev' = dx < 0 ? 'next' : 'prev';
    const dragWidth = computePhysicalDragWidth(start.sheetWidth);
    const progress = Math.max(0, (start.direction === 'next' ? -dx : dx) / dragWidth);
    const releaseVel = Math.max(0, start.velocity);
    const fastFlick = Math.abs(dx) >= 20 && (releaseVel > 0.32 || Math.abs(dx) / Math.max(1, performance.now() - start.time) > 0.42);
    const commit = (!start.direction || start.direction === dir) && (progress >= 0.16 || (fastFlick && start.velocity >= -0.05));
    start.paper?.move(start.direction === dir ? progress : 0, e.clientY);
    const useDrag = start.paper?.release(commit, releaseVel) ?? false;
    swipeClickUntil.current = performance.now() + 300;
    if (commit) {
      if (isPageBoundary(dir)) {
        bouncePaperBoundary(pagedSheetRef.current, dir);
      } else if (pageDirection(dir) === 'next') {
        nextPageOrChapter(e.clientY, useDrag);
      } else {
        prevPageOrChapter(e.clientY, useDrag);
      }
    }
  });

  const handlePagedPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    const sheet = pagedSheetRef.current;
    if (!sheet) return;
    if (!shouldArmMousePageDrag(e.clientX, e.clientY, e.target as HTMLElement, e.shiftKey)) return;
    const rect = sheet.getBoundingClientRect();
    if (!rect.width) return;
    cancelPointerDrag();
    const now = performance.now();
    const onMove = (ev: PointerEvent) => handlePagedPointerMoveNative(ev);
    const onUp = (ev: PointerEvent) => handlePagedPointerUpNative(ev);
    const onCancel = () => cancelPointerDrag();
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
    };
    pointerDragRef.current = {
      x: e.clientX,
      y: e.clientY,
      lastX: e.clientX,
      lastTime: now,
      velocity: 0,
      id: e.pointerId,
      time: now,
      sheetWidth: rect.width,
      cleanup,
    };
  }, [cancelPointerDrag, pagedSheetRef, shouldArmMousePageDrag]);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    cancelTouch();
    swipeClickUntil.current = 0;
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (
      isPaginatedMode &&
      (isIosReaderBackEdge(touch.clientX) || (e.target as HTMLElement).closest('button, input, select, textarea'))
    ) {
      return;
    }
    const now = performance.now();
    touchStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      lockX: touch.clientX,
      lastX: touch.clientX,
      lastTime: now,
      velocity: 0,
      id: touch.identifier,
      time: now,
    };
  }, [cancelTouch, isPaginatedMode]);

  const handlePagedTouchMove = useCallback((e: React.TouchEvent) => {
    const start = touchStartRef.current;
    if (!start) return;
    const touch = e.touches[0];
    if (e.touches.length !== 1 || touch.identifier !== start.id || activePanel !== 'none') {
      cancelTouch();
      return;
    }
    if (!start.direction) {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) {
        cancelTouch();
        return;
      }
    }
    const now = performance.now();
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (!start.direction) {
      const direction = readerSwipeDirection(dx, dy);
      if (!direction) return;
      start.direction = direction;
      start.lockX = touch.clientX;
      start.lastX = touch.clientX;
      start.lastTime = now;
      start.velocity = 0;
      if (isPageBoundary(direction)) {
        start.boundary = createPaperBoundaryDrag(pagedSheetRef.current, direction);
      } else {
        start.paper = startInteractivePageDrag(direction, start.y);
      }
    }
    const stepSigned = start.direction === 'next' ? -(touch.clientX - start.lastX) : (touch.clientX - start.lastX);
    start.velocity = smoothVelocity(start.velocity, stepSigned, now - start.lastTime);
    start.lastX = touch.clientX;
    start.lastTime = now;
    const lockedDx = touch.clientX - start.lockX;
    const signed = start.direction === 'next' ? -lockedDx : lockedDx;
    if (start.boundary) {
      start.boundary.move(Math.max(0, signed));
      return;
    }
    if (!start.paper) return;
    const sheetWidth = viewportMetrics.width || pagedSheetRef.current?.clientWidth || 400;
    const dragWidth = computePhysicalDragWidth(sheetWidth);
    start.paper.move(Math.max(0, signed / dragWidth), touch.clientY);
  }, [activePanel, cancelTouch, isPageBoundary, pagedSheetRef, startInteractivePageDrag, viewportMetrics.width]);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start) return;
    const touch = Array.from(e.changedTouches).find((t) => t.identifier === start.id);
    if (!touch || e.touches.length > 0 || activePanel !== 'none') {
      start.paper?.release(false);
      start.boundary?.release();
      return;
    }
    if (start.boundary) {
      start.boundary.release();
      swipeClickUntil.current = performance.now() + 300;
      return;
    }
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;

    const elapsed = performance.now() - start.time;
    const sheetWidth = viewportMetrics.width || pagedSheetRef.current?.clientWidth || 400;
    const dragWidth = computePhysicalDragWidth(sheetWidth);
    const dir = start.direction ?? (isPaginatedMode ? completedReaderSwipe(dx, dy, elapsed) : undefined);
    const lockedDx = start.direction ? touch.clientX - start.lockX : dx;
    const signed = dir === 'next' ? -lockedDx : dir === 'prev' ? lockedDx : 0;
    const progress = Math.max(0, signed / dragWidth);
    const avgVelocity = Math.abs(dx) / Math.max(1, elapsed);
    const releaseVel = Math.max(0, start.direction ? start.velocity : avgVelocity);
    const fastFlick = Math.abs(dx) >= 22 && (releaseVel > 0.32 || avgVelocity > 0.42);
    const fallbackSwipe = isPaginatedMode ? completedReaderSwipe(dx, dy, elapsed) : undefined;
    const commit =
      dir !== undefined &&
      (window.getSelection()?.isCollapsed ?? true) &&
      (start.direction
        ? start.velocity >= -0.08 && (progress >= 0.18 || (signed >= 12 && fastFlick))
        : fallbackSwipe !== undefined);
    start.paper?.move(progress, touch.clientY);
    const useDrag = start.paper?.release(commit, releaseVel) ?? false;
    if (commit || start.direction) {
      swipeClickUntil.current = performance.now() + 300;
    }
    if (commit) {
      if (isPageBoundary(dir)) {
        triggerHaptic('light');
        bouncePaperBoundary(pagedSheetRef.current, dir);
      } else if (pageDirection(dir) === 'next') {
        nextPageOrChapter(touch.clientY, useDrag);
      } else {
        prevPageOrChapter(touch.clientY, useDrag);
      }
    }
  }, [
    activePanel,
    isPageBoundary,
    isPaginatedMode,
    nextPageOrChapter,
    pageDirection,
    pagedSheetRef,
    prevPageOrChapter,
    viewportMetrics.width,
  ]);

  return {
    swipeClickUntil,
    cancelTouch,
    cancelAllPageDrags,
    handlePagedMouseDown,
    handlePagedPointerDown,
    handleTouchStart,
    handlePagedTouchMove,
    handleTouchEnd,
  };
}
