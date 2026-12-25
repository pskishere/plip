import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { triggerHaptic } from '../../lib/native/haptics';
import { hasMacOverlayTitlebar } from '../../lib/native/tauriBridge';
import { useMotionClosing } from '../common/MotionPresence';

interface ReaderSlideDrawerProps {
  side: 'left' | 'right';
  label: string;
  maxWidth?: string;
  onClose: () => void;
  children: ReactNode;
}

/** Shared top padding for reader drawer headers so iOS safe areas and macOS overlay titlebars stay consistent. */
export function readerDrawerHeaderPadding(desktopTop: 'sm:pt-3.5' | 'sm:pt-4' = 'sm:pt-3.5'): string {
  const macDesktopTop = desktopTop === 'sm:pt-4' ? 'sm:pt-4 sm:pointer-fine:pt-4' : 'sm:pt-3.5 sm:pointer-fine:pt-3.5';
  return hasMacOverlayTitlebar()
    ? `pt-[max(14px,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+8px))] pointer-fine:pt-9 ${macDesktopTop}`
    : `pt-[max(14px,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+8px))] ${desktopTop}`;
}

function hasHorizontalScrollableAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement && node.scrollWidth > node.clientWidth + 4) {
      const ox = window.getComputedStyle(node).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
    if (node instanceof Element && node.matches('svg, canvas, input[type="range"], [data-no-drawer-drag]')) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function ReaderSlideDrawer({
  side,
  label,
  maxWidth = 'max-w-md',
  onClose,
  children,
}: ReaderSlideDrawerProps) {
  const closing = useMotionClosing();
  const isLeft = side === 'left';
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Allow touch dragging left drawers leftward and right drawers rightward to dismiss naturally.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const overlay = overlayRef.current;
    if (!panel || !overlay || closing) return;

    let tracking = false;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastTime = 0;
    let velocity = 0;
    let lastDx = 0;
    let lastAlpha = 0.22;
    let crossedThreshold = false;

    const reset = () => {
      delete panel.dataset.sheetDragging;
      delete overlay.dataset.sheetDragging;
      panel.style.removeProperty('transform');
      overlay.style.removeProperty('background-color');
      overlay.style.removeProperty('backdrop-filter');
      overlay.style.removeProperty('-webkit-backdrop-filter');
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || window.innerWidth >= 640) return;
      if (hasHorizontalScrollableAncestor(event.target, panel)) return;
      const touch = event.touches[0];
      // Leave the far-left edge on right-side drawers for iOS edge-back when present.
      if (!isLeft && touch.clientX < 20) return;
      tracking = true;
      dragging = false;
      startX = touch.clientX;
      startY = touch.clientY;
      lastX = touch.clientX;
      lastTime = performance.now();
      velocity = 0;
      lastDx = 0;
      lastAlpha = 0.22;
      crossedThreshold = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const now = performance.now();
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      const towardDismiss = isLeft ? -dx : dx;

      if (!dragging) {
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
          tracking = false;
          return;
        }
        if (towardDismiss > 12 && towardDismiss > Math.abs(dy) * 1.35) {
          dragging = true;
          panel.dataset.sheetDragging = '';
          overlay.dataset.sheetDragging = '';
          lastX = touch.clientX;
          lastTime = now;
        } else {
          return;
        }
      }

      if (event.cancelable) event.preventDefault();
      const dt = Math.max(4, now - lastTime);
      const signedStep = isLeft ? -(touch.clientX - lastX) : (touch.clientX - lastX);
      velocity = velocity * 0.45 + (signedStep / dt) * 0.55;
      lastX = touch.clientX;
      lastTime = now;
      const clamped = isLeft ? Math.min(0, dx) : Math.max(0, dx);
      lastDx = clamped;
      const width = Math.max(panel.offsetWidth, 260);
      const distance = Math.abs(clamped);
      const progress = Math.min(1, distance / width);
      const alpha = 0.22 * (1 - progress * 0.85);
      lastAlpha = alpha;
      panel.style.transform = `translate3d(${clamped}px, 0, 0)`;
      overlay.style.backgroundColor = `rgba(0, 0, 0, ${alpha.toFixed(3)})`;
      const blurPx = (2 * (1 - progress)).toFixed(2);
      overlay.style.backdropFilter = `blur(${blurPx}px)`;
      overlay.style.setProperty('-webkit-backdrop-filter', `blur(${blurPx}px)`);
      const nowCrossed = distance >= width * 0.28;
      if (nowCrossed && !crossedThreshold) {
        crossedThreshold = true;
        triggerHaptic('selection');
      } else if (!nowCrossed && crossedThreshold) {
        crossedThreshold = false;
      }
    };

    const finish = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;
      if (!dragging) return;
      dragging = false;

      const distance = Math.abs(lastDx);
      const width = Math.max(panel.offsetWidth, 260);
      const releaseVel = Math.max(0, velocity);
      const shouldDismiss =
        !cancelled &&
        distance > 0 &&
        velocity >= -0.08 &&
        (distance >= width * 0.28 || (distance > 26 && releaseVel > 0.42));

      if (shouldDismiss) {
        triggerHaptic('light');
        const endX = isLeft ? -width : width;
        const duration = Math.max(115, Math.min(220, (width - distance) / Math.max(0.95, releaseVel + 0.85)));
        const anim = panel.animate(
          [
            { transform: `translate3d(${lastDx}px, 0, 0)` },
            { transform: `translate3d(${endX}px, 0, 0)` },
          ],
          { duration, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'forwards' },
        );
        overlay.animate(
          [
            { backgroundColor: `rgba(0, 0, 0, ${lastAlpha.toFixed(3)})` },
            { backgroundColor: 'rgba(0, 0, 0, 0)' },
          ],
          { duration, easing: 'ease-out', fill: 'forwards' },
        );
        void anim.finished.then(() => {
          panel.dataset.motionGestureExit = '';
          closeRef.current();
        }, () => {
          closeRef.current();
        });
      } else {
        reset();
      }
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

    panel.addEventListener('touchstart', onTouchStart, { passive: true });
    panel.addEventListener('touchmove', onTouchMove, { passive: false });
    panel.addEventListener('touchend', onTouchEnd, { passive: true });
    panel.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      panel.removeEventListener('touchstart', onTouchStart);
      panel.removeEventListener('touchmove', onTouchMove);
      panel.removeEventListener('touchend', onTouchEnd);
      panel.removeEventListener('touchcancel', onTouchCancel);
      reset();
    };
  }, [closing, isLeft]);

  return (
    <div
      ref={overlayRef}
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-reader-drawer-overlay fixed inset-0 z-40 flex ${
        isLeft ? 'justify-start' : 'justify-end'
      } bg-black/22 backdrop-blur-[2px] ${
        hasMacOverlayTitlebar() ? 'pointer-fine:sm:pt-9' : ''
      }`}
      onClick={onClose}
    >
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-ios-back-reader-panel={closing ? undefined : ''}
        onClick={(e) => e.stopPropagation()}
        className={`flex h-full w-full ${maxWidth} flex-col overflow-hidden sm:rounded-2xl ${
          isLeft ? 'border-r' : 'border-l'
        } sm:border border-[var(--plip-border-strong)]/80 bg-[var(--plip-surface)] shadow-[var(--plip-shadow-lg)] plip-safe-bottom plip-motion-panel ${
          isLeft ? 'plip-motion-panel-left' : 'plip-motion-panel-right'
        }`}
      >
        {children}
      </aside>
    </div>
  );
}
