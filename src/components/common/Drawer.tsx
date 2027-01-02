import { translate } from '../../lib/i18n';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from '../icons/IconfontIcons';
import { hasMacOverlayTitlebar } from '../../lib/native/tauriBridge';
import { attachSwipeDismiss } from '../../lib/gesturePhysics';
import { useModalLayer } from '../../hooks/useModalLayer';
import { useMotionClosing } from './MotionPresence';

interface DrawerProps {
  label: string;
  descriptionId?: string;
  onClose?: () => void;
  toggleKey?: string;
  width?: string;
  mobileMaxHeight?: string;
  placement?: 'responsive' | 'side';
  compact?: boolean;
  obscureBackground?: boolean;
  transparentBackdrop?: boolean;
  children: ReactNode;
}

export function Drawer({ label, descriptionId, onClose, toggleKey, width, mobileMaxHeight, placement = 'responsive', compact = false, obscureBackground = false, transparentBackdrop = false, children }: DrawerProps) {
  const closing = useMotionClosing();
  const side = placement === 'side';
  const hasOnClose = Boolean(onClose);
  const macOverlay = hasMacOverlayTitlebar();
  const overlayRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const { inheritedPaper, closeRef } = useModalLayer({
    panelRef,
    closing,
    onClose,
    toggleKey,
  });

  // 120fps compositor-only swipe-to-dismiss: downward for mobile bottom sheets,
  // rightward for side drawers on tablets, landscape phones, and unfolded Duo.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const overlay = overlayRef.current;
    if (!panel || !overlay || closing || !hasOnClose) return;
    return attachSwipeDismiss({
      panel,
      overlay,
      scrim: scrimRef.current,
      getAxis: () => {
        if (!closeRef.current) return null;
        return side || window.innerWidth >= 640 ? 'right' : 'bottom';
      },
      onDismiss: () => closeRef.current?.(),
      isGrabberTarget: (target) => Boolean(target instanceof Element && target.closest('[data-sheet-grabber]')),
    });
  }, [closeRef, closing, hasOnClose, side]);

  return createPortal(
    <div
      ref={overlayRef}
      data-paper={inheritedPaper}
      data-motion-state={closing ? 'closing' : 'open'}
      data-drawer-side={side ? 'true' : undefined}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-drawer-overlay fixed inset-0 z-[var(--plip-z-modal,70)] flex justify-end ${side
        ? `items-stretch ${macOverlay ? 'pointer-fine:pt-9' : ''}`
        : `items-end sm:items-stretch ${macOverlay ? 'pointer-fine:sm:pt-9' : ''}`}`}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div
        ref={scrimRef}
        data-motion-scrim=""
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 ${
          transparentBackdrop
            ? 'bg-transparent'
            : obscureBackground
              ? 'bg-[var(--plip-modal-scrim)] backdrop-blur-xl'
              : 'bg-[var(--plip-modal-scrim)]'
        }`}
      />
      <aside
        ref={panelRef}
        data-app-drawer={closing ? undefined : ''}
        data-drawer-placement={placement}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-describedby={descriptionId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (!event.metaKey && !event.ctrlKey) event.stopPropagation();
        }}
        className={`plip-motion-panel plip-app-drawer relative z-[1] flex w-full min-w-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-drawer-shadow)] outline-none ${side
          ? `rounded-2xl ${compact ? 'max-h-full self-start' : ''} ${width ?? 'max-w-md'}`
          : `${mobileMaxHeight ?? 'max-h-[92dvh]'} rounded-t-[20px] sm:rounded-2xl ${compact ? 'sm:max-h-full sm:self-start' : 'sm:max-h-none'} ${width ?? 'sm:max-w-md'}`}`}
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
      className="plip-close-button -mr-1 grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] disabled:cursor-default disabled:opacity-45 pointer-fine:mr-0 sm:mr-0"
    >
      <X aria-hidden="true" />
    </button>
  );
}

export function DrawerHeader({ title, onClose, icon }: { title: string; onClose?: () => void; icon?: ReactNode }) {
  return (
    <div className="plip-drawer-header flex shrink-0 items-center justify-between gap-2.5 px-5 pt-2.5 pb-3 sm:px-5 sm:pt-3.5 sm:pb-3">
      <div className="flex min-w-0 items-center gap-2">
        {icon}
        <h2 className="text-[14.5px] font-semibold leading-snug [overflow-wrap:anywhere]">{title}</h2>
      </div>
      <DrawerCloseButton onClose={onClose} />
    </div>
  );
}
