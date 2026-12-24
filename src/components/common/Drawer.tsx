import { translate } from '../../lib/i18n';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from '../icons/IconfontIcons';
import { hasMacOverlayTitlebar } from '../../lib/native/tauriBridge';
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

export function Drawer({ label, descriptionId, onClose, toggleKey, width, placement = 'responsive', compact = false, obscureBackground = false, children }: DrawerProps) {
  const closing = useMotionClosing();
  const side = placement === 'side';
  const macOverlay = hasMacOverlayTitlebar();
  const panelRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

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
          : `max-h-[92dvh] rounded-t-2xl sm:rounded-2xl ${compact ? 'sm:max-h-full sm:self-start' : 'sm:max-h-none'} ${width ?? 'sm:max-w-md'}`}`}
      >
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
      className="plip-close-button plip-press-control flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:cursor-default disabled:opacity-50"
    >
      <X className="size-3.5" />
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
