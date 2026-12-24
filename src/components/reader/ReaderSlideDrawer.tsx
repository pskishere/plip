import type { ReactNode } from 'react';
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

export function ReaderSlideDrawer({
  side,
  label,
  maxWidth = 'max-w-md',
  onClose,
  children,
}: ReaderSlideDrawerProps) {
  const closing = useMotionClosing();
  const isLeft = side === 'left';

  return (
    <div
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
