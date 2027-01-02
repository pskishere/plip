import { useEffect, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import {
  computeCriticalSpringDurationMs,
  computeSpringStepCount,
  sampleCriticalSpringValues,
} from '../components/reader/paperSpring';
import { driveMobileTabPill } from '../app/mobileTabSwipeBridge';
import { dampedRubberBand, shouldCommitSwipeDismiss } from '../lib/gesturePhysics';
import { isMotionReduced } from '../lib/eink';
import { triggerHaptic } from '../lib/native/haptics';

interface VelocitySample {
  x: number;
  t: number;
}

const INTERACTIVE_BLOCK_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="slider"]',
  '.plip-appearance-range',
  '.plip-mobile-chapter-range',
  '.plip-mobile-navigation',
  '.plip-mini-player',
  '[data-no-tab-swipe]',
].join(',');

const BLOCKING_OVERLAY_SELECTOR = [
  '[data-app-drawer]',
  '[data-reader-slide-drawer]',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '.plip-menu',
  '.plip-voice-popover',
  '.plip-lightbox',
].join(',');

const ACTIVE_SUBPAGE_SELECTOR = [
  '[data-opaque-subpage="true"]',
  '.plip-collection-page',
  '.plip-agent-history-overlay-layer',
  '.plip-shelf-text-results',
].join(',');

const EDGE_GUARD_PX = 20;
const LOCK_DISTANCE_PX = 10;
const VELOCITY_WINDOW_MS = 72;

function hasBlockingOverlay(activePage?: HTMLElement | null): boolean {
  return Boolean(
    document.documentElement.hasAttribute('data-mobile-keyboard')
    || document.querySelector(BLOCKING_OVERLAY_SELECTOR)
    || activePage?.querySelector(ACTIVE_SUBPAGE_SELECTOR),
  );
}

function hasActiveSelection(): boolean {
  try {
    const sel = window.getSelection();
    return Boolean(sel && sel.type === 'Range' && sel.toString().length > 0);
  } catch {
    return false;
  }
}

/**
 * Checks whether an ancestor inside `boundary` can horizontally scroll in the
 * direction of `dx` (or is a dedicated horizontal filter strip that overflows).
 */
function shouldYieldToHorizontalScroller(target: EventTarget | null, boundary: HTMLElement, dx: number): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement && node.scrollWidth > node.clientWidth + 2) {
      const overflowX = window.getComputedStyle(node).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') {
        if (node.classList.contains('plip-shelf-filters') || node.classList.contains('plip-no-scrollbar')) {
          return true;
        }
        if (dx > 0 && node.scrollLeft > 1) return true;
        if (dx < 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function computeWindowVelocity(samples: readonly VelocitySample[]): number {
  if (samples.length < 2) return 0;
  let end = samples.length - 1;
  // Drop trailing sub-4ms finger-lift noise sample if present.
  while (end > 1 && samples[end].t - samples[end - 1].t < 4) {
    end -= 1;
  }
  const latest = samples[end];
  let start = end - 1;
  while (start > 0 && latest.t - samples[start].t < VELOCITY_WINDOW_MS) {
    start -= 1;
  }
  const dt = latest.t - samples[start].t;
  if (dt < 4) return 0;
  return (latest.x - samples[start].x) / dt;
}

export interface WorkspaceTabSwipePeek<T extends string> {
  tab: T;
  dir: -1 | 1;
}

export interface WorkspaceTabSwipeOptions<T extends string> {
  stageRef: RefObject<HTMLElement | null>;
  tabs: readonly T[];
  activeTab: T;
  /** Disable when reader, subpages, overlays, or Duo side rail own gestures. */
  disabled: boolean;
  /** Synchronously peeks a neighbor tab (with its slide side) so it mounts & unfreezes before sliding in. */
  onPeekTab: (peek: WorkspaceTabSwipePeek<T> | null) => void;
  /** Commits the tab switch without replaying the tap CSS transition. */
  onCommitTab: (tab: T) => void;
}

/**
 * 120fps finger-tracking horizontal tab switcher for root workspace tabs.
 *
 * Keeps vertical scrolling 100% on WebKit's native compositor fast-path by
 * using passive touch listeners paired with `touch-action: pan-y` on `.plip-content-scroll`,
 * while driving both outgoing/incoming `.plip-kept-page` layers and the floating
 * mobile tab pill strictly via GPU `translate3d` transforms and critically-damped
 * WAAPI spring physics.
 */
export function useWorkspaceTabSwipe<T extends string>({
  stageRef,
  tabs,
  activeTab,
  disabled,
  onPeekTab,
  onCommitTab,
}: WorkspaceTabSwipeOptions<T>): void {
  const latestRef = useRef({ tabs, activeTab, disabled, onPeekTab, onCommitTab });
  latestRef.current = { tabs, activeTab, disabled, onPeekTab, onCommitTab };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    let tracking = false;
    let locked = false;
    let settling = false;
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let startTarget: EventTarget | null = null;
    let stageWidth = 0;
    let activeIdx = -1;
    let activeTabAtStart: T | null = null;
    let neighborDir: -1 | 0 | 1 = 0;
    let neighborTab: T | null = null;
    let currentDx = 0;
    let rafId = 0;
    let outgoingEl: HTMLElement | null = null;
    let incomingEl: HTMLElement | null = null;
    let activeAnimations: Animation[] = [];
    let moveListenerAttached = false;
    const samples: VelocitySample[] = [];

    const detachMoveListener = () => {
      if (!moveListenerAttached) return;
      moveListenerAttached = false;
      stage.removeEventListener('touchmove', onTouchMove);
    };

    const attachMoveListener = () => {
      if (moveListenerAttached) return;
      moveListenerAttached = true;
      stage.addEventListener('touchmove', onTouchMove, { passive: false });
    };

    const cancelPendingRaf = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const queryKeptPage = (tab: T | null): HTMLElement | null => {
      if (!tab) return null;
      return stage.querySelector<HTMLElement>(`.plip-kept-page[data-kept-page="${CSS.escape(tab)}"]`);
    };

    const cleanupVisuals = (clearPeek = true) => {
      detachMoveListener();
      cancelPendingRaf();
      if (outgoingEl) {
        delete outgoingEl.dataset.swipeActive;
        outgoingEl.style.removeProperty('transform');
      }
      if (incomingEl) {
        delete incomingEl.dataset.swipeIncoming;
        incomingEl.style.removeProperty('transform');
      }
      for (const anim of activeAnimations) anim.cancel();
      activeAnimations = [];
      outgoingEl = null;
      incomingEl = null;
      neighborDir = 0;
      neighborTab = null;
      tracking = false;
      locked = false;
      settling = false;
      touchId = null;
      samples.length = 0;
      delete stage.dataset.tabSwiping;
      if (clearPeek) latestRef.current.onPeekTab(null);
    };

    const ensureIncomingForDir = (dir: -1 | 1) => {
      const { tabs: curTabs, onPeekTab: peek } = latestRef.current;
      const targetTab = curTabs[activeIdx + dir] ?? null;
      const side = dir > 0 ? 'next' : 'prev';
      if (dir === neighborDir && targetTab === neighborTab) {
        if (targetTab && !incomingEl) {
          const found = queryKeptPage(targetTab);
          if (found) {
            const clampedDx = Math.max(-stageWidth, Math.min(stageWidth, currentDx));
            found.style.transform = `translate3d(${(dir * stageWidth + clampedDx).toFixed(2)}px, 0, 0)`;
            found.dataset.swipeIncoming = side;
            incomingEl = found;
          }
        }
        return;
      }
      if (incomingEl) {
        delete incomingEl.dataset.swipeIncoming;
        incomingEl.style.removeProperty('transform');
        incomingEl = null;
      }
      neighborDir = dir;
      neighborTab = targetTab;
      if (!targetTab) {
        peek(null);
        return;
      }
      // Position offscreen BEFORE marking visible so the neighbor never flashes at x = 0.
      const existing = queryKeptPage(targetTab);
      if (existing) {
        const clampedDx = Math.max(-stageWidth, Math.min(stageWidth, currentDx));
        existing.style.transform = `translate3d(${(dir * stageWidth + clampedDx).toFixed(2)}px, 0, 0)`;
        existing.dataset.swipeIncoming = side;
        incomingEl = existing;
      }
      // Always notify React so FrozenPage / embedded AI host wake up live during the drag.
      peek({ tab: targetTab, dir });
    };

    const renderDragFrame = () => {
      rafId = 0;
      if (!locked || !outgoingEl || stageWidth <= 0) return;
      const dx = currentDx;
      const dir: -1 | 1 = dx < 0 ? 1 : -1;
      const side = dir > 0 ? 'next' : 'prev';
      ensureIncomingForDir(dir);

      if (neighborTab) {
        const clampedDx = Math.max(-stageWidth, Math.min(stageWidth, dx));
        outgoingEl.style.transform = `translate3d(${clampedDx.toFixed(2)}px, 0, 0)`;
        if (!incomingEl) {
          const found = queryKeptPage(neighborTab);
          if (found) {
            found.style.transform = `translate3d(${(dir * stageWidth + clampedDx).toFixed(2)}px, 0, 0)`;
            found.dataset.swipeIncoming = side;
            incomingEl = found;
          }
        } else {
          const incomingX = dir * stageWidth + clampedDx;
          incomingEl.style.transform = `translate3d(${incomingX.toFixed(2)}px, 0, 0)`;
        }
        const progress = activeIdx - clampedDx / stageWidth;
        driveMobileTabPill(progress, true);
      } else {
        // Elastic iOS rubber-band at first/last tab boundary.
        const maxTravel = Math.min(72, stageWidth * 0.18);
        const rubber = Math.sign(dx) * dampedRubberBand(Math.abs(dx), maxTravel, stageWidth * 0.42);
        outgoingEl.style.transform = `translate3d(${rubber.toFixed(2)}px, 0, 0)`;
        const edgeFraction = activeIdx - (rubber / stageWidth) * 0.42;
        driveMobileTabPill(edgeFraction, true);
      }
    };

    const scheduleFrame = () => {
      if (!rafId) {
        rafId = window.requestAnimationFrame(renderDragFrame);
      }
    };

    const animateSettle = (
      commit: boolean,
      targetTab: T | null,
      dir: -1 | 0 | 1,
      fromDx: number,
      velocityPxPerMs: number,
    ) => {
      const out = outgoingEl;
      const inc = incomingEl;
      const width = stageWidth;
      const targetIdx = commit && dir !== 0 ? activeIdx + dir : activeIdx;

      if (!out || width <= 0 || isMotionReduced()) {
        driveMobileTabPill(commit ? targetIdx : null, false);
        cleanupVisuals(true);
        if (commit && targetTab) {
          triggerHaptic('selection');
          latestRef.current.onCommitTab(targetTab);
        }
        return;
      }

      settling = true;
      tracking = false;
      locked = false;

      if (commit && targetTab) {
        triggerHaptic('selection');
      }
      driveMobileTabPill(commit ? targetIdx : null, false);

      const toDx = commit && dir !== 0 ? -dir * width : 0;
      const springConfig = {
        from: fromDx,
        to: toDx,
        velocityPerSec: velocityPxPerMs * 1000,
        responseSec: commit ? 0.32 : 0.34,
      };
      const durationMs = computeCriticalSpringDurationMs(springConfig, {
        epsilon: 0.75,
        minMs: commit ? 150 : 170,
        maxMs: 380,
        stopOnCross: commit,
      });
      const steps = computeSpringStepCount(durationMs, 24, 56);
      const clampBounds = commit && dir !== 0
        ? (dir > 0 ? { min: -width, max: width * 0.15 } : { min: -width * 0.15, max: width })
        : undefined;
      const sampledDx = sampleCriticalSpringValues(springConfig, durationMs, steps, clampBounds);

      const outKeyframes: Keyframe[] = sampledDx.map((x) => ({
        transform: `translate3d(${x.toFixed(2)}px, 0, 0)`,
      }));
      const outAnim = out.animate(outKeyframes, {
        duration: durationMs,
        easing: 'linear',
        fill: 'forwards',
      });
      activeAnimations.push(outAnim);

      if (inc && dir !== 0) {
        const incKeyframes: Keyframe[] = sampledDx.map((x) => ({
          transform: `translate3d(${(dir * width + x).toFixed(2)}px, 0, 0)`,
        }));
        const incAnim = inc.animate(incKeyframes, {
          duration: durationMs,
          easing: 'linear',
          fill: 'forwards',
        });
        activeAnimations.push(incAnim);
      }

      let finished = false;
      const finalize = () => {
        if (finished) return;
        finished = true;
        // Synchronously commit the new active tab and clear peek BEFORE cancelling WAAPI
        // animations so the DOM transitions straight from `translate3d(0,0,0)` incoming
        // to `[data-active]` with zero 1-frame snap-back or blink.
        flushSync(() => {
          if (commit && targetTab) {
            latestRef.current.onCommitTab(targetTab);
          }
          latestRef.current.onPeekTab(null);
        });
        cleanupVisuals(false);
      };
      outAnim.onfinish = finalize;
      outAnim.oncancel = () => {
        finished = true;
      };
    };

    const onInnerScroll = () => {
      // If a vertical or inner scroller started moving before horizontal lock, abort tab swipe.
      if (tracking && !locked) {
        detachMoveListener();
        tracking = false;
        touchId = null;
        samples.length = 0;
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      const { tabs: curTabs, activeTab: curActive, disabled: isDisabled } = latestRef.current;
      if (isDisabled || settling || curTabs.length < 2 || event.touches.length !== 1) return;

      const touch = event.touches[0];
      const viewportW = window.innerWidth;
      if (touch.clientX < EDGE_GUARD_PX || touch.clientX > viewportW - EDGE_GUARD_PX) return;

      const target = event.target;
      if (target instanceof Element && target.closest(INTERACTIVE_BLOCK_SELECTOR)) return;

      const idx = curTabs.indexOf(curActive);
      if (idx < 0) return;

      const activeEl = queryKeptPage(curActive);
      if (!activeEl || hasBlockingOverlay(activeEl) || hasActiveSelection()) return;

      tracking = true;
      locked = false;
      touchId = touch.identifier;
      startX = touch.clientX;
      startY = touch.clientY;
      startTarget = target;
      activeIdx = idx;
      activeTabAtStart = curActive;
      currentDx = 0;
      samples.length = 0;
      samples.push({ x: touch.clientX, t: event.timeStamp || performance.now() });
      attachMoveListener();
    };

    const findTrackedTouch = (list: TouchList): Touch | null => {
      if (touchId === null) return null;
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].identifier === touchId) return list[i];
      }
      return null;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking) return;
      if (event.touches.length !== 1) {
        if (locked) {
          animateSettle(false, null, neighborDir, currentDx, 0);
        } else {
          tracking = false;
          touchId = null;
        }
        return;
      }
      const touch = findTrackedTouch(event.touches);
      if (!touch) return;

      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (!locked) {
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (absY > 10 && absY >= absX * 0.9) {
          detachMoveListener();
          tracking = false;
          touchId = null;
          return;
        }
        if (absX < LOCK_DISTANCE_PX) return;
        if (absX <= absY * 1.25) {
          detachMoveListener();
          tracking = false;
          touchId = null;
          return;
        }
        const activeEl = queryKeptPage(activeTabAtStart);
        if (!activeEl || shouldYieldToHorizontalScroller(startTarget, stage, dx) || hasBlockingOverlay(activeEl)) {
          detachMoveListener();
          tracking = false;
          touchId = null;
          return;
        }

        if (event.cancelable) event.preventDefault();
        stageWidth = stage.clientWidth || window.innerWidth;
        outgoingEl = activeEl;
        outgoingEl.dataset.swipeActive = '';
        stage.dataset.tabSwiping = '';
        locked = true;
        // Re-baseline startX to eliminate the 10px lock jump for true 1:1 finger feel.
        startX = touch.clientX;
        currentDx = 0;
        samples.length = 0;
        samples.push({ x: touch.clientX, t: event.timeStamp || performance.now() });
        ensureIncomingForDir(dx < 0 ? 1 : -1);
        renderDragFrame();
        return;
      }

      if (event.cancelable) event.preventDefault();
      currentDx = touch.clientX - startX;
      const now = event.timeStamp || performance.now();
      samples.push({ x: touch.clientX, t: now });
      while (samples.length > 12 || (samples.length > 2 && now - samples[0].t > VELOCITY_WINDOW_MS * 2)) {
        samples.shift();
      }
      scheduleFrame();
    };

    const finishTouch = (cancelled: boolean) => {
      detachMoveListener();
      if (!tracking && !locked) return;
      if (!locked) {
        tracking = false;
        touchId = null;
        samples.length = 0;
        return;
      }
      cancelPendingRaf();
      const dx = currentDx;
      const vx = cancelled ? 0 : computeWindowVelocity(samples);
      const dir = neighborDir;
      const targetTab = neighborTab;

      const effectiveFromDx = targetTab
        ? Math.max(-stageWidth, Math.min(stageWidth, dx))
        : Math.sign(dx) * dampedRubberBand(Math.abs(dx), Math.min(72, stageWidth * 0.18), stageWidth * 0.42);

      const shouldCommit =
        !cancelled
        && Boolean(targetTab)
        && dir !== 0
        && shouldCommitSwipeDismiss({
          offsetPx: Math.abs(effectiveFromDx),
          velocityPxPerMs: Math.sign(-dir) * vx,
          sizePx: stageWidth,
          thresholdRatio: 0.24,
          maxThresholdPx: 112,
          minFlickOffsetPx: 20,
          minFlickVelocityPxPerMs: 0.34,
          cancelReverseVelocity: -0.14,
        });

      animateSettle(shouldCommit, targetTab, dir, effectiveFromDx, vx);
    };

    const onTouchEnd = () => finishTouch(false);
    const onTouchCancel = () => finishTouch(true);

    stage.addEventListener('touchstart', onTouchStart, { passive: true });
    stage.addEventListener('touchend', onTouchEnd, { passive: true });
    stage.addEventListener('touchcancel', onTouchCancel, { passive: true });
    stage.addEventListener('scroll', onInnerScroll, { capture: true, passive: true });

    return () => {
      detachMoveListener();
      stage.removeEventListener('touchstart', onTouchStart);
      stage.removeEventListener('touchend', onTouchEnd);
      stage.removeEventListener('touchcancel', onTouchCancel);
      stage.removeEventListener('scroll', onInnerScroll, true);
      driveMobileTabPill(null, false);
      cleanupVisuals(false);
    };
  }, [stageRef]);
}
