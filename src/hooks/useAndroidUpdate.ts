import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { translate } from '../lib/i18n';
import { isTauriApp } from '../lib/native/tauriBridge';

const CHECK_INTERVAL = 60 * 60_000;
const command = 'plugin:plip-android-update|';

interface AndroidUpdateInfo {
  version: string;
  build: number;
  canUpdate: boolean;
}

interface AndroidRelease {
  version: string;
  build: number;
  url: string;
  sha256: string;
  notes: string;
}

type UpdateState =
  | { phase: 'idle' | 'checking' | 'current' | 'checkFailed'; release?: never }
  | {
      phase: 'available' | 'downloading' | 'downloadFailed' | 'ready' | 'installing'
        | 'permission' | 'installer' | 'installFailed';
      release: AndroidRelease;
    };

export function useAndroidUpdate(onToast: (message: string) => void) {
  const [info, setInfo] = useState<AndroidUpdateInfo>();
  const [state, setState] = useState<UpdateState>({ phase: 'idle' });
  const mounted = useRef(false);
  const busy = useRef(false);
  const lastCheck = useRef<number | undefined>(undefined);
  const canUpdate = info?.canUpdate ?? false;
  const hasRelease = Boolean(state.release);

  useEffect(() => {
    if (!isTauriApp() || !/\bAndroid\b/i.test(navigator.userAgent)) return;
    mounted.current = true;
    let cancelled = false;
    void invoke<AndroidUpdateInfo>(`${command}info`).then(value => {
      if (!cancelled) setInfo(value);
    }).catch(error => console.warn('Could not read Android update support', error));
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, []);

  const check = useCallback(async (notify: boolean) => {
    if (!canUpdate || busy.current || !mounted.current) return;
    busy.current = true;
    lastCheck.current = Date.now();
    setState({ phase: 'checking' });
    try {
      const release = await invoke<AndroidRelease | null>(`${command}check`);
      if (!mounted.current) return;
      setState(release ? { phase: 'available', release } : { phase: 'current' });
      if (notify && release) onToast(translate('发现新版本 {version}', { version: release.version }));
    } catch (error) {
      console.warn('Android update check failed', error);
      if (mounted.current) setState({ phase: 'checkFailed' });
    } finally {
      busy.current = false;
    }
  }, [canUpdate, onToast]);

  useEffect(() => {
    if (!canUpdate || hasRelease) return;
    const checkInForeground = () => {
      if (document.visibilityState === 'visible' && navigator.onLine &&
          (lastCheck.current === undefined || Date.now() - lastCheck.current >= CHECK_INTERVAL)) {
        void check(true);
      }
    };
    const checkOnReconnect = () => {
      if (document.visibilityState === 'visible') void check(true);
    };
    checkInForeground();
    const timer = window.setInterval(checkInForeground, CHECK_INTERVAL);
    document.addEventListener('visibilitychange', checkInForeground);
    window.addEventListener('focus', checkInForeground);
    window.addEventListener('online', checkOnReconnect);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', checkInForeground);
      window.removeEventListener('focus', checkInForeground);
      window.removeEventListener('online', checkOnReconnect);
    };
  }, [canUpdate, check, hasRelease]);

  async function download() {
    const release = state.release;
    if (!release || busy.current || !mounted.current) return;
    busy.current = true;
    setState({ phase: 'downloading', release });
    try {
      await invoke(`${command}download`, { url: release.url, sha256: release.sha256, build: release.build });
      if (mounted.current) setState({ phase: 'ready', release });
    } catch (error) {
      console.warn('Android update download failed', error);
      if (mounted.current) setState({ phase: 'downloadFailed', release });
    } finally {
      busy.current = false;
    }
  }

  async function install() {
    const release = state.release;
    if (!release || busy.current || !mounted.current) return;
    busy.current = true;
    setState({ phase: 'installing', release });
    try {
      const phase = await invoke<'installer' | 'permission'>(`${command}install`, {
        sha256: release.sha256, build: release.build,
      });
      if (mounted.current) setState({ phase, release });
    } catch (error) {
      console.warn('Android update installer failed', error);
      if (mounted.current) setState({ phase: 'installFailed', release });
    } finally {
      busy.current = false;
    }
  }

  return { info, state, checkNow: () => check(false), download, install };
}

export type AndroidUpdate = ReturnType<typeof useAndroidUpdate>;
