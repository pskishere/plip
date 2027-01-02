import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { isTauriApp } from '../lib/native/tauriBridge';
import { getBundledAppVersion, normalizeDisplayBuild } from '../lib/appVersion';
import { parseUpdaterVersion, releaseDismissKey, summarizeReleaseNotes } from '../lib/appUpdateCheck';
import { invalidateDownloadRouteProbe, resolveEffectiveDownloadRoute } from '../lib/downloadRoute';

const CHECK_INTERVAL = 60 * 60_000;
const IDLE_BEFORE_INSTALL = 15_000;
const preferencesKey = 'plip.desktop-update-preferences';
const dismissedKeyStorage = 'plip.dismissed-desktop-update';

function readPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(preferencesKey) ?? 'null');
    return { autoUpdate: saved?.autoUpdate !== false, autoRestart: saved?.autoRestart !== false };
  } catch {
    return { autoUpdate: true, autoRestart: true };
  }
}

function readDismissedKey(): string {
  try {
    return localStorage.getItem(dismissedKeyStorage) ?? '';
  } catch {
    return '';
  }
}

function writeDismissedKey(key: string): void {
  try {
    if (key) localStorage.setItem(dismissedKeyStorage, key);
    else localStorage.removeItem(dismissedKeyStorage);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

type Phase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing'
  | 'checkFailed' | 'downloadFailed' | 'installFailed' | 'restart';

interface DiscoveredRelease {
  version: string;
  build: string | null;
  notes: string;
}

export function useMacUpdate(canAutoInstall: () => boolean) {
  const [info, setInfo] = useState<{ version: string; build?: number | null; canUpdate: boolean } | null>(null);
  const [resolved, setResolved] = useState(() => !isTauriApp());
  const [preferences, setPreferences] = useState(readPreferences);
  const { autoUpdate, autoRestart } = preferences;
  const canUpdate = info?.canUpdate ?? false;
  const [phase, setPhase] = useState<Phase>('idle');
  const [percent, setPercent] = useState<number | null>(null);
  const [available, setAvailable] = useState<DiscoveredRelease | null>(null);
  const [dismissedKey, setDismissedKey] = useState(readDismissedKey);
  const busy = useRef(false);
  const mounted = useRef(false);
  const resource = useRef<Update | null>(null);
  const pendingResource = useRef<Update | null>(null);
  const restartPending = useRef(false);
  const lastCheck = useRef<number | undefined>(undefined);
  const autoUpdateRef = useRef(autoUpdate);
  autoUpdateRef.current = autoUpdate;
  const mayAutoInstall = useEffectEvent(canAutoInstall);

  const downloadCandidate = useCallback(async (candidate: Update, preferredRoute: 'cn' | 'official') => {
    const fallbackRoute = preferredRoute === 'cn' ? 'official' : 'cn';
    let current = candidate;
    setPercent(null);
    setPhase('downloading');
    const runDownload = async (target: Update) => {
      let bytes = 0;
      let total = 0;
      await target.download(event => {
        if (event.event === 'Started') total = event.data.contentLength ?? 0;
        if (event.event === 'Progress') {
          bytes += event.data.chunkLength;
          if (total && mounted.current) setPercent(Math.min(100, Math.floor(bytes * 100 / total)));
        }
      }, { timeout: 300_000 });
    };
    try {
      await runDownload(current);
    } catch (primaryErr) {
      if (!mounted.current) {
        void current.close().catch(console.warn);
        throw primaryErr;
      }
      invalidateDownloadRouteProbe();
      const alternate = await check({
        timeout: 15_000,
        headers: { 'x-plip-download-route': fallbackRoute },
      }).catch(() => null);
      if (!alternate || !mounted.current) {
        void current.close().catch(console.warn);
        throw primaryErr;
      }
      void current.close().catch(console.warn);
      current = alternate;
      setPercent(null);
      try {
        await runDownload(current);
      } catch (secondaryErr) {
        void current.close().catch(console.warn);
        throw secondaryErr;
      }
    }
    if (!mounted.current) {
      void current.close().catch(console.warn);
      return;
    }
    resource.current = current;
    setPercent(100);
    setPhase('ready');
  }, []);

  const checkForUpdate = useCallback(async (options?: { manual?: boolean; startDownload?: boolean }) => {
    const manual = options?.manual ?? false;
    const shouldDownload = options?.startDownload ?? autoUpdateRef.current;
    if (!canUpdate || !mounted.current || busy.current || resource.current || restartPending.current) return;
    lastCheck.current = Date.now();
    busy.current = true;
    setPhase('checking');
    let update: Update | null = null;
    let discovered = false;
    try {
      if (pendingResource.current) {
        void pendingResource.current.close().catch(console.warn);
        pendingResource.current = null;
      }
      const preferredRoute = await resolveEffectiveDownloadRoute().catch(() => 'cn' as const);
      update = await check({ timeout: 15_000, headers: { 'x-plip-download-route': preferredRoute } });
      if (!mounted.current) return;
      if (!update) {
        setAvailable(null);
        setPhase('current');
        return;
      }

      discovered = true;
      const parsed = parseUpdaterVersion(update.version);
      const nextRelease: DiscoveredRelease = {
        version: parsed.version || update.version,
        build: parsed.build,
        notes: update.body?.trim() ?? '',
      };
      setAvailable(nextRelease);
      if (manual) {
        setDismissedKey('');
        writeDismissedKey('');
      }

      if (!shouldDownload) {
        pendingResource.current = update;
        update = null;
        setPhase('available');
        return;
      }

      const target = update;
      update = null;
      await downloadCandidate(target, preferredRoute);
    } catch (error) {
      console.warn('Desktop update check or download failed', error);
      if (mounted.current) setPhase(discovered || update ? 'downloadFailed' : 'checkFailed');
    } finally {
      if (update) void update.close().catch(console.warn);
      busy.current = false;
    }
  }, [canUpdate, downloadCandidate]);

  const downloadNow = useCallback(async () => {
    if (!canUpdate || !mounted.current || busy.current || resource.current || restartPending.current) return;
    setDismissedKey('');
    writeDismissedKey('');
    const staged = pendingResource.current;
    if (!staged) {
      await checkForUpdate({ manual: true, startDownload: true });
      return;
    }
    pendingResource.current = null;
    busy.current = true;
    try {
      const preferredRoute = await resolveEffectiveDownloadRoute().catch(() => 'cn' as const);
      await downloadCandidate(staged, preferredRoute);
    } catch (error) {
      console.warn('Desktop update download failed', error);
      if (mounted.current) setPhase('downloadFailed');
    } finally {
      busy.current = false;
    }
  }, [canUpdate, checkForUpdate, downloadCandidate]);

  useEffect(() => {
    if (!isTauriApp()) {
      setResolved(true);
      return;
    }
    mounted.current = true;
    let cancelled = false;
    void invoke<{ version: string; build?: number | null; canUpdate: boolean } | null>('desktop_update_info').then(value => {
      if (!cancelled) {
        setInfo(value);
        setResolved(true);
      }
    }).catch(error => {
      console.warn(error);
      if (!cancelled) setResolved(true);
    });
    return () => {
      cancelled = true;
      mounted.current = false;
      if (resource.current) void resource.current.close().catch(console.warn);
      resource.current = null;
      if (pendingResource.current) void pendingResource.current.close().catch(console.warn);
      pendingResource.current = null;
    };
  }, []);

  // Always check for new versions on startup & foreground so users receive a
  // clear update prompt even when automatic background downloading is turned off.
  useEffect(() => {
    if (!canUpdate) return;
    const checkInForeground = () => {
      if (document.visibilityState === 'visible' && navigator.onLine &&
          (lastCheck.current === undefined || Date.now() - lastCheck.current >= CHECK_INTERVAL)) {
        void checkForUpdate({ manual: false, startDownload: autoUpdateRef.current });
      }
    };
    const checkAfterReconnect = () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdate({ manual: false, startDownload: autoUpdateRef.current });
      }
    };
    checkInForeground();
    const timer = window.setInterval(checkInForeground, CHECK_INTERVAL);
    document.addEventListener('visibilitychange', checkInForeground);
    window.addEventListener('focus', checkInForeground);
    window.addEventListener('online', checkAfterReconnect);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', checkInForeground);
      window.removeEventListener('focus', checkInForeground);
      window.removeEventListener('online', checkAfterReconnect);
    };
  }, [canUpdate, checkForUpdate]);

  useEffect(() => {
    if (!info) return;
    try {
      localStorage.setItem(preferencesKey, JSON.stringify(preferences));
    } catch {
      // Keep the current preferences available for this session.
    }
  }, [info, preferences]);

  const install = useCallback(async (restartAfterInstall = autoRestart, canRestart?: () => boolean) => {
    const update = resource.current;
    if (busy.current || (!update && !restartPending.current)) return;
    busy.current = true;
    setPhase('installing');
    try {
      if (update) {
        // On Windows the installer exits and relaunches the app itself.
        await update.install({ restartAfterInstall });
        resource.current = null;
        void update.close().catch(console.warn);
        restartPending.current = true;
        if (!restartAfterInstall) {
          setPhase('restart');
          return;
        }
      }
      if (canRestart && !canRestart()) {
        setPhase('restart');
        return;
      }
      await relaunch();
    } catch (error) {
      console.warn('Desktop update installation or restart failed', error);
      setPhase(restartPending.current ? 'restart' : 'installFailed');
    } finally {
      busy.current = false;
    }
  }, [autoRestart]);

  const activeDismissKey = available ? releaseDismissKey(available.version, available.build) : '';
  const dismissed = Boolean(activeDismissKey && dismissedKey === activeDismissKey);

  useEffect(() => {
    if (!autoUpdate || !autoRestart || phase !== 'ready' || dismissed) return;
    let timer: number;
    const idle = () => (
      document.visibilityState === 'visible' &&
      !document.activeElement?.closest('input, textarea, select, [contenteditable="true"]') &&
      mayAutoInstall()
    );
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (idle()) {
          void install(true, idle);
        } else {
          schedule();
        }
      }, IDLE_BEFORE_INSTALL);
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'focusin', 'visibilitychange'];
    for (const event of events) document.addEventListener(event, schedule, { passive: true });
    schedule();
    return () => {
      window.clearTimeout(timer);
      for (const event of events) document.removeEventListener(event, schedule);
    };
  }, [autoRestart, autoUpdate, dismissed, install, phase]);

  const setAutoUpdate = useCallback((enabled: boolean) => {
    setPreferences(current => ({ ...current, autoUpdate: enabled }));
  }, []);
  const setAutoRestart = useCallback((enabled: boolean) => {
    setPreferences(current => ({ ...current, autoRestart: enabled }));
  }, []);
  const dismiss = useCallback(() => {
    const key = activeDismissKey || 'pending';
    setDismissedKey(key);
    if (activeDismissKey) writeDismissedKey(activeDismissKey);
  }, [activeDismissKey]);
  const checkNow = useCallback(() => checkForUpdate({ manual: true }), [checkForUpdate]);
  const installNow = useCallback(() => install(), [install]);
  const currentVersion = info?.version;
  const currentBuild = normalizeDisplayBuild(info?.build) ?? (currentVersion ? getBundledAppVersion().build : null);
  const availableVersion = available?.version ?? null;
  const availableBuild = available?.build ?? null;
  const notesPreview = useMemo(() => summarizeReleaseNotes(available?.notes), [available?.notes]);
  const hasUpdate = phase === 'available' || phase === 'downloading' || phase === 'ready'
    || phase === 'installing' || phase === 'restart' || phase === 'downloadFailed' || phase === 'installFailed';

  return useMemo(() => ({
    currentVersion,
    currentBuild,
    availableVersion,
    availableBuild,
    notesPreview,
    hasUpdate,
    resolved,
    canUpdate,
    autoUpdate,
    autoRestart,
    phase,
    percent,
    dismissed,
    setAutoUpdate,
    setAutoRestart,
    dismiss,
    checkNow,
    download: downloadNow,
    install: installNow,
  }), [
    autoRestart,
    autoUpdate,
    availableBuild,
    availableVersion,
    canUpdate,
    checkNow,
    currentBuild,
    currentVersion,
    dismiss,
    dismissed,
    downloadNow,
    hasUpdate,
    installNow,
    notesPreview,
    percent,
    phase,
    resolved,
    setAutoRestart,
    setAutoUpdate,
  ]);
}

export type MacUpdate = ReturnType<typeof useMacUpdate>;
