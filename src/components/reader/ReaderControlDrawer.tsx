import type { ReactNode } from 'react';
import { Drawer, DrawerHeader } from '../common/Drawer';

export const READER_CONTROL_BODY = 'plip-drawer-scroll-body min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--plip-surface)] pb-[max(1.75rem,calc(var(--plip-safe-bottom)+0.75rem))] sm:pb-5';
export const READER_CONTROL_SECTION = 'space-y-3 px-5 py-2.5 first:pt-3.5 sm:px-5';
export const READER_CONTROL_TITLE = 'flex items-center gap-1.5 text-[13px] font-semibold tracking-[-0.01em] text-[var(--plip-ink)]';

export function ReaderControlDrawer({
  title,
  onClose,
  toggleKey,
  width = 'sm:max-w-[380px]',
  mobileMaxHeight,
  header,
  children,
}: {
  title: string;
  onClose: () => void;
  toggleKey?: string;
  width?: string;
  mobileMaxHeight?: string;
  header?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Drawer
      label={title}
      placement="responsive"
      width={width}
      mobileMaxHeight={mobileMaxHeight}
      transparentBackdrop
      onClose={onClose}
      toggleKey={toggleKey}
    >
      {header ?? <DrawerHeader title={title} onClose={onClose} />}
      {children}
    </Drawer>
  );
}
