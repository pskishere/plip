import {
  computeCriticalSpringDurationMs,
  computeSpringStepCount,
  sampleCriticalSpringValues,
} from '../components/reader/paperSpring';
import { triggerHaptic } from './native/haptics';

export type SwipeDismissAxis = 'bottom' | 'left' | 'right';

/**
 * Smooth asymptotic rubber-band resistance (slope = 1 at 0, bounded at `maxTravel`).
 * Used for overscrolling sheets, drawers, pull-to-refresh, and page boundaries so
 * pulling against a limit always feels elastic rather than frozen.
 */
export function dampedRubberBand(distancePx: number, maxTravelPx: number, scalePx: number): number {
  if (!Number.isFinite(distancePx) || distancePx <= 0 || maxTravelPx <= 0 || scalePx <= 0) return 0;
  return maxTravelPx * (1 - Math.exp(-distancePx / scalePx));
}

/**
 * Exponentially smoothed instantaneous velocity (px/ms) with safe dt clamping so
 * 120Hz/240Hz digitizers and duplicate-timestamp events stay noise-free.
 */
export function smoothVelocity(previous: number, deltaPx: number, dtMs: number, alpha = 0.55): number {
  if (!Number.isFinite(deltaPx)) return previous;
  const clampedDt = Math.max(4, Math.min(80, Number.isFinite(dtMs) ? dtMs : 16));
  const instant = deltaPx / clampedDt;
  if (!Number.isFinite(previous)) return instant;
  return previous * (1 - alpha) + instant * alpha;
}

export interface SwipeCommitInput {
  /** Signed travel along the dismiss direction (positive = towards dismissal). */
  offsetPx: number;
  /** Smoothed release velocity along the dismiss direction (px/ms, positive = towards dismissal). */
  velocityPxPerMs: number;
  /** Dimension of the surface along the dismiss axis (px). */
  sizePx: number;
  /** Fraction of `sizePx` required for a slow drag commit. */
  thresholdRatio?: number;
  /** Upper cap on the slow-drag distance threshold (px). */
  maxThresholdPx?: number;
  /** Minimum drag distance (px) required before a fast flick can commit. */
  minFlickOffsetPx?: number;
  /** Minimum release velocity (px/ms) required for a fast flick commit. */
  minFlickVelocityPxPerMs?: number;
  /** Reverse velocity (px/ms, negative) that cancels an otherwise past-threshold drag. */
  cancelReverseVelocity?: number;
}

/**
 * Decides whether releasing a dragged sheet, drawer, or screen should complete
 * dismissal or spring back to its resting position.
 */
export function shouldCommitSwipeDismiss({
  offsetPx,
  velocityPxPerMs,
  sizePx,
  thresholdRatio = 0.28,
  maxThresholdPx = 136,
  minFlickOffsetPx = 22,
  minFlickVelocityPxPerMs = 0.38,
  cancelReverseVelocity = -0.12,
}: SwipeCommitInput): boolean {
  if (offsetPx <= 0 || sizePx <= 0) return false;
  if (velocityPxPerMs < cancelReverseVelocity) return false;
  const threshold = Math.min(maxThresholdPx, Math.max(48, sizePx * thresholdRatio));
  if (offsetPx >= threshold) return true;
  return offsetPx >= minFlickOffsetPx && velocityPxPerMs >= minFlickVelocityPxPerMs;
}

export interface SettleDurationInput {
  /** Remaining distance to target in px (>= 0). */
  remainingPx: number;
  /** Release speed towards target in px/ms (>= 0). */
  velocityPxPerMs: number;
  /** Minimum settle duration in ms. */
  minMs?: number;
  /** Maximum settle duration in ms. */
  maxMs?: number;
  /** Minimum effective speed when release velocity is near zero (px/ms). */
  baseSpeedPxPerMs?: number;
}

/**
 * Computes a velocity-preserving settle duration so fast flicks glide cleanly off
 * without artificial braking, while tiny nudges rebound briskly.
 */
export function computeSettleDuration({
  remainingPx,
  velocityPxPerMs,
  minMs = 210,
  maxMs = 420,
  baseSpeedPxPerMs = 0.68,
}: SettleDurationInput): number {
  const distance = Math.max(0, Number.isFinite(remainingPx) ? remainingPx : 0);
  const speed = Math.max(0, Number.isFinite(velocityPxPerMs) ? velocityPxPerMs : 0);
  const effectiveSpeed = Math.max(baseSpeedPxPerMs, speed * 0.85 + baseSpeedPxPerMs * 0.5);
  const raw = distance / effectiveSpeed + 84;
  return Math.round(Math.max(minMs, Math.min(maxMs, raw)));
}

/**
 * Projects a short inertial glide distance (px) from release velocity (px/ms)
 * for floating surfaces such as mobile PiP windows.
 */
export function projectInertia(velocityPxPerMs: number, decelerationMs = 115, maxPx = 140): number {
  if (!Number.isFinite(velocityPxPerMs) || Math.abs(velocityPxPerMs) < 0.08) return 0;
  const raw = velocityPxPerMs * decelerationMs;
  return Math.max(-maxPx, Math.min(maxPx, raw));
}

/**
 * Computes the next translation offset during a focal-point two-finger pinch so
 * the exact image pixel beneath the fingers stays anchored as scale changes.
 */
export function computePinchFocalOffset(params: {
  startOffsetX: number;
  startOffsetY: number;
  startScale: number;
  nextScale: number;
  startMidX: number;
  startMidY: number;
  currentMidX: number;
  currentMidY: number;
  stageCenterX: number;
  stageCenterY: number;
}): { x: number; y: number } {
  const ratio = params.startScale > 0 ? params.nextScale / params.startScale : 1;
  const relStartX = params.startMidX - params.stageCenterX;
  const relStartY = params.startMidY - params.stageCenterY;
  const panX = params.currentMidX - params.startMidX;
  const panY = params.currentMidY - params.startMidY;
  return {
    x: params.startOffsetX * ratio + relStartX * (1 - ratio) + panX,
    y: params.startOffsetY * ratio + relStartY * (1 - ratio) + panY,
  };
}

/** Reads the live GPU-composited `(x, y)` translation of an element mid-animation. */
export function readLiveTranslate(element: HTMLElement): { x: number; y: number } {
  const raw = window.getComputedStyle(element).transform;
  if (!raw || raw === 'none') return { x: 0, y: 0 };
  if (typeof DOMMatrixReadOnly !== 'undefined') {
    try {
      const matrix = new DOMMatrixReadOnly(raw);
      return { x: matrix.m41, y: matrix.m42 };
    } catch {
      // Fallback below if browser fails parsing.
    }
  }
  const match = raw.match(/matrix\(([^)]+)\)/);
  if (match) {
    const parts = match[1].split(',').map(Number);
    if (parts.length === 6 && parts.every(Number.isFinite)) {
      return { x: parts[4], y: parts[5] };
    }
  }
  return { x: 0, y: 0 };
}

const VELOCITY_RING_CAPACITY = 24;
const VELOCITY_WINDOW_MS = 60;
const VELOCITY_LIFT_NOISE_MS = 4;
const VELOCITY_STALE_MS = 80;

/**
 * Fixed-size ~60ms timestamped velocity ring buffer (zero per-move allocations).
 * Eliminates single-step exponential damping on rapid flicks and drops trailing
 * sub-4ms finger-lift noise samples common on 120Hz/240Hz capacitive digitizers.
 */
class VelocityRingBuffer {
  private readonly coords = new Float64Array(VELOCITY_RING_CAPACITY);
  private readonly times = new Float64Array(VELOCITY_RING_CAPACITY);
  private head = 0;
  private count = 0;

  reset(coord: number, time: number): void {
    this.head = 0;
    this.count = 1;
    this.coords[0] = coord;
    this.times[0] = time;
  }

  push(coord: number, time: number): void {
    if (!Number.isFinite(coord) || !Number.isFinite(time)) return;
    if (this.count === 0) {
      this.reset(coord, time);
      return;
    }
    this.head = (this.head + 1) % VELOCITY_RING_CAPACITY;
    this.coords[this.head] = coord;
    this.times[this.head] = time;
    if (this.count < VELOCITY_RING_CAPACITY) {
      this.count += 1;
    }
  }

  getVelocity(now: number): number {
    if (this.count < 2) return 0;
    const idx = (fromLatest: number) =>
      (this.head - fromLatest + VELOCITY_RING_CAPACITY) % VELOCITY_RING_CAPACITY;
    if (now - this.times[idx(0)] > VELOCITY_STALE_MS) return 0;

    // Drop trailing sub-4ms finger-lift noise samples while preserving a valid span.
    let latest = 0;
    const oldestTime = this.times[idx(this.count - 1)];
    while (
      latest + 1 < this.count - 1 &&
      this.times[idx(latest)] - this.times[idx(latest + 1)] < VELOCITY_LIFT_NOISE_MS &&
      this.times[idx(latest + 1)] - oldestTime >= VELOCITY_LIFT_NOISE_MS
    ) {
      latest += 1;
    }

    const endIdx = idx(latest);
    const endTime = this.times[endIdx];
    const endCoord = this.coords[endIdx];
    let start = latest + 1;
    for (let k = latest + 1; k < this.count; k += 1) {
      if (endTime - this.times[idx(k)] <= VELOCITY_WINDOW_MS) {
        start = k;
      } else {
        break;
      }
    }

    const startIdx = idx(start);
    const dt = endTime - this.times[startIdx];
    if (dt <= 0) return 0;
    return (endCoord - this.coords[startIdx]) / Math.max(VELOCITY_LIFT_NOISE_MS, dt);
  }
}

function isScrolledAwayFromEdge(
  target: EventTarget | null,
  boundary: HTMLElement,
  axis: SwipeDismissAxis,
): boolean {
  if (axis === 'left') return false;
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement) {
      if (axis === 'bottom' ? node.scrollTop > 1 : node.scrollLeft > 1) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function findScrollableAncestor(
  target: EventTarget | null,
  boundary: HTMLElement,
  direction: 'vertical' | 'horizontal',
): HTMLElement | null {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement) {
      const style = window.getComputedStyle(node);
      if (direction === 'vertical') {
        if (
          node.scrollHeight > node.clientHeight + 2 &&
          (style.overflowY === 'auto' || style.overflowY === 'scroll')
        ) {
          return node;
        }
      } else if (
        node.scrollWidth > node.clientWidth + 2 &&
        (style.overflowX === 'auto' || style.overflowX === 'scroll')
      ) {
        return node;
      }
    }
    node = node.parentElement;
  }
  return null;
}

function canSwipeFromScrollEdge(scrollEl: HTMLElement | null, axis: SwipeDismissAxis): boolean {
  if (!scrollEl) return true;
  if (axis === 'bottom') return scrollEl.scrollTop <= 1;
  if (axis === 'right') return scrollEl.scrollLeft <= 1;
  return scrollEl.scrollLeft + scrollEl.clientWidth >= scrollEl.scrollWidth - 1;
}

function formatAxisTransform(axis: SwipeDismissAxis, offsetPx: number): string {
  const rounded = offsetPx.toFixed(1);
  if (axis === 'bottom') return `translate3d(0, ${rounded}px, 0)`;
  if (axis === 'left') return `translate3d(${(-offsetPx).toFixed(1)}px, 0, 0)`;
  return `translate3d(${rounded}px, 0, 0)`;
}

function readAxisOffset(element: HTMLElement, axis: SwipeDismissAxis): number {
  const { x, y } = readLiveTranslate(element);
  if (axis === 'bottom') return y;
  if (axis === 'left') return -x;
  return x;
}

function getAxisSize(element: HTMLElement, axis: SwipeDismissAxis): number {
  return Math.max(240, axis === 'bottom' ? element.offsetHeight : element.offsetWidth);
}

export interface AttachSwipeDismissOptions {
  panel: HTMLElement;
  overlay: HTMLElement;
  scrim?: HTMLElement | null;
  /** Resolve active swipe axis on each touchstart; return null to disable on current viewport. */
  getAxis: () => SwipeDismissAxis | null;
  onDismiss: () => void;
  /** Optional hook allowing upward rubber-band when dragging starts on a sheet grabber. */
  isGrabberTarget?: (target: EventTarget | null) => boolean;
}

/**
 * Attaches a 120fps compositor-only (transform + opacity) swipe-to-dismiss gesture
 * with zero lock jump, interruptible rebound, scroll-edge handoff, asymptotic
 * rubber-band, and velocity-preserving fling exit.
 */
export function attachSwipeDismiss({
  panel,
  overlay,
  scrim,
  getAxis,
  onDismiss,
  isGrabberTarget,
}: AttachSwipeDismissOptions): () => void {
  let tracking = false;
  let dragging = false;
  let activeAxis: SwipeDismissAxis = 'bottom';
  let axisSize = 0;
  let startX = 0;
  let startY = 0;
  let lockX = 0;
  let lockY = 0;
  let baseOffset = 0;
  let lastOffset = 0;
  let lastScrimOpacity = 1;
  let crossedThreshold = false;
  let touchStartTarget: EventTarget | null = null;
  let scrollEl: HTMLElement | null = null;
  let scrollElResolved = false;
  let startedOnGrabber = false;
  let rafId = 0;
  let clearDraggingRaf = 0;
  let pendingOffset = 0;
  let activePanelAnim: Animation | null = null;
  let activeScrimAnim: Animation | null = null;
  let dismissTimer: number | null = null;
  let dismissing = false;
  let moveListenerAttached = false;

  const scrimTarget = scrim ?? null;
  const velocityBuffer = new VelocityRingBuffer();

  const attachMoveListener = () => {
    if (moveListenerAttached) return;
    moveListenerAttached = true;
    panel.addEventListener('touchmove', onTouchMove, { passive: false });
  };

  const detachMoveListener = () => {
    if (!moveListenerAttached) return;
    moveListenerAttached = false;
    panel.removeEventListener('touchmove', onTouchMove);
  };

  const removeDraggingAttrs = () => {
    if (clearDraggingRaf) {
      window.cancelAnimationFrame(clearDraggingRaf);
      clearDraggingRaf = 0;
    }
    delete panel.dataset.sheetDragging;
    delete overlay.dataset.sheetDragging;
    if (scrimTarget) delete scrimTarget.dataset.sheetDragging;
  };

  const cancelAnimations = () => {
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (dismissTimer !== null) {
      window.clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    if (activePanelAnim) {
      activePanelAnim.cancel();
      activePanelAnim = null;
    }
    if (activeScrimAnim) {
      activeScrimAnim.cancel();
      activeScrimAnim = null;
    }
  };

  const resetVisuals = (immediate = false) => {
    // Clear inline styles BEFORE cancelling WAAPI and BEFORE removing `data-sheet-dragging`
    // (`transition: none !important`) so WebKit never exposes the stale drag transform or
    // triggers a 1-frame CSS-transition snap back.
    panel.style.removeProperty('transform');
    if (scrimTarget) scrimTarget.style.removeProperty('opacity');
    cancelAnimations();
    if (immediate) {
      removeDraggingAttrs();
      return;
    }
    if (clearDraggingRaf) window.cancelAnimationFrame(clearDraggingRaf);
    clearDraggingRaf = window.requestAnimationFrame(() => {
      clearDraggingRaf = 0;
      removeDraggingAttrs();
    });
  };

  const paintFrame = () => {
    rafId = 0;
    const size = axisSize > 0 ? axisSize : getAxisSize(panel, activeAxis);
    axisSize = size;
    const threshold = Math.min(136, Math.max(48, size * 0.28));
    // Clamp offset at 0 so anchored bottom sheets & side drawers can never be
    // pulled upward/inward past the screen edge and expose a gap underneath.
    const offset = Math.max(0, pendingOffset);
    lastOffset = offset;

    panel.style.transform = formatAxisTransform(activeAxis, offset);
    const progress = Math.min(1, offset / size);
    const nextOpacity = Math.max(0, 1 - progress * 0.92);
    lastScrimOpacity = nextOpacity;
    if (scrimTarget) {
      scrimTarget.style.opacity = nextOpacity.toFixed(3);
    }
    const nowCrossed = offset >= threshold;
    if (nowCrossed && !crossedThreshold) {
      crossedThreshold = true;
      triggerHaptic('selection');
    } else if (!nowCrossed && crossedThreshold) {
      crossedThreshold = false;
    }
  };

  const schedulePaint = (offset: number) => {
    pendingOffset = offset;
    if (!rafId) {
      rafId = window.requestAnimationFrame(paintFrame);
    }
  };

  const onTouchStart = (event: TouchEvent) => {
    if (dismissing || event.touches.length !== 1) return;
    const axis = getAxis();
    if (!axis) return;
    const target = event.target;
    if (
      target instanceof Element &&
      (target.closest('input[type="range"], [data-no-sheet-drag]') ||
        (axis !== 'bottom' &&
          target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')))
    ) {
      return;
    }

    const startedGrabber = axis === 'bottom' && Boolean(isGrabberTarget?.(target));

    // Catch a running rebound animation mid-flight so the surface stays 100% interruptible.
    let interruptedOffset = 0;
    let nextAxisSize = 0;
    if (activePanelAnim) {
      if (clearDraggingRaf) {
        window.cancelAnimationFrame(clearDraggingRaf);
        clearDraggingRaf = 0;
      }
      nextAxisSize = axisSize > 0 && activeAxis === axis ? axisSize : getAxisSize(panel, axis);
      interruptedOffset = Math.max(0, readAxisOffset(panel, axis));
      const liveScrimOpacity = scrimTarget ? Number.parseFloat(window.getComputedStyle(scrimTarget).opacity) : 1;
      cancelAnimations();
      if (interruptedOffset > 0.5) {
        panel.style.transform = formatAxisTransform(axis, interruptedOffset);
        if (scrimTarget && Number.isFinite(liveScrimOpacity)) {
          scrimTarget.style.opacity = liveScrimOpacity.toFixed(3);
          lastScrimOpacity = liveScrimOpacity;
        }
      } else {
        resetVisuals(true);
        interruptedOffset = 0;
      }
    } else {
      if (clearDraggingRaf) removeDraggingAttrs();
      // Only attach non-passive `touchmove` when a drag is actually eligible
      // (grabber, header, or scroll edge <= 1) so inner drawer scrolling stays
      // 100% on iOS WebKit's compositor thread.
      if (!startedGrabber && isScrolledAwayFromEdge(target, panel, axis)) {
        return;
      }
    }

    const touch = event.touches[0];
    const now = performance.now();
    activeAxis = axis;
    axisSize = nextAxisSize;
    startedOnGrabber = startedGrabber;
    touchStartTarget = target;
    scrollEl = null;
    scrollElResolved = startedGrabber;

    tracking = true;
    dragging = interruptedOffset > 0.5;
    baseOffset = interruptedOffset;
    startX = touch.clientX;
    startY = touch.clientY;
    lockX = touch.clientX;
    lockY = touch.clientY;
    velocityBuffer.reset(0, now);
    lastOffset = interruptedOffset;
    pendingOffset = interruptedOffset;
    crossedThreshold = false;

    if (dragging) {
      panel.dataset.sheetDragging = '';
      overlay.dataset.sheetDragging = '';
      if (scrimTarget) scrimTarget.dataset.sheetDragging = '';
    }
    attachMoveListener();
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!tracking || dismissing || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const now = performance.now();
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    let justLocked = false;

    if (!dragging) {
      const isVertical = activeAxis === 'bottom';
      const primary = isVertical ? dy : activeAxis === 'left' ? -dx : dx;
      const cross = isVertical ? Math.abs(dx) : Math.abs(dy);

      if (cross > 10 && cross > Math.abs(primary)) {
        tracking = false;
        detachMoveListener();
        return;
      }

      if (!isVertical) {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed) {
          tracking = false;
          detachMoveListener();
          return;
        }
      }

      if (!scrollElResolved) {
        scrollElResolved = true;
        scrollEl = findScrollableAncestor(
          touchStartTarget,
          panel,
          isVertical ? 'vertical' : 'horizontal',
        );
      }

      if (!canSwipeFromScrollEdge(scrollEl, activeAxis)) {
        tracking = false;
        detachMoveListener();
        return;
      }

      if (primary > 8 && primary > cross * 1.15) {
        if (!event.cancelable) {
          tracking = false;
          detachMoveListener();
          return;
        }
        dragging = true;
        justLocked = true;
        if (axisSize <= 0) {
          axisSize = getAxisSize(panel, activeAxis);
        }
        lockX = touch.clientX;
        lockY = touch.clientY;
        velocityBuffer.reset(0, now);
        panel.dataset.sheetDragging = '';
        overlay.dataset.sheetDragging = '';
        if (scrimTarget) scrimTarget.dataset.sheetDragging = '';
      } else if (primary < -10 && !startedOnGrabber && scrollEl) {
        tracking = false;
        detachMoveListener();
        return;
      } else if (!event.cancelable) {
        tracking = false;
        detachMoveListener();
        return;
      } else {
        return;
      }
    }

    if (event.cancelable) event.preventDefault();
    const isVertical = activeAxis === 'bottom';
    const lockedDelta = isVertical
      ? touch.clientY - lockY
      : activeAxis === 'left'
        ? -(touch.clientX - lockX)
        : touch.clientX - lockX;
    if (!justLocked) {
      velocityBuffer.push(lockedDelta, now);
    }
    schedulePaint(baseOffset + lockedDelta);
  };

  const finishDrag = (cancelled: boolean) => {
    detachMoveListener();
    touchStartTarget = null;
    if (!tracking) return;
    tracking = false;
    if (!dragging) return;
    dragging = false;

    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
      paintFrame();
    }

    const releaseVelocity = velocityBuffer.getVelocity(performance.now());
    const size = axisSize > 0 ? axisSize : getAxisSize(panel, activeAxis);
    const shouldDismiss =
      !cancelled &&
      shouldCommitSwipeDismiss({
        offsetPx: lastOffset,
        velocityPxPerMs: releaseVelocity,
        sizePx: size,
      });

    if (shouldDismiss) {
      dismissing = true;
      triggerHaptic('light');
      const startOffset = Math.max(0, lastOffset);
      const remaining = Math.max(0, size - startOffset);
      const dismissVelocityPerSec = Math.min(4800, Math.max(0, releaseVelocity) * 1000);
      const dismissSpring = {
        from: startOffset,
        to: size,
        velocityPerSec: dismissVelocityPerSec,
        responseSec: 0.30,
      };
      const duration = computeCriticalSpringDurationMs(dismissSpring, {
        epsilon: 0.75,
        minMs: 210,
        maxMs: 390,
        stopOnCross: true,
      });
      const sampledOffsets = sampleCriticalSpringValues(
        dismissSpring,
        duration,
        computeSpringStepCount(duration),
        {
          min: Math.min(startOffset, size),
          max: size,
        },
      );
      let dismissCompleted = false;
      const finishDismiss = () => {
        if (dismissCompleted) return;
        dismissCompleted = true;
        if (dismissTimer !== null) {
          window.clearTimeout(dismissTimer);
          dismissTimer = null;
        }
        panel.dataset.motionGestureExit = '';
        onDismiss();
      };
      activePanelAnim = panel.animate(
        sampledOffsets.map((px) => ({ transform: formatAxisTransform(activeAxis, px) })),
        { duration, easing: 'linear', fill: 'forwards' },
      );
      if (scrimTarget) {
        const span = Math.max(1, remaining);
        activeScrimAnim = scrimTarget.animate(
          sampledOffsets.map((px) => {
            const frac = Math.min(1, Math.max(0, (px - startOffset) / span));
            return { opacity: lastScrimOpacity * (1 - frac) };
          }),
          { duration, easing: 'linear', fill: 'forwards' },
        );
      }
      dismissTimer = window.setTimeout(finishDismiss, duration + 180);
      void activePanelAnim.finished.then(finishDismiss, finishDismiss);
      return;
    }

    // Velocity- and distance-aware critically-damped spring rebound (UIKit ζ = 1.0)
    // preserving exact C1 finger-release velocity without ever leaving an edge gap.
    const startVisualOffset = Math.max(0, lastOffset);
    if (startVisualOffset < 0.5) {
      resetVisuals();
      return;
    }
    const clampedVelocityPerSec = Math.max(-3200, Math.min(1800, releaseVelocity * 1000));
    const reboundSpring = {
      from: startVisualOffset,
      to: 0,
      velocityPerSec: clampedVelocityPerSec,
      responseSec: 0.34,
    };
    const reboundDuration = computeCriticalSpringDurationMs(reboundSpring, {
      epsilon: 0.5,
      minMs: 240,
      maxMs: 420,
    });
    const reboundBounds = startVisualOffset >= 0
      ? { min: 0, max: Math.max(size, startVisualOffset + 24) }
      : { min: startVisualOffset - 4, max: 0 };
    const reboundOffsets = sampleCriticalSpringValues(
      reboundSpring,
      reboundDuration,
      computeSpringStepCount(reboundDuration),
      reboundBounds,
    );
    const reboundPanel = panel.animate(
      reboundOffsets.map((px) => ({
        transform: Math.abs(px) < 0.05 ? 'translate3d(0, 0, 0)' : formatAxisTransform(activeAxis, px),
      })),
      { duration: reboundDuration, easing: 'linear', fill: 'forwards' },
    );
    activePanelAnim = reboundPanel;
    if (scrimTarget) {
      const startAbs = Math.max(1, Math.abs(startVisualOffset));
      activeScrimAnim = scrimTarget.animate(
        reboundOffsets.map((px) => {
          const settled = 1 - Math.min(1, Math.abs(px) / startAbs);
          return { opacity: lastScrimOpacity + (1 - lastScrimOpacity) * settled };
        }),
        { duration: reboundDuration, easing: 'linear', fill: 'forwards' },
      );
    }
    void reboundPanel.finished.then(
      () => {
        if (activePanelAnim === reboundPanel) resetVisuals();
      },
      () => {
        // Cancelled by an interrupting touch or cleanup; leave new state intact.
      },
    );
  };

  const onTouchEnd = () => finishDrag(false);
  const onTouchCancel = () => finishDrag(true);

  panel.addEventListener('touchstart', onTouchStart, { passive: true });
  panel.addEventListener('touchend', onTouchEnd, { passive: true });
  panel.addEventListener('touchcancel', onTouchCancel, { passive: true });

  return () => {
    detachMoveListener();
    panel.removeEventListener('touchstart', onTouchStart);
    panel.removeEventListener('touchend', onTouchEnd);
    panel.removeEventListener('touchcancel', onTouchCancel);
    resetVisuals(true);
  };
}
