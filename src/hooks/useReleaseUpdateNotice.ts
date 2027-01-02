import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getBundledAppVersion, normalizeDisplayBuild } from '../lib/appVersion';
import {
  detectReleasePlatformKey,
  extractLatestPlatformBuild,
  fetchLatestReleaseMetadata,
  isReleaseNewer,
  pickReleaseDownloadUrl,
  releaseDismissKey,
  summarizeReleaseNotes,
  type LatestReleaseMetadata,
} from '../lib/appUpdateCheck';
import { resolveEffectiveDownloadRoute } from '../lib/downloadRoute';
import { isTauriApp } from '../lib/native/tauriBridge';
import { openExternalUrl } from '../lib/web/siteLinks';

const CHECK_INTERVAL = 60 * 60_000;
const DISMISSED_KEY = 'plip.dismissed-release-notice';

interface NativeAppVersionInfo {
  version: string;
  build?: number | null;
}

type ReleaseNoticePhase = 'idle' | 'checking' | 'current' | 'available' | 'failed';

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
    // Ignore storage quota / privacy mode errors.
  }
}

/**
 * Fallback new-version checker for platforms without an active native auto-updater
 * or PWA service worker (iOS App Store / TestFlight, macOS App Store, local unsigned
 * desktop builds, and standard browser sessions).
 */
export function useReleaseUpdateNotice(enabled: boolean) {
  const [currentInfo, setCurrentInfo] = useState(() => getBundledAppVersion());
  const [phase, setPhase] = useState<ReleaseNoticePhase>('idle');
  const [latest, setLatest] = useState<LatestReleaseMetadata | null>(null);
  const [latestBuild, setLatestBuild] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState(readDismissedKey);
  const mounted = useRef(false);
  const busy = useRef(false);
  const lastCheck = useRef<number | undefined>(undefined);
  const currentRef = useRef(currentInfo);
  currentRef.current = currentInfo;

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    if (isTauriApp()) {
      void invoke<NativeAppVersionInfo>('app_version_info')
        .then((value) => {
          if (cancelled || !value?.version) return;
          const build = normalizeDisplayBuild(value.build) ?? getBundledAppVersion().build;
          setCurrentInfo({ version: value.version, build });
        })
        .catch(() => {
          // Keep bundled compile-time version & build fallback.
        });
    }
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, []);

  const checkNow = useCallback(async (manual = false) => {
    if (!mounted.current || busy.current) return;
    if (!currentRef.current.version) return;
    busy.current = true;
    lastCheck.current = Date.now();
    setPhase('checking');
    try {
      const metadata = await fetchLatestReleaseMetadata();
      if (!mounted.current) return;
      if (!metadata) {
        setPhase(manual ? 'failed' : 'idle');
        return;
      }
      const platform = detectReleasePlatformKey();
      const candidateBuild = extractLatestPlatformBuild(metadata, platform);
      const newer = isReleaseNewer(
        metadata.version,
        candidateBuild,
        currentRef.current.version,
        currentRef.current.build,
      );
      if (newer) {
        setLatest(metadata);
        setLatestBuild(candidateBuild);
        setPhase('available');
        if (manual) {
          setDismissedKey('');
          writeDismissedKey('');
        }
      } else {
        setLatest(null);
        setLatestBuild(null);
        setPhase('current');
      }
    } catch {
      if (mounted.current) setPhase(manual ? 'failed' : 'idle');
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    if (!enabled || !currentInfo.version) return;
    const checkInForeground = () => {
      if (
        document.visibilityState === 'visible' &&
        navigator.onLine &&
        (lastCheck.current === undefined || Date.now() - lastCheck.current >= CHECK_INTERVAL)
      ) {
        void checkNow(false);
      }
    };
    const checkAfterReconnect = () => {
      if (document.visibilityState === 'visible') void checkNow(false);
    };
    const initialTimer = window.setTimeout(checkInForeground, 2500);
    const interval = window.setInterval(checkInForeground, CHECK_INTERVAL);
    document.addEventListener('visibilitychange', checkInForeground);
    window.addEventListener('focus', checkInForeground);
    window.addEventListener('online', checkAfterReconnect);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', checkInForeground);
      window.removeEventListener('focus', checkInForeground);
      window.removeEventListener('online', checkAfterReconnect);
    };
  }, [checkNow, currentInfo.version, enabled]);

  const currentDismissKey = latest ? releaseDismissKey(latest.version, latestBuild) : '';
  const hasUpdate = phase === 'available' && Boolean(latest);
  const dismissed = Boolean(currentDismissKey && dismissedKey === currentDismissKey);

  const dismiss = useCallback(() => {
    if (!currentDismissKey) return;
    setDismissedKey(currentDismissKey);
    writeDismissedKey(currentDismissKey);
  }, [currentDismissKey]);

  const openDownload = useCallback(async () => {
    const platform = detectReleasePlatformKey();
    const route = await resolveEffectiveDownloadRoute().catch(() => 'cn' as const);
    const url = pickReleaseDownloadUrl(latest, platform, route);
    await openExternalUrl(url);
  }, [latest]);

  const manualCheck = useCallback(() => checkNow(true), [checkNow]);
  const notesPreview = useMemo(() => summarizeReleaseNotes(latest?.notes), [latest?.notes]);

  return useMemo(
    () => ({
      currentVersion: currentInfo.version,
      currentBuild: currentInfo.build,
      phase,
      latestVersion: latest?.version ?? null,
      latestBuild,
      notesPreview,
      hasUpdate,
      dismissed,
      checkNow: manualCheck,
      dismiss,
      openDownload,
    }),
    [
      currentInfo.build,
      currentInfo.version,
      dismiss,
      dismissed,
      hasUpdate,
      latest?.version,
      latestBuild,
      manualCheck,
      notesPreview,
      openDownload,
      phase,
    ],
  );
}

export type ReleaseUpdateNotice = ReturnType<typeof useReleaseUpdateNotice>;
