import { translate } from '../../lib/i18n';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from '../icons/IconfontIcons';
import { hasMacOverlayTitlebar } from '../../lib/native/tauriBridge';
import { triggerHaptic } from '../../lib/native/haptics';
import { DISMISS_DRAWER_EVENT, DRAWER_STATE_EVENT } from '../../hooks/useIosBackGesture';
import { useMotionClosing } from './MotionPresence';

interface DrawerProps {
  label: string;
  descriptionId?: string;
  onClose?: () => void;
  toggleKey?: string;
  width?: string;
  placement?: 'responsive' | 'side';
  compact?: boolean;
  obscureBackground?: boolean;
  children: ReactNode;
}

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]';

function getDrawers() {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-app-drawer]'));
}

function updateInertPanels(drawers: HTMLElement[]) {
  const top = drawers.at(-1);
  for (const drawer of drawers) drawer.inert = drawer !== top;
  const root = document.getElementById('root');
  if (root) root.inert = Boolean(top);
  window.dispatchEvent(new Event(DRAWER_STATE_EVENT));
}

function findScrollableAncestor(target: EventTarget | null, boundary: HTMLElement): HTMLElement | null {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 2) {
      const overflowY = window.getComputedStyle(node).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll') return node;
    }
    node = node.parentElement;
  }
  return null;
}

export function Drawer({ label, descriptionId, onClose, toggleKey, width, placement = 'responsive', compact = false, obscureBackground = false, children }: DrawerProps) {
  const closing = useMotionClosing();
  const side = placement === 'side';
  const macOverlay = hasMacOverlayTitlebar();
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  // Native-feel bottom sheet swipe-to-dismiss on narrow viewports (< 640px).
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const overlay = overlayRef.current;
    if (!panel || !overlay || closing || side || !onClose) return;

    let tracking = false;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastTime = 0;
    let velocity = 0;
    let lastDy = 0;
    let lastAlpha = obscureBackground ? 0.3 : 0.22;
    let crossedThreshold = false;
    let scrollEl: HTMLElement | null = null;
    let startedOnGrabber = false;

    const baseAlpha = obscureBackground ? 0.3 : 0.22;

    const resetVisuals = () => {
      delete panel.dataset.sheetDragging;
      delete overlay.dataset.sheetDragging;
      panel.style.removeProperty('transform');
      overlay.style.removeProperty('background-color');
      overlay.style.removeProperty('backdrop-filter');
      overlay.style.removeProperty('-webkit-backdrop-filter');
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || window.innerWidth >= 640 || !closeRef.current) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input[type="range"], [data-no-sheet-drag]')) return;
      const touch = event.touches[0];
      startedOnGrabber = Boolean(target instanceof Element && target.closest('[data-sheet-grabber]'));
      scrollEl = startedOnGrabber ? null : findScrollableAncestor(target, panel);
      if (scrollEl && scrollEl.scrollTop > 1) return;
      tracking = true;
      dragging = false;
      startX = touch.clientX;
      startY = touch.clientY;
      lastY = touch.clientY;
      lastTime = performance.now();
      velocity = 0;
      lastDy = 0;
      lastAlpha = baseAlpha;
      crossedThreshold = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const now = performance.now();
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (!dragging) {
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
          tracking = false;
          return;
        }
        if (scrollEl && scrollEl.scrollTop > 1) {
          tracking = false;
          return;
        }
        if (dy > 8 && dy > Math.abs(dx) * 1.15) {
          dragging = true;
          panel.dataset.sheetDragging = '';
          overlay.dataset.sheetDragging = '';
          lastY = touch.clientY;
          lastTime = now;
        } else if (dy < -8 && startedOnGrabber) {
          dragging = true;
          panel.dataset.sheetDragging = '';
          overlay.dataset.sheetDragging = '';
          lastY = touch.clientY;
          lastTime = now;
        } else {
          return;
        }
      }

      if (event.cancelable) event.preventDefault();
      const dt = Math.max(4, now - lastTime);
      const instantVel = (touch.clientY - lastY) / dt;
      velocity = velocity * 0.45 + instantVel * 0.55;
      lastY = touch.clientY;
      lastTime = now;
      lastDy = dy;
      const height = Math.max(panel.offsetHeight, 240);
      const threshold = Math.min(136, height * 0.28);

      if (dy >= 0) {
        panel.style.transform = `translate3d(0, ${dy}px, 0)`;
        const progress = Math.min(1, dy / height);
        const alpha = baseAlpha * (1 - progress * 0.85);
        lastAlpha = alpha;
        overlay.style.backgroundColor = `rgba(0, 0, 0, ${alpha.toFixed(3)})`;
        if (!obscureBackground) {
          const blurPx = (2 * (1 - progress)).toFixed(2);
          overlay.style.backdropFilter = `blur(${blurPx}px)`;
          overlay.style.setProperty('-webkit-backdrop-filter', `blur(${blurPx}px)`);
        }
        const nowCrossed = dy >= threshold;
        if (nowCrossed && !crossedThreshold) {
          crossedThreshold = true;
          triggerHaptic('selection');
        } else if (!nowCrossed && crossedThreshold) {
          crossedThreshold = false;
        }
      } else {
        // Logarithmic upward rubber-band resistance
        const damped = -24 * (1 - Math.exp(dy / 140));
        panel.style.transform = `translate3d(0, ${damped.toFixed(1)}px, 0)`;
      }
    };

    const finishDrag = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;
      if (!dragging) return;
      dragging = false;

      const height = Math.max(panel.offsetHeight, 240);
      const threshold = Math.min(136, height * 0.28);
      const releaseVel = Math.max(0, velocity);
      const shouldDismiss =
        !cancelled &&
        lastDy > 0 &&
        velocity >= -0.08 &&
        (lastDy >= threshold || (lastDy > 24 && releaseVel > 0.42));

      if (shouldDismiss) {
        triggerHaptic('light');
        const remaining = Math.max(0, height - lastDy);
        const duration = Math.max(115, Math.min(220, remaining / Math.max(0.95, releaseVel + 0.85)));
        const anim = panel.animate(
          [
            { transform: `translate3d(0, ${Math.max(0, lastDy)}px, 0)` },
            { transform: `translate3d(0, ${height}px, 0)` },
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
          closeRef.current?.();
        }, () => {
          closeRef.current?.();
        });
      } else {
        resetVisuals();
      }
    };

    const onTouchEnd = () => finishDrag(false);
    const onTouchCancel = () => finishDrag(true);

    panel.addEventListener('touchstart', onTouchStart, { passive: true });
    panel.addEventListener('touchmove', onTouchMove, { passive: false });
    panel.addEventListener('touchend', onTouchEnd, { passive: true });
    panel.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      panel.removeEventListener('touchstart', onTouchStart);
      panel.removeEventListener('touchmove', onTouchMove);
      panel.removeEventListener('touchend', onTouchEnd);
      panel.removeEventListener('touchcancel', onTouchCancel);
      resetVisuals();
    };
  }, [closing, obscureBackground, onClose, side]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || closing) return;
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement !== document.body && !panel.contains(activeElement)) {
      previousFocusRef.current = activeElement;
    }
    const isTopDrawer = () => panel === getDrawers().at(-1);
    const focusInside = (target: HTMLElement = panel) => target.focus({ preventScroll: true });
    const autofocus = panel.querySelector<HTMLElement>('[data-drawer-autofocus]');
    focusInside(document.documentElement.hasAttribute('data-ios') ? panel : autofocus ?? panel);
    updateInertPanels(getDrawers());

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopDrawer() || event.isComposing) return;
      const target = event.target;
      const typing = target instanceof HTMLElement && (
        target.isContentEditable || target.matches('input, textarea, select')
      );
      const togglePressed = !typing && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey
        && event.key.toLowerCase() === toggleKey;
      if (event.key === 'Escape' && target instanceof Element && target.closest('[role="combobox"][aria-expanded="true"]')) return;
      if (event.key === 'Escape' || togglePressed) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeRef.current?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0
      );
      const first = controls[0];
      const last = controls.at(-1);
      const active = document.activeElement;
      if (
        !first || active === panel || !panel.contains(active) ||
        (event.shiftKey ? active === first : active === last)
      ) {
        event.preventDefault();
        focusInside(event.shiftKey ? last : first);
      }
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (isTopDrawer() && event.target instanceof Node && !panel.contains(event.target)) focusInside();
    };
    const dismiss = () => { if (isTopDrawer()) closeRef.current?.(); };
    panel.addEventListener(DISMISS_DRAWER_EVENT, dismiss);
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      panel.removeEventListener(DISMISS_DRAWER_EVENT, dismiss);
      document.removeEventListener('focusin', handleFocusIn);
      updateInertPanels(getDrawers().filter((drawer) => drawer !== panel));
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active !== document.body && !panel.contains(active)) return;
        const previousFocus = previousFocusRef.current;
        const top = getDrawers().at(-1);
        if (previousFocus?.isConnected && !previousFocus.closest('[inert]') && (!top || top.contains(previousFocus))) {
          focusInside(previousFocus);
        } else if (top) {
          focusInside(top);
        }
      });
    };
  }, [closing, toggleKey]);

  return createPortal(
    <div
      ref={overlayRef}
      data-motion-state={closing ? 'closing' : 'open'}
      data-drawer-side={side ? 'true' : undefined}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-drawer-overlay fixed inset-0 z-[70] flex justify-end ${obscureBackground ? 'bg-black/30 backdrop-blur-xl' : 'bg-black/22 backdrop-blur-[2px]'} ${side
        ? `items-stretch ${macOverlay ? 'pointer-fine:pt-9' : ''}`
        : `items-end sm:items-stretch ${macOverlay ? 'pointer-fine:sm:pt-9' : ''}`}`}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <aside
        ref={panelRef}
        data-app-drawer={closing ? undefined : ''}
        data-drawer-placement={placement}
        data-ios-back-dismissible={!closing && onClose ? '' : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-describedby={descriptionId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (!event.metaKey && !event.ctrlKey) event.stopPropagation();
        }}
        className={`plip-motion-panel plip-app-drawer flex w-full min-w-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[0_18px_50px_rgba(15,23,42,0.18)] outline-none ${side
          ? `rounded-2xl ${compact ? 'max-h-full self-start' : ''} ${width ?? 'max-w-md'}`
          : `max-h-[92dvh] rounded-t-[20px] sm:rounded-2xl ${compact ? 'sm:max-h-full sm:self-start' : 'sm:max-h-none'} ${width ?? 'sm:max-w-md'}`}`}
      >
        {!side && onClose && (
          <div data-sheet-grabber="" className="plip-sheet-grabber-zone shrink-0 sm:hidden" aria-hidden="true">
            <span className="plip-sheet-grabber" />
          </div>
        )}
        {children}
      </aside>
    </div>,
    document.body
  );
}

export function DrawerCloseButton({ onClose }: { onClose?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClose}
      disabled={!onClose}
      aria-label={translate("关闭")}
      className="plip-close-button plip-press-control -mr-1.5 flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:cursor-default disabled:opacity-50 sm:mr-0 sm:size-6 sm:rounded-md"
    >
      <X className="size-4 sm:size-3.5" />
    </button>
  );
}

export function DrawerHeader({ title, onClose, icon }: { title: string; onClose?: () => void; icon?: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--plip-border)] bg-[var(--plip-surface)] px-4 py-3 sm:px-5">
      <div className="flex min-w-0 items-center gap-2">
        {icon}
        <h2 className="text-[15px] font-bold leading-snug [overflow-wrap:anywhere]">{title}</h2>
      </div>
      <DrawerCloseButton onClose={onClose} />
    </div>
  );
}
