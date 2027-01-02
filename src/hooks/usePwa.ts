import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  applyPwaUpdate,
  checkForPwaUpdate,
  dismissPwaInstallBanner,
  dismissPwaUpdateNotice,
  getPwaSnapshot,
  initPwaRuntime,
  promptPwaInstall,
  subscribePwaSnapshot,
  type PwaRuntimeSnapshot,
} from '../lib/pwa';

export interface PwaController extends PwaRuntimeSnapshot {
  promptInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
  dismissInstallBanner: () => void;
  checkForUpdate: () => Promise<'available' | 'current' | 'unavailable' | 'failed'>;
  applyUpdate: () => Promise<boolean>;
  dismissUpdateNotice: () => void;
}

export function usePwa(): PwaController {
  useEffect(() => {
    initPwaRuntime();
  }, []);

  const state = useSyncExternalStore(subscribePwaSnapshot, getPwaSnapshot, getPwaSnapshot);

  const promptInstall = useCallback(() => promptPwaInstall(), []);
  const dismissInstallBanner = useCallback(() => dismissPwaInstallBanner(), []);
  const checkForUpdate = useCallback(() => checkForPwaUpdate(), []);
  const applyUpdate = useCallback(() => applyPwaUpdate(), []);
  const dismissUpdateNotice = useCallback(() => dismissPwaUpdateNotice(), []);

  return useMemo(() => ({
    ...state,
    promptInstall,
    dismissInstallBanner,
    checkForUpdate,
    applyUpdate,
    dismissUpdateNotice,
  }), [state, promptInstall, dismissInstallBanner, checkForUpdate, applyUpdate, dismissUpdateNotice]);
}
