import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudProvider } from '../lib/cloudProviders';
import {
  completeDropbox, connectDrive, connectDropbox, dropboxConfigured, hasDropboxCallback, isCloudSyncRetryable,
  readCloudSyncProgress, syncCloudLibrary, writeCloudSyncProgress, type CloudSession, type CloudSyncProgress,
} from '../lib/cloudSync';
import { isTauriApp } from '../lib/native/tauriBridge';

const retryDelay = 5_000;
const maxAutomaticRetries = 4;

export function useCloudLibrarySync(googleReady: boolean, onLibraryChanged: () => Promise<void>) {
  const web = !isTauriApp();
  const supported = web && Boolean(navigator.locks && crypto.subtle);
  const session = useRef<CloudSession | null>(null);
  const authorizedAccount = useRef<Pick<CloudSession, 'provider' | 'account'> | null>(null);
  const running = useRef(false);
  const active = useRef(false);
  const progress = useRef<CloudSyncProgress>({ queued: false });
  const retryTimer = useRef<number | undefined>(undefined);
  const retries = useRef(0);
  const [connected, setConnected] = useState<CloudProvider | null>(null);
  const [pending, setPending] = useState<CloudProvider | 'sync' | null>(null);
  const [lastSync, setLastSync] = useState<number>();
  const [error, setError] = useState('');
  const available = { drive: supported && googleReady, dropbox: supported && dropboxConfigured };

  const setProgress = useCallback((next: CloudSyncProgress) => {
    progress.current = next;
    if (authorizedAccount.current) writeCloudSyncProgress(authorizedAccount.current, next);
    setLastSync(next.lastSync);
  }, []);

  const remember = useCallback((authorization: CloudSession) => {
    const { provider, account } = authorization;
    session.current = authorization;
    authorizedAccount.current = { provider, account };
    progress.current = readCloudSyncProgress(authorization);
    retries.current = 0;
    setConnected(provider);
    setLastSync(progress.current.lastSync);
  }, []);

  const sync = useCallback(async function sync(manual = true) {
    const current = session.current;
    if (!current || running.current) return;
    if (!manual && (!progress.current.queued || document.visibilityState === 'hidden')) return;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    if (manual) {
      retries.current = 0;
      setProgress({ ...progress.current, queued: true });
    }
    if (navigator.onLine === false) {
      setError('cloud_unavailable');
      return;
    }
    running.current = true;
    setPending('sync');
    setError('');
    let shouldRetry = false;
    try {
      const changed = await syncCloudLibrary(current);
      setProgress({ queued: false, lastSync: Date.now() });
      if (changed) await onLibraryChanged();
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : 'cloud_sync_failed';
      if (code === 'cloud_expired') {
        session.current = null;
        setConnected(null);
      } else if (progress.current.queued && isCloudSyncRetryable(reason)) {
        shouldRetry = retries.current < maxAutomaticRetries;
      } else {
        setProgress({ ...progress.current, queued: false });
      }
      setError(code);
    } finally {
      running.current = false;
      setPending(null);
      if (shouldRetry && active.current) {
        const delay = retryDelay * 2 ** retries.current++;
        retryTimer.current = window.setTimeout(() => {
          retryTimer.current = undefined;
          void sync(false);
        }, delay);
      }
    }
  }, [onLibraryChanged, setProgress]);

  useEffect(() => {
    if (!supported) return;
    active.current = true;
    const resume = () => {
      // Keep elapsed backoff when the app regains focus before the timer fires.
      if (retryTimer.current !== undefined) return;
      void sync(false);
    };
    const reconnect = () => {
      window.clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
      retries.current = 0;
      resume();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', reconnect);
    return () => {
      active.current = false;
      window.clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', reconnect);
    };
  }, [supported, sync]);

  useEffect(() => {
    if (!supported || !hasDropboxCallback()) return;
    running.current = true;
    setPending('dropbox');
    void completeDropbox().then(remember)
      .catch(reason => { if (reason !== 'cancelled') setError('cloud_authorization_failed'); })
      .finally(() => {
        running.current = false;
        setPending(null);
        location.hash = '#/profile/settings';
        void sync(false);
      });
  }, [remember, supported, sync]);

  async function connect(provider: CloudProvider) {
    if (!available[provider] || running.current) return;
    running.current = true;
    setPending(provider);
    setError('');
    try {
      if (provider === 'dropbox') await connectDropbox();
      else remember(await connectDrive());
    } catch (reason) {
      if (reason !== 'cancelled') setError('cloud_authorization_failed');
    } finally {
      running.current = false;
      setPending(null);
      void sync(false);
    }
  }

  function disconnect() {
    if (running.current) return;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    setProgress({ ...progress.current, queued: false });
    session.current = null;
    authorizedAccount.current = null;
    setConnected(null);
    setLastSync(undefined);
    setError('');
  }

  function attachSession(authorization: CloudSession) {
    if (running.current) return;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    remember(authorization);
    setError('');
    void sync(false);
  }

  return { web, supported, available, connected, pending, lastSync, error, connect, sync, disconnect, attachSession };
}
