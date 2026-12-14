import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudProvider } from '../lib/cloudProviders';
import {
  completeDropbox, connectDropbox, connectDrive, dropboxConfigured, hasDropboxCallback, isCloudSyncRetryable,
  readCloudSyncProgress, readCloudSyncQueued, syncCloudLibrary, writeCloudSyncProgress, writeCloudSyncQueued,
  type CloudSession, type CloudSyncProgress,
} from '../lib/cloudSync';
import {
  nativeCloudLibraryCancelConnect, nativeCloudLibraryConnect, nativeCloudLibraryDisconnect,
  nativeCloudLibraryStatus, nativeCloudLibrarySync,
  type NativeCloudLibraryStatus,
} from '../lib/native/cloudLibrary';
import { isTauriApp } from '../lib/native/tauriBridge';
import {
  DEVICE_BUS_EVENT,
  emitDeviceEvent,
  startDeviceEventBus,
  stopDeviceEventBus,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import { canRunDesktopComputeJobs } from '../lib/media/desktopComputeJobs';
import { ensureDeviceBusSecret, getDeviceBusSecret } from '../lib/storage/db';

const retryDelay = 5_000;
const maxAutomaticRetries = 4;
// The app syncs on its own when it starts and when it comes back to the
// front. Several events announce the same moment, so one run per minute is
// enough.
const automaticSyncInterval = 60_000;

function nativeErrorCode(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (reason instanceof Error) return reason.message;
  return 'cloud_sync_failed';
}

/// The native transports report an expired credential as `cloudExpired` while
/// the web transport uses `cloud_expired`; both mean the same thing.
function isCloudAuthError(code: string): boolean {
  return code === 'cloud_expired' || code === 'cloudExpired';
}

export function useCloudLibrarySync(
  onLibraryChanged: () => Promise<void>,
  canAutoSync = true,
) {
  const web = !isTauriApp();
  const native = isTauriApp();
  const webSupported = web && Boolean(navigator.locks && crypto.subtle);
  const session = useRef<CloudSession | null>(null);
  const authorizedAccount = useRef<Pick<CloudSession, 'provider' | 'account'> | null>(null);
  const running = useRef(false);
  const active = useRef(false);
  const progress = useRef<CloudSyncProgress>({ queued: false });
  const retryTimer = useRef<number | undefined>(undefined);
  const retries = useRef(0);
  const [connected, setConnected] = useState<CloudProvider | null>(null);
  const [webAccountId, setWebAccountId] = useState<string | null>(null);
  const [busSecret, setBusSecret] = useState<string | null>(null);
  const [pending, setPending] = useState<CloudProvider | 'sync' | null>(null);
  const [lastSync, setLastSync] = useState<number>();
  const [error, setError] = useState('');
  const [nativeStatus, setNativeStatus] = useState<NativeCloudLibraryStatus | null>(null);
  const [nativePending, setNativePending] = useState<CloudProvider | 'sync' | null>(null);
  const [nativeError, setNativeError] = useState('');
  const nativeRunning = useRef(false);
  const nativeAutoSync = useRef(0);
  const nativeStarted = useRef(false);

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
    setWebAccountId(account);
    setLastSync(progress.current.lastSync);
    // The durable queued intent (IndexedDB) wins over the per-tab session copy.
    void readCloudSyncQueued({ provider, account }).then((queued) => {
      if (queued && session.current && progress.current && !progress.current.queued) {
        progress.current = { ...progress.current, queued: true };
      }
    });
  }, []);

  // The native sync keeps the library in Google Drive or Dropbox. It works on
  // every platform the app runs on, so it does not need a browser that can do
  // the same.
  useEffect(() => {
    if (!native) return;
    let active = true;
    void nativeCloudLibraryStatus()
      .then(status => { if (active) setNativeStatus(status); })
      .catch(() => { if (active) setNativeStatus(null); });
    return () => { active = false; };
  }, [native]);

  const sync = useCallback(async function sync(manual = true, notifyPeers = false) {
    if (native) {
      if (nativeRunning.current) return;
      nativeRunning.current = true;
      setNativePending('sync');
      setNativeError('');
      try {
        const status = await nativeCloudLibrarySync();
        setNativeStatus(status);
        if (status.libraryChanged) await onLibraryChanged();
        if (notifyPeers) void emitDeviceEvent('library.updated', { changed: status.libraryChanged });
      } catch (reason) {
        const code = nativeErrorCode(reason);
        setNativeError(code);
        // An expired credential leaves the native status claiming "connected"
        // while every call fails; refresh it so the panel can ask to reconnect.
        if (isCloudAuthError(code)) {
          void nativeCloudLibraryStatus()
            .then((status) => setNativeStatus(status))
            .catch(() => {});
        }
      } finally {
        nativeRunning.current = false;
        setNativePending(null);
      }
      return;
    }
    const current = session.current;
    if (!current || running.current) return;
    if (!manual && (!progress.current.queued || document.visibilityState === 'hidden')) return;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    if (manual) {
      retries.current = 0;
      setProgress({ ...progress.current, queued: true });
      void writeCloudSyncQueued(current, true);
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
      void writeCloudSyncQueued(current, false);
      if (changed) await onLibraryChanged();
      if (notifyPeers) void emitDeviceEvent('library.updated', { changed });
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : 'cloud_sync_failed';
      if (code === 'cloud_expired') {
        session.current = null;
        authorizedAccount.current = null;
        setConnected(null);
        setWebAccountId(null);
        setProgress({ queued: false });
        void writeCloudSyncQueued(current, false);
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
  }, [native, onLibraryChanged, setProgress]);

  // Web keeps the same promise: the queued intent lives in IndexedDB now, so a
  // restarted browser or PWA window still finds work to do.
  useEffect(() => {
    if (!webSupported || !connected || !webAccountId) return;
    let cancelled = false;
    void readCloudSyncQueued({ provider: connected, account: webAccountId }).then((queued) => {
      if (cancelled) return;
      if (queued && !progress.current.queued) {
        progress.current = { ...progress.current, queued: true };
        if (document.visibilityState !== 'hidden' && navigator.onLine !== false) void sync(false);
      }
    });
    return () => { cancelled = true; };
  }, [connected, webAccountId, webSupported, sync]);

  // Sync the library on its own: once when the app starts and once every
  // time it comes back to the front. The books of the other devices then
  // arrive without a manual push.
  const automaticSync = useCallback(() => {
    if (!native || !nativeStatus?.connected) return false;
    if (!canAutoSync) return false;
    if (document.visibilityState === 'hidden') return false;
    if (navigator.onLine === false) return false;
    const now = Date.now();
    if (now - nativeAutoSync.current < automaticSyncInterval) return false;
    nativeAutoSync.current = now;
    void sync(false);
    return true;
  }, [canAutoSync, native, nativeStatus?.connected, sync]);

  useEffect(() => {
    if (!native) return;
    if (!nativeStarted.current) nativeStarted.current = automaticSync();
    const resume = () => { if (automaticSync()) nativeStarted.current = true; };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    // The mobile platforms tell the app that it came back to the front, but
    // the page does not always hear it, so the native side sends a signal.
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen('tauri://resumed', () => { automaticSync(); })
      .then(dispose => { if (cancelled) dispose(); else unlisten = dispose; })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
    };
  }, [native, automaticSync]);

  // Allow any feature (such as mobile/desktop compute job handoff) to request
  // an immediate cloud sync without prop-drilling through the reader tree.
  useEffect(() => {
    const onRequestSync = (ev: Event) => {
      if (native && !nativeStatus?.connected) return;
      if (!native && !session.current) return;
      if (navigator.onLine === false) return;
      const detail = (ev as CustomEvent<{ notifyPeers?: boolean; jobEvent?: { type: 'job.requested' | 'job.completed' | 'job.failed' | 'job.cancelled'; payload: Record<string, unknown> } }>)?.detail;
      const notifyPeers = detail?.notifyPeers !== false;
      void sync(true, notifyPeers).then(() => {
        if (detail?.jobEvent) {
          void emitDeviceEvent(detail.jobEvent.type, detail.jobEvent.payload);
        }
      });
    };
    window.addEventListener('plip:request-cloud-sync', onRequestSync);
    return () => window.removeEventListener('plip:request-cloud-sync', onRequestSync);
  }, [native, nativeStatus?.connected, sync]);

  // Connect to the bidirectional device event bus whenever a cloud account is signed in,
  // and immediately pull cloud updates when a peer announces a job or library change.
  const activeProvider = native ? (nativeStatus?.connected ? nativeStatus.provider : null) : connected;
  const activeAccountId = native
    ? (nativeStatus?.connected ? (nativeStatus.accountId ?? nativeStatus.account ?? null) : null)
    : webAccountId;

  useEffect(() => {
    if (!activeProvider || !activeAccountId) {
      setBusSecret(null);
      return;
    }
    let cancelled = false;
    const refreshSecret = () => {
      void ensureDeviceBusSecret()
        .then((secret) => { if (!cancelled) setBusSecret(secret); })
        .catch(() => {});
    };
    refreshSecret();
    const onSynced = () => {
      void getDeviceBusSecret()
        .then((secret) => { if (!cancelled && secret) setBusSecret(secret); })
        .catch(() => {});
    };
    window.addEventListener('plip:library-synced', onSynced);
    return () => {
      cancelled = true;
      window.removeEventListener('plip:library-synced', onSynced);
    };
  }, [activeAccountId, activeProvider]);

  useEffect(() => {
    if (!activeProvider || !activeAccountId || !busSecret) {
      stopDeviceEventBus();
      return;
    }
    const isDesktopWorker = canRunDesktopComputeJobs();
    const role = isDesktopWorker ? 'desktop' : native ? 'mobile' : 'web';
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const platform = isDesktopWorker
      ? (/Mac/i.test(ua) ? 'macos' : /Win/i.test(ua) ? 'windows' : 'desktop')
      : (/iPhone|iPad|iPod/i.test(ua) ? 'ios' : /Android/i.test(ua) ? 'android' : 'web');
    const capabilities = isDesktopWorker
      ? ['youtube_transcript', 'book_translation', 'book_audiobook']
      : [];
    const dispose = startDeviceEventBus({
      provider: activeProvider,
      accountId: activeAccountId,
      secret: busSecret,
      role,
      platform,
      capabilities,
    });

    let pullTimer: number | undefined;
    const onPeerEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
      if (!detail) return;
      if (
        detail.type === 'job.requested' ||
        detail.type === 'job.completed' ||
        detail.type === 'job.failed' ||
        detail.type === 'job.cancelled' ||
        detail.type === 'library.updated'
      ) {
        if (navigator.onLine === false) return;
        window.clearTimeout(pullTimer);
        pullTimer = window.setTimeout(() => {
          pullTimer = undefined;
          // Pull without re-notifying peers to avoid ping-pong loops.
          void sync(true, false);
        }, 400);
      }
    };
    window.addEventListener(DEVICE_BUS_EVENT, onPeerEvent);
    return () => {
      window.clearTimeout(pullTimer);
      window.removeEventListener(DEVICE_BUS_EVENT, onPeerEvent);
      dispose();
    };
  }, [activeAccountId, activeProvider, busSecret, native, sync]);

  useEffect(() => {
    if (!webSupported) return;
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
  }, [webSupported, sync]);

  useEffect(() => {
    if (!webSupported || !hasDropboxCallback()) return;
    running.current = true;
    setPending('dropbox');
    void completeDropbox().then(remember)
      .catch(reason => { if (reason !== 'cancelled') setError('cloud_authorization_failed'); })
      .finally(() => {
        running.current = false;
        setPending(null);
        location.hash = '#/profile/settings';
        // The redirect may have landed in a fresh tab: queue the first sync so
        // the freshly connected account pushes and pulls right away.
        if (session.current) {
          setProgress({ ...progress.current, queued: true });
          void writeCloudSyncQueued(session.current, true);
        }
        void sync(true, false);
      });
  }, [remember, webSupported, sync]);

  async function connect(provider: CloudProvider) {
    if (native) {
      if (nativeRunning.current) return;
      nativeRunning.current = true;
      setNativePending(provider);
      setNativeError('');
      try {
        setNativeStatus(await nativeCloudLibraryConnect(provider));
      } catch (reason) {
        const code = nativeErrorCode(reason);
        if (code !== 'cancelled') setNativeError(code);
      } finally {
        nativeRunning.current = false;
        setNativePending(null);
      }
      return;
    }
    if (!webSupported || running.current) return;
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

  function cancelConnect() {
    if (!native || (nativePending !== 'drive' && nativePending !== 'dropbox')) return;
    void nativeCloudLibraryCancelConnect().catch(() => {});
  }

  function disconnect() {
    if (native) {
      if (nativeRunning.current) return;
      nativeRunning.current = true;
      setNativePending('sync');
      void nativeCloudLibraryDisconnect()
        .then(setNativeStatus)
        .catch((reason) => setNativeError(nativeErrorCode(reason)))
        .finally(() => {
          nativeRunning.current = false;
          setNativePending(null);
        });
      return;
    }
    if (running.current) return;
    const current0 = session.current;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    setProgress({ ...progress.current, queued: false });
    if (current0) void writeCloudSyncQueued(current0, false);
    session.current = null;
    authorizedAccount.current = null;
    setConnected(null);
    setWebAccountId(null);
    setLastSync(undefined);
    setError('');
  }

  function attachSession(authorization: CloudSession) {
    if (native || running.current) return;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    remember(authorization);
    setError('');
    void sync(false);
  }

  if (native) {
    return {
      web,
      native,
      supported: true,
      available: {
        drive: Boolean(nativeStatus?.driveSupported),
        dropbox: Boolean(nativeStatus?.dropboxSupported),
      },
      connected: nativeStatus?.provider ?? null,
      accountId: nativeStatus?.accountId ?? nativeStatus?.account ?? null,
      pending: nativePending,
      lastSync: nativeStatus?.lastSync ?? undefined,
      error: nativeError,
      connect,
      cancelConnect,
      sync,
      disconnect,
      attachSession,
    };
  }

  return {
    web,
    native,
    supported: webSupported,
    available: {
      // The web reader syncs through Dropbox only; Google Drive stays on the
      // platforms whose native sync can reach it.
      drive: false,
      dropbox: webSupported && dropboxConfigured,
    },
    connected,
    accountId: webAccountId,
    pending,
    lastSync,
    error,
    connect,
    cancelConnect: () => {},
    sync,
    disconnect,
    attachSession,
  };
}
