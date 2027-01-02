import { useEffect } from 'react';
import {
  isNativeMobileApp,
  setMobileBrightness,
  setMobileKeepScreenOn,
  setMobileStatusBarHidden,
  setMobileVolumePageTurn,
} from '../../../lib/native/mobileNative';

export interface ReaderNativeMobileOptions {
  active?: boolean;
  volumePageTurn?: boolean;
  keepScreenOn?: boolean;
  hideStatusBar?: boolean;
}

export function useReaderNativeMobile(options?: ReaderNativeMobileOptions) {
  const nativeMobile = isNativeMobileApp();
  const active = options?.active ?? true;
  const volumePageTurn = Boolean(active && options?.volumePageTurn);
  const keepScreenOn = Boolean(active && options?.keepScreenOn);
  const hideStatusBar = Boolean(active && options?.hideStatusBar);

  // Keep OS screen brightness under system control, while syncing reader-scoped
  // hardware page-turn keys, keep-screen-on, and status bar visibility.
  useEffect(() => {
    if (!nativeMobile) return;
    setMobileBrightness(null);
    setMobileKeepScreenOn(keepScreenOn);
    setMobileStatusBarHidden(hideStatusBar);
    setMobileVolumePageTurn(volumePageTurn);
    return () => {
      setMobileKeepScreenOn(false);
      setMobileStatusBarHidden(false);
      setMobileVolumePageTurn(false);
    };
  }, [hideStatusBar, keepScreenOn, nativeMobile, volumePageTurn]);
}
