import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { isTauriApp } from '../lib/native/tauriBridge';

const CHECK_INTERVAL = 60 * 60_000;
const IDLE_BEFORE_INSTALL = 15_000;
const preferencesKey = 'plip.desktop-update-preferences';

function readPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(preferencesKey) ?? 'null');
    return { autoUpdate: saved?.autoUpdate !== false, autoRestart: saved?.autoRestart !== false };
  } catch {
    return { autoUpdate: true, autoRestart: true };
  }
}

type Phase = 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'installing'
  | 'checkFailed' | 'downloadFailed' | 'installFailed' | 'restart';

export function useMacUpdate(canAutoInstall: () => boolean) {
  const [info, setInfo] = useState<{ version: string; canUpdate: boolean } | null>(null);
  const [preferences, setPreferences] = useState(readPreferences);
  const { autoUpdate, autoRestart } = preferences;
  const canUpdate = info?.canUpdate ?? false;
  const [phase, setPhase] = useState<Phase>('idle');
  const [percent, setPercent] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const resource = useRef<Update | null>(null);
  const restartPending = useRef(false);
  const lastCheck = useRef<number | undefined>(undefined);
  const mayAutoInstall = useEffectEvent(canAutoInstall);

  const checkNow = useCallback(async () => {
    if (!canUpdate || !mounted.current || busy.current || resource.current || restartPending.current) return;
    lastCheck.current = Date.now();
    busy.current = true;
    setPhase('checking');
    let update: Update | null = null;
    try {
      update = await check({ timeout: 15_000 });
      if (!mounted.current) return;
      if (!update) {
        setPhase('current');
        return;
      }

      setPercent(null);
      setDismissed(false);
      setPhase('downloading');
      let bytes = 0;
      let total = 0;
      await update.download(event => {
        if (event.event === 'Started') total = event.data.contentLength ?? 0;
        if (event.event === 'Progress') {
          bytes += event.data.chunkLength;
          if (total && mounted.current) setPercent(Math.min(100, Math.floor(bytes * 100 / total)));
        }
      }, { timeout: 120_000 });

      if (!mounted.current) return;
      resource.current = update;
      update = null;
      setPhase('ready');
    } catch (error) {
      console.warn('Desktop update check or download failed', error);
      if (mounted.current) setPhase(update ? 'downloadFailed' : 'checkFailed');
    } finally {
      if (update) void update.close().catch(console.warn);
      busy.current = false;
    }
  }, [canUpdate]);

  useEffect(() => {
    if (!isTauriApp()) return;
    mounted.current = true;
    let cancelled = false;
    void invoke<{ version: string; canUpdate: boolean } | null>('desktop_update_info').then(value => {
      if (!cancelled) setInfo(value);
    }).catch(console.warn);
    return () => {
      cancelled = true;
      mounted.current = false;
      if (resource.current) void resource.current.close().catch(console.warn);
      resource.current = null;
    };
  }, []);

  useEffect(() => {
    if (!canUpdate || !autoUpdate) return;
    const checkInForeground = () => {
      if (document.visibilityState === 'visible' && navigator.onLine &&
          (lastCheck.current === undefined || Date.now() - lastCheck.current >= CHECK_INTERVAL)) {
        void checkNow();
      }
    };
    const checkAfterReconnect = () => {
      if (document.visibilityState === 'visible') void checkNow();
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
  }, [autoUpdate, canUpdate, checkNow]);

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

  return {
    currentVersion: info?.version, canUpdate, autoUpdate, autoRestart, phase, percent, dismissed,
    setAutoUpdate: (enabled: boolean) => setPreferences(current => ({ ...current, autoUpdate: enabled })),
    setAutoRestart: (enabled: boolean) => setPreferences(current => ({ ...current, autoRestart: enabled })),
    dismiss: () => setDismissed(true), checkNow, install: () => install(),
  };
}

export type MacUpdate = ReturnType<typeof useMacUpdate>;
