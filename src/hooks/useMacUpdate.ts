import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { isTauriApp } from '../lib/native/tauriBridge';

const CHECK_INTERVAL = 60 * 60_000;
const IDLE_BEFORE_INSTALL = 15_000;

type Phase = 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'installing'
  | 'checkFailed' | 'downloadFailed' | 'installFailed' | 'restart';

export function useMacUpdate(canAutoInstall: () => boolean) {
  const [currentVersion, setCurrentVersion] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [percent, setPercent] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const resource = useRef<Update | null>(null);
  const restartPending = useRef(false);
  const mayAutoInstall = useEffectEvent(canAutoInstall);

  const checkNow = useCallback(async () => {
    if (!mounted.current || busy.current || resource.current || restartPending.current) return;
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
  }, []);

  useEffect(() => {
    if (!isTauriApp()) return;
    mounted.current = true;
    let cancelled = false;
    const checkInForeground = () => {
      if (document.visibilityState === 'visible') void checkNow();
    };
    let timer: number | undefined;
    void invoke<string | null>('mac_update_version').then(version => {
      if (cancelled || !version) return;
      setCurrentVersion(version);
      void checkNow();
      timer = window.setInterval(checkInForeground, CHECK_INTERVAL);
      window.addEventListener('online', checkInForeground);
    }).catch(console.warn);
    return () => {
      cancelled = true;
      mounted.current = false;
      window.clearInterval(timer);
      window.removeEventListener('online', checkInForeground);
      if (resource.current) void resource.current.close().catch(console.warn);
      resource.current = null;
    };
  }, [checkNow]);

  const install = useCallback(async () => {
    const update = resource.current;
    if (busy.current || (!update && !restartPending.current)) return;
    busy.current = true;
    setPhase('installing');
    try {
      if (update) {
        // On Windows the installer exits and relaunches the app itself.
        await update.install({ restartAfterInstall: true });
        resource.current = null;
        void update.close().catch(console.warn);
        restartPending.current = true;
      }
      await relaunch();
    } catch (error) {
      console.warn('Desktop update installation or restart failed', error);
      setPhase(restartPending.current ? 'restart' : 'installFailed');
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    if (phase !== 'ready' || dismissed) return;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const editing = document.activeElement?.closest('input, textarea, select, [contenteditable="true"]');
        if (document.visibilityState === 'visible' && !editing && mayAutoInstall()) {
          void install();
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
  }, [dismissed, install, phase]);

  return { currentVersion, phase, percent, dismissed, dismiss: () => setDismissed(true), checkNow, install };
}

export type MacUpdate = ReturnType<typeof useMacUpdate>;
