import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { isTauriApp } from '../lib/native/tauriBridge';

type Phase = 'idle' | 'checking' | 'current' | 'available' | 'installing' | 'checkFailed' | 'installFailed' | 'restart';

export function useMacUpdate() {
  const [currentVersion, setCurrentVersion] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [offered, setOffered] = useState<Update | null>(null);
  const [percent, setPercent] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const resource = useRef<Update | null>(null);

  const checkNow = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setPhase('checking');
    try {
      const update = await check({ timeout: 15000 });
      if (!mounted.current) {
        if (update) await update.close();
        return;
      }
      const previous = resource.current;
      resource.current = update;
      setOffered(update);
      setDismissed(false);
      setPhase(update ? 'available' : 'current');
      if (previous) void previous.close().catch(console.warn);
    } catch (error) {
      console.warn('Mac update check failed', error);
      if (mounted.current) setPhase('checkFailed');
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    if (!isTauriApp()) return;
    mounted.current = true;
    let cancelled = false;
    void invoke<string | null>('mac_update_version').then(version => {
      if (!cancelled && version) {
        setCurrentVersion(version);
        void checkNow();
      }
    }).catch(console.warn);
    return () => {
      cancelled = true;
      mounted.current = false;
      if (resource.current) void resource.current.close().catch(console.warn);
      resource.current = null;
    };
  }, [checkNow]);

  const install = async () => {
    if (busy.current) return;
    const update = resource.current;
    if (!update && phase !== 'restart') return;
    busy.current = true;
    try {
      if (update) {
        setPhase('installing');
        setPercent(null);
        let bytes = 0;
        let total = 0;
        await update.downloadAndInstall(event => {
          if (event.event === 'Started') total = event.data.contentLength ?? 0;
          if (event.event === 'Progress') {
            bytes += event.data.chunkLength;
            if (total) setPercent(Math.min(100, Math.floor(bytes * 100 / total)));
          }
        });
        resource.current = null;
        void update.close().catch(console.warn);
        setPhase('restart');
      }
      await relaunch();
    } catch (error) {
      console.warn('Mac update installation or restart failed', error);
      setPhase(resource.current ? 'installFailed' : 'restart');
    } finally {
      busy.current = false;
    }
  };

  return { currentVersion, phase, offered, percent, dismissed, dismiss: () => setDismissed(true), checkNow, install };
}

export type MacUpdate = ReturnType<typeof useMacUpdate>;
