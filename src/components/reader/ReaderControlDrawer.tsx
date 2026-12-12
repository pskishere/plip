import type { ReactNode } from 'react';
import { isIosDevice } from '../../lib/iosKeyboard';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { Drawer, DrawerHeader } from '../common/Drawer';

export const READER_CONTROL_BODY = 'min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--plip-surface)]';
export const READER_CONTROL_SECTION = 'space-y-2.5 px-4 py-3 sm:px-5';
export const READER_CONTROL_TITLE = 'flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--plip-ink-muted)]';

export function ReaderControlDrawer({ title, onClose, toggleKey, children }: {
  title: string;
  onClose: () => void;
  toggleKey?: string;
  children: ReactNode;
}) {
  const desktopApp = isTauriApp() && !isIosDevice() && !/Android/i.test(navigator.userAgent);
  return (
    <Drawer label={title} placement={desktopApp ? 'side' : 'responsive'}
      width={desktopApp ? 'max-w-[380px]' : 'sm:max-w-[380px]'} onClose={onClose} toggleKey={toggleKey}>
      <DrawerHeader title={title} onClose={onClose} />
      {children}
    </Drawer>
  );
}
