import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useModalLayer } from '../../hooks/useModalLayer';
import { DrawerCloseButton } from './Drawer';
import { useMotionClosing } from './MotionPresence';

interface ModalDialogProps {
  label: string;
  descriptionId?: string;
  onClose?: () => void;
  toggleKey?: string;
  width?: string;
  align?: 'center' | 'top';
  children: ReactNode;
}

export function ModalDialog({
  label,
  descriptionId,
  onClose,
  toggleKey,
  width = 'max-w-md',
  align = 'center',
  children,
}: ModalDialogProps) {
  const closing = useMotionClosing();
  const panelRef = useRef<HTMLDivElement>(null);
  const pressedBackdropRef = useRef(false);
  const { inheritedPaper } = useModalLayer({
    panelRef,
    closing,
    onClose,
    toggleKey,
  });

  return createPortal(
    <div
      data-paper={inheritedPaper}
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-modal-overlay fixed inset-0 z-[var(--plip-z-modal,70)] flex justify-center overscroll-contain bg-[var(--plip-modal-scrim)] px-3.5 sm:px-6 pb-[max(0.875rem,var(--plip-safe-bottom))] sm:pb-6 ${
        align === 'top'
          ? 'items-start pt-[max(8vh,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+12px))] sm:pt-[max(12vh,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+16px))]'
          : 'items-center pt-[max(0.875rem,var(--plip-top-inset,env(safe-area-inset-top,0px)))] sm:pt-6'
      }`}
      onPointerDown={(event) => {
        pressedBackdropRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        event.stopPropagation();
        const shouldClose = pressedBackdropRef.current && event.target === event.currentTarget;
        pressedBackdropRef.current = false;
        if (shouldClose) onClose?.();
      }}
    >
      <div
        ref={panelRef}
        data-app-drawer={closing ? undefined : ''}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-describedby={descriptionId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (!event.metaKey && !event.ctrlKey) event.stopPropagation();
        }}
        className={`plip-motion-dialog flex max-h-[min(84dvh,720px)] w-full min-w-0 flex-col overflow-hidden overscroll-contain rounded-[14px] bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-modal-shadow)] outline-none ${width}`}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function ModalHeader({ title, onClose, icon }: { title: string; onClose?: () => void; icon?: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2.5 bg-[var(--plip-surface)] px-4 pt-2.5 pb-1.5 sm:px-4 sm:pt-3 sm:pb-2">
      <div className="flex min-w-0 items-center gap-2">
        {icon}
        <h2 className="text-[13.5px] font-semibold leading-snug tracking-[-0.01em] text-[var(--plip-ink)] [overflow-wrap:anywhere]">{title}</h2>
      </div>
      <DrawerCloseButton onClose={onClose} />
    </div>
  );
}
