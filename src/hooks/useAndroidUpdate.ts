import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Channel, invoke } from '@tauri-apps/api/core';
import { isEinkBuild } from '../lib/eink';
import { isTauriApp } from '../lib/native/tauriBridge';
import { releaseDismissKey, summarizeReleaseNotes } from '../lib/appUpdateCheck';
import { getDownloadRoute } from '../lib/downloadRoute';
import { OFFICIAL_WEBSITE_URL, openExternalUrl } from '../lib/web/siteLinks';

const CHECK_INTERVAL = 60 * 60_000;
const DISMISSED_KEY = 'plip.dismissed-android-update';
const command = 'plugin:plip-android-update|';

function isSignatureMismatchError(error: unknown): boolean {
  const message =
    typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : String(error ?? '');
  return message.includes('updateSignatureMismatch');
}

function readDismissedKey(): string {
  try {
    return localStorage.getItem(DISMISSED_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeDismissedKey(key: string): void {
  try {
    if (key) localStorage.setItem(DISMISSED_KEY, key);
    else localStorage.removeItem(DISMISSED_KEY);
  } catch {
    // Ignore storage errors.
  }
}

interface AndroidUpdateInfo {
  version: string;
  build: number;
  canUpdate: boolean;
}

interface AndroidRelease {
  version: string;
  build: number;
  url: string;
  mirrors?: string[];
  sha256: string;
  notes: string;
}

type UpdateState =
  | { phase: 'idle' | 'checking' | 'current' | 'checkFailed'; release?: never }
  | {
      phase: 'available' | 'downloading' | 'downloadFailed' | 'ready' | 'installing'
        | 'permission' | 'installer' | 'installFailed' | 'signatureMismatch';
      release: AndroidRelease;
    };

export function useAndroidUpdate(_onToast?: (message: string) => void) {
  const [info, setInfo] = useState<AndroidUpdateInfo>();
  const [resolved, setResolved] = useState(
    () => !isTauriApp() || !/\bAndroid\b/i.test(navigator.userAgent),
  );
  const [state, setState] = useState<UpdateState>({ phase: 'idle' });
  const [percent, setPercent] = useState<number | null>(null);
  const [dismissedKey, setDismissedKey] = useState(readDismissedKey);
  const mounted = useRef(false);
  const busy = useRef(false);
  const lastCheck = useRef<number | undefined>(undefined);
  const canUpdate = info?.canUpdate ?? false;
  const hasRelease = Boolean(state.release);

  useEffect(() => {
    if (!isTauriApp() || !/\bAndroid\b/i.test(navigator.userAgent)) {
      setResolved(true);
      return;
    }
    mounted.current = true;
    let cancelled = false;
    void invoke<AndroidUpdateInfo>(`${command}info`).then(value => {
      if (!cancelled) {
        setInfo(value);
        setResolved(true);
      }
    }).catch(error => {
      console.warn('Could not read Android update support', error);
      if (!cancelled) setResolved(true);
    });
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, []);

  const check = useCallback(async (manual: boolean) => {
    if (!canUpdate || busy.current || !mounted.current) return;
    busy.current = true;
    lastCheck.current = Date.now();
    setState({ phase: 'checking' });
    try {
      const release = await invoke<AndroidRelease | null>(`${command}check`, {
        channel: isEinkBuild() ? 'eink' : 'default',
      });
      if (!mounted.current) return;
      setState(release ? { phase: 'available', release } : { phase: 'current' });
      if (manual && release) {
        setDismissedKey('');
        writeDismissedKey('');
      }
    } catch (error) {
      console.warn('Android update check failed', error);
      if (mounted.current) setState({ phase: 'checkFailed' });
    } finally {
      busy.current = false;
    }
  }, [canUpdate]);

  useEffect(() => {
    if (!canUpdate || hasRelease) return;
    const checkInForeground = () => {
      if (document.visibilityState === 'visible' && navigator.onLine &&
          (lastCheck.current === undefined || Date.now() - lastCheck.current >= CHECK_INTERVAL)) {
        void check(false);
      }
    };
    const checkOnReconnect = () => {
      if (document.visibilityState === 'visible') void check(false);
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
    setPercent(null);
    setDismissedKey('');
    writeDismissedKey('');
    setState({ phase: 'downloading', release });
    try {
      const onProgress = new Channel<{ percent?: number }>();
      onProgress.onmessage = (payload) => {
        if (mounted.current && typeof payload?.percent === 'number') {
          setPercent(Math.max(0, Math.min(100, Math.round(payload.percent))));
        }
      };
      await invoke(`${command}download`, {
        url: release.url,
        mirrors: release.mirrors ?? [],
        route: getDownloadRoute(),
        onProgress,
        sha256: release.sha256,
        build: release.build,
      });
      if (!mounted.current) return;
      setPercent(100);
      setState({ phase: 'installing', release });
      try {
        const phase = await invoke<'installer' | 'permission'>(`${command}install`, {
          sha256: release.sha256, build: release.build,
        });
        if (mounted.current) setState({ phase, release });
      } catch (installError) {
        console.warn('Android update auto-install failed', installError);
        if (mounted.current) {
          setState({
            phase: isSignatureMismatchError(installError) ? 'signatureMismatch' : 'installFailed',
            release,
          });
        }
      }
    } catch (error) {
      console.warn('Android update download failed', error);
      if (mounted.current) {
        setState({
          phase: isSignatureMismatchError(error) ? 'signatureMismatch' : 'downloadFailed',
          release,
        });
      }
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
      if (mounted.current) {
        setState({
          phase: isSignatureMismatchError(error) ? 'signatureMismatch' : 'installFailed',
          release,
        });
      }
    } finally {
      busy.current = false;
    }
  }

  async function openDownload() {
    const release = state.release;
    const route = getDownloadRoute();
    const targetUrl = route === 'official'
      ? release?.url || release?.mirrors?.[0] || OFFICIAL_WEBSITE_URL
      : release?.mirrors?.[0] || release?.url || OFFICIAL_WEBSITE_URL;
    await openExternalUrl(targetUrl);
  }

  const actionsRef = useRef({ check, download, install, openDownload });
  actionsRef.current = { check, download, install, openDownload };

  useEffect(() => {
    if (state.phase !== 'permission') return;
    const resumeInstall = () => {
      if (document.visibilityState === 'visible') {
        void actionsRef.current.install();
      }
    };
    document.addEventListener('visibilitychange', resumeInstall);
    window.addEventListener('focus', resumeInstall);
    return () => {
      document.removeEventListener('visibilitychange', resumeInstall);
      window.removeEventListener('focus', resumeInstall);
    };
  }, [state.phase]);

  const activeDismissKey = state.release
    ? releaseDismissKey(state.release.version, state.release.build)
    : '';
  const dismissed = Boolean(activeDismissKey && dismissedKey === activeDismissKey);
  const notesPreview = useMemo(
    () => summarizeReleaseNotes(state.release?.notes),
    [state.release?.notes],
  );

  const dismiss = useCallback(() => {
    if (!activeDismissKey) return;
    setDismissedKey(activeDismissKey);
    writeDismissedKey(activeDismissKey);
  }, [activeDismissKey]);

  const checkNow = useCallback(() => actionsRef.current.check(true), []);
  const downloadCb = useCallback(() => actionsRef.current.download(), []);
  const installCb = useCallback(() => actionsRef.current.install(), []);
  const openDownloadCb = useCallback(() => actionsRef.current.openDownload(), []);

  return useMemo(
    () => ({
      info,
      resolved,
      state,
      percent,
      hasUpdate: hasRelease,
      dismissed,
      notesPreview,
      dismiss,
      checkNow,
      download: downloadCb,
      install: installCb,
      openDownload: openDownloadCb,
    }),
    [checkNow, dismiss, dismissed, downloadCb, hasRelease, info, installCb, notesPreview, openDownloadCb, percent, resolved, state],
  );
}

export type AndroidUpdate = ReturnType<typeof useAndroidUpdate>;
