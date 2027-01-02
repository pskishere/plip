import { lazy, type ComponentType } from 'react';
import { DeferredViewStatus } from './DeferredView';

const TAB_LOADING_DELAY_MS = 150;

export function deferredTab<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  let settled = false;
  const View = lazy(() => load().finally(() => { settled = true; }));
  // React may retain a fallback briefly after the module has loaded.
  const isPending = () => !settled;
  const fallback = (failed: boolean, onBack?: () => void) => (
    <DeferredViewStatus failed={failed} onBack={onBack} delayMs={TAB_LOADING_DELAY_MS} isPending={isPending} />
  );
  return [View, fallback] as const;
}
