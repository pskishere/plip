import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { DRAWER_STATE_EVENT } from '../../hooks/useIosBackGesture';
import { attachSwipeDismiss } from '../../lib/gesturePhysics';
import { translate } from '../../lib/i18n';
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

/** Shared top padding for reader drawer headers: compact inside mobile bottom sheets,
 *  and aligned to iOS/macOS safe areas inside side drawers on tablets & desktops. */
export function readerDrawerHeaderPadding(desktopTop: 'sm:pt-3.5' | 'sm:pt-4' = 'sm:pt-3.5'): string {
  const macDesktopTop = desktopTop === 'sm:pt-4' ? 'sm:pt-4 sm:pointer-fine:pt-4' : 'sm:pt-3.5 sm:pointer-fine:pt-3.5';
  return hasMacOverlayTitlebar()
    ? `pt-1 sm:pt-[max(14px,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+8px))] sm:pointer-fine:pt-9 ${macDesktopTop}`
    : `pt-1 sm:pt-[max(14px,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+8px))] ${desktopTop}`;
}

export function ReaderSlideDrawer({
  side,
  label,
  maxWidth = 'sm:max-w-md',
  onClose,
  children,
}: ReaderSlideDrawerProps) {
  const closing = useMotionClosing();
  const isLeft = side === 'left';
  const [detent, setDetent] = useState<'medium' | 'full'>('medium');
  const overlayRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  const grabStartYRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  // Notify the mobile back-gesture controller when this drawer mounts, starts
  // closing, or unmounts so edge side-swipe stays disabled while open.
  useLayoutEffect(() => {
    window.dispatchEvent(new Event(DRAWER_STATE_EVENT));
    return () => {
      window.dispatchEvent(new Event(DRAWER_STATE_EVENT));
    };
  }, [closing]);

  // 120fps swipe-to-dismiss: downward for mobile bottom sheets (< 640px),
  // horizontal left/right for side drawers on tablets & desktops (>= 640px).
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const overlay = overlayRef.current;
    if (!panel || !overlay || closing) return;
    return attachSwipeDismiss({
      panel,
      overlay,
      scrim: scrimRef.current,
      getAxis: () => (window.innerWidth < 640 ? 'bottom' : isLeft ? 'left' : 'right'),
      onDismiss: () => closeRef.current(),
      isGrabberTarget: (target) => Boolean(target instanceof Element && target.closest('[data-sheet-grabber]')),
    });
  }, [closing, isLeft]);

  return (
    <div
      ref={overlayRef}
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-reader-drawer-overlay fixed inset-0 z-[var(--plip-z-modal,70)] flex items-end sm:items-stretch ${
        isLeft ? 'sm:justify-start' : 'sm:justify-end'
      } ${
        hasMacOverlayTitlebar() ? 'pointer-fine:sm:pt-9' : ''
      }`}
      onClick={onClose}
    >
      <div
        ref={scrimRef}
        data-motion-scrim=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[var(--plip-modal-scrim)]"
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-reader-slide-drawer={closing ? undefined : ''}
        data-sheet-detent={detent}
        onClick={(e) => e.stopPropagation()}
        className={`plip-reader-sheet-mobile relative z-[1] flex w-full ${
          detent === 'full' ? 'h-[92dvh]' : 'h-[74dvh]'
        } rounded-t-[20px] sm:h-full ${maxWidth} flex-col overflow-hidden sm:rounded-2xl bg-[var(--plip-surface)] shadow-[var(--plip-drawer-shadow)] plip-safe-bottom plip-motion-panel ${
          isLeft ? 'plip-motion-panel-left' : 'plip-motion-panel-right'
        }`}
      >
        <div
          data-sheet-grabber=""
          role="button"
          tabIndex={-1}
          aria-label={detent === 'full' ? translate('收窄面板') : translate('展开面板')}
          onClick={() => {
            triggerHaptic('selection');
            setDetent((prev) => (prev === 'full' ? 'medium' : 'full'));
          }}
          onTouchStart={(event) => {
            if (event.touches.length === 1) grabStartYRef.current = event.touches[0].clientY;
          }}
          onTouchEnd={(event) => {
            const startY = grabStartYRef.current;
            grabStartYRef.current = null;
            if (startY === null || event.changedTouches.length !== 1) return;
            const dy = event.changedTouches[0].clientY - startY;
            if (dy < -28 && detent !== 'full') {
              triggerHaptic('selection');
              setDetent('full');
            }
          }}
          className="plip-sheet-grabber-zone shrink-0 cursor-pointer sm:hidden"
        >
          <span className="plip-sheet-grabber" />
        </div>
        {children}
      </aside>
    </div>
  );
}
