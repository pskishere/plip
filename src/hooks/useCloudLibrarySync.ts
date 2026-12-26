import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudProvider } from '../lib/cloudProviders';
import { setCloudConnectionProvider } from '../lib/cloudConnectionState';
import {
  cloudDeviceSecret, connectWebDav, isCloudSyncRetryable,
  readCloudSyncProgress, readCloudSyncQueued, syncCloudLibrary, writeCloudSyncProgress, writeCloudSyncQueued,
  type CloudSession, type CloudSyncProgress, type WebDavConfig,
} from '../lib/cloudSync';
import {
  nativeCloudLibraryConnect, nativeCloudLibraryDisconnect,
  nativeCloudLibraryStatus, nativeCloudLibrarySync, nativeCloudLibraryDeviceSecret,
  type NativeCloudLibraryStatus,
} from '../lib/native/cloudLibrary';
import { isTauriApp } from '../lib/native/tauriBridge';
import {
  DEVICE_BUS_EVENT,
  DEVICE_BUS_RECONNECTED_EVENT,
  emitBookRemovals,
  emitDeviceEvent,
  removalBookIds,
  startDeviceEventBus,
  stopDeviceEventBus,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import { applyRemoteDesktopJobRemovals, canRunDesktopComputeJobs } from '../lib/media/desktopComputeJobs';
import {
  LOCAL_LIBRARY_MUTATION_EVENT,
} from '../lib/storage/db';

const retryDelay = 5_000;
const maxAutomaticRetries = 4;
// The app syncs on its own when it starts, when it comes back to the front,
// and after a local book import or delete. Several lifecycle events announce
// the same moment, so one run per minute is enough there.
const automaticSyncInterval = 60_000;

function nativeErrorCode(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (reason instanceof Error) return reason.message;
  return 'cloud_sync_failed';
}

/** The native transport reports auth failure as `cloudExpired` while web uses `cloud_expired`. */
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
  const [webAccountLabel, setWebAccountLabel] = useState<string | null>(null);
  const [webServerUrl, setWebServerUrl] = useState<string | null>(null);
  const [busSecret, setBusSecret] = useState<string | null>(null);
  const [pending, setPending] = useState<CloudProvider | 'sync' | null>(null);
  const [lastSync, setLastSync] = useState<number>();
  const [error, setError] = useState('');
  const [nativeStatus, setNativeStatus] = useState<NativeCloudLibraryStatus | null>(null);
  const [nativePending, setNativePending] = useState<CloudProvider | 'sync' | null>(null);
  const [nativeError, setNativeError] = useState('');
  const nativeRunning = useRef(false);
  const nativeInFlight = useRef<Promise<void> | null>(null);
  const nativeTrailing = useRef<{ promise: Promise<void>; notifyPeers: boolean; manual: boolean } | null>(null);
  const nativeAutoSync = useRef(0);
  const nativeStarted = useRef(false);
  const localMutationTimer = useRef<number | undefined>(undefined);
  const localMutationFirstQueuedAt = useRef(0);
  const localMutationPending = useRef(false);
  const localMutationRunning = useRef(false);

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
    setWebAccountLabel(authorization.displayAccount ?? authorization.url);
    setWebServerUrl(authorization.url);
    setLastSync(progress.current.lastSync);
    // The durable queued intent (IndexedDB) wins over the per-tab session copy.
    void readCloudSyncQueued({ provider, account }).then((queued) => {
      if (queued && session.current && progress.current && !progress.current.queued) {
        progress.current = { ...progress.current, queued: true };
      }
    });
  }, []);

  // The native sync keeps the library in the configured WebDAV folder on every platform.
  useEffect(() => {
    if (!native) return;
    let mounted = true;
    void nativeCloudLibraryStatus()
      .then((status) => { if (mounted) setNativeStatus(status); })
      .catch(() => { if (mounted) setNativeStatus(null); });
    return () => { mounted = false; };
  }, [native]);

  const sync = useCallback(async function sync(manual = true, notifyPeers = false) {
    if (native) {
      // Single-flight + at-most-1 trailing sync: callers that arrive while a
      // sync is running coalesce into one follow-up round instead of piling up
      // N sequential WebDAV syncs, while still awaiting fresh data.
      const runNativeOnce = async (announcePeers: boolean, isManual: boolean) => {
        nativeRunning.current = true;
        setNativePending('sync');
        setNativeError('');
        try {
          const status = await nativeCloudLibrarySync(isManual);
          setNativeStatus(status);
          if (status.libraryChanged) await onLibraryChanged();
          if (announcePeers) void emitDeviceEvent('library.updated', { changed: status.libraryChanged });
        } catch (reason) {
          const code = nativeErrorCode(reason);
          setNativeError(code);
          await onLibraryChanged().catch(() => {});
          if (isCloudAuthError(code)) {
            void nativeCloudLibraryStatus()
              .then((status) => setNativeStatus(status))
              .catch(() => {});
          }
        } finally {
          nativeRunning.current = false;
          setNativePending(null);
        }
      };

      if (!nativeInFlight.current) {
        const flight = runNativeOnce(notifyPeers, manual).finally(() => {
          if (nativeInFlight.current === flight) nativeInFlight.current = null;
        });
        nativeInFlight.current = flight;
        await flight;
        return;
      }

      if (nativeTrailing.current) {
        nativeTrailing.current.notifyPeers = nativeTrailing.current.notifyPeers || notifyPeers;
        nativeTrailing.current.manual = nativeTrailing.current.manual || manual;
        await nativeTrailing.current.promise;
        return;
      }

      const currentFlight = nativeInFlight.current;
      const trailing = { notifyPeers, manual, promise: Promise.resolve() };
      trailing.promise = currentFlight
        .catch(() => {})
        .then(() => {
          const shouldNotify = trailing.notifyPeers;
          const isManual = trailing.manual;
          nativeTrailing.current = null;
          const nextFlight = runNativeOnce(shouldNotify, isManual).finally(() => {
            if (nativeInFlight.current === nextFlight) nativeInFlight.current = null;
          });
          nativeInFlight.current = nextFlight;
          return nextFlight;
        });
      nativeTrailing.current = trailing;
      await trailing.promise;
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
        setWebAccountLabel(null);
        setWebServerUrl(null);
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

  const flushLocalMutationSync = useCallback(() => {
    window.clearTimeout(localMutationTimer.current);
    localMutationTimer.current = undefined;
    if (!localMutationPending.current || localMutationRunning.current) return;
    if (!native && running.current) {
      localMutationTimer.current = window.setTimeout(() => {
        localMutationTimer.current = undefined;
        flushLocalMutationSync();
      }, 1_500);
      return;
    }
    localMutationPending.current = false;
    localMutationFirstQueuedAt.current = 0;
    localMutationRunning.current = true;
    void sync(!native, true).finally(() => {
      localMutationRunning.current = false;
      if (localMutationPending.current) {
        const remaining = localMutationFirstQueuedAt.current
          ? Math.max(1_500, 30_000 - (Date.now() - localMutationFirstQueuedAt.current))
          : 5_000;
        localMutationTimer.current = window.setTimeout(() => {
          localMutationTimer.current = undefined;
          flushLocalMutationSync();
        }, Math.min(remaining, 5_000));
      }
    });
  }, [native, sync]);

  // Coalesce rapid reading-progress ticks (`book.updated`) into a 5s trailing
  // debounce (capped at 30s max-wait) so scrolling or playback never triggers
  // back-to-back uploads every second. Discrete edits sync after 1.5s, and
  // leaving the page flushes immediately.
  const scheduleLocalMutationSync = useCallback((kind?: string) => {
    const now = Date.now();
    if (!localMutationPending.current) {
      localMutationFirstQueuedAt.current = now;
    }
    localMutationPending.current = true;
    if (localMutationRunning.current) return;
    const baseDelay = kind === 'book.updated' ? 5_000 : 1_500;
    const elapsed = now - localMutationFirstQueuedAt.current;
    const delay = elapsed >= 30_000 ? 0 : Math.min(baseDelay, 30_000 - elapsed);
    window.clearTimeout(localMutationTimer.current);
    localMutationTimer.current = window.setTimeout(() => {
      localMutationTimer.current = undefined;
      flushLocalMutationSync();
    }, delay);
  }, [flushLocalMutationSync]);

  useEffect(() => {
    const onLocalMutation = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string }>).detail;
      if (!detail?.kind || (native ? !nativeStatus?.connected : !session.current)) return;
      scheduleLocalMutationSync(detail.kind);
    };
    const onHide = () => {
      if (document.visibilityState === 'hidden' && localMutationPending.current) {
        flushLocalMutationSync();
      }
    };
    window.addEventListener(LOCAL_LIBRARY_MUTATION_EVENT, onLocalMutation);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener(LOCAL_LIBRARY_MUTATION_EVENT, onLocalMutation);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onHide);
      window.clearTimeout(localMutationTimer.current);
      localMutationTimer.current = undefined;
    };
  }, [native, nativeStatus?.connected, scheduleLocalMutationSync, flushLocalMutationSync]);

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
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen('tauri://resumed', () => { automaticSync(); })
      .then((dispose) => { if (cancelled) dispose(); else unlisten = dispose; })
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

  useEffect(() => {
    const onRequestSync = (ev: Event) => {
      if (native && !nativeStatus?.connected) return;
      if (!native && !session.current) return;
      if (navigator.onLine === false) return;
      const detail = (ev as CustomEvent<{ notifyPeers?: boolean; removedBookIds?: unknown[]; jobEvent?: { type: 'job.requested' | 'job.completed' | 'job.failed' | 'job.cancelled'; payload: Record<string, unknown> } }>)?.detail;
      const notifyPeers = detail?.notifyPeers !== false;
      if (detail?.removedBookIds?.length) emitBookRemovals(detail.removedBookIds);
      const announceLibrary = notifyPeers && !detail?.jobEvent;
      void sync(!native, announceLibrary).then(() => {
        if (detail?.jobEvent) {
          void emitDeviceEvent(detail.jobEvent.type, detail.jobEvent.payload);
        }
      });
    };
    window.addEventListener('plip:request-cloud-sync', onRequestSync);
    return () => window.removeEventListener('plip:request-cloud-sync', onRequestSync);
  }, [native, nativeStatus?.connected, sync]);

  const activeProvider = native ? (nativeStatus?.connected ? (nativeStatus.provider ?? null) : null) : connected;
  const activeAccountId = native
    ? (nativeStatus?.connected ? (nativeStatus.accountId ?? nativeStatus.account ?? null) : null)
    : webAccountId;

  useEffect(() => {
    setCloudConnectionProvider(activeProvider);
  }, [activeProvider]);

  useEffect(() => () => {
    setCloudConnectionProvider(null);
  }, []);

  useEffect(() => {
    setBusSecret(null);
    if (!activeProvider || !activeAccountId) return;
    let cancelled = false;
    let resolved = false;
    let pendingSecret = false;
    let backoffMs = retryDelay;
    let timer: number | undefined;

    const scheduleRetry = () => {
      if (cancelled || resolved || timer !== undefined) return;
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 60_000);
      timer = window.setTimeout(() => {
        timer = undefined;
        refreshSecret();
      }, delay);
    };

    const refreshSecret = () => {
      if (cancelled || resolved || pendingSecret) return;
      if (navigator.onLine === false) return;
      const authorization = session.current;
      if (!native && !authorization) return;
      pendingSecret = true;
      const request = native ? nativeCloudLibraryDeviceSecret() : cloudDeviceSecret(authorization!);
      void request.then((secret) => {
        if (cancelled) return;
        resolved = true;
        window.clearTimeout(timer);
        timer = undefined;
        setBusSecret(secret);
      }).catch(() => {
        scheduleRetry();
      }).finally(() => { pendingSecret = false; });
    };

    const retryNow = () => {
      backoffMs = retryDelay;
      window.clearTimeout(timer);
      timer = undefined;
      refreshSecret();
    };

    refreshSecret();
    window.addEventListener('plip:library-synced', retryNow);
    window.addEventListener('online', retryNow);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener('plip:library-synced', retryNow);
      window.removeEventListener('online', retryNow);
    };
  }, [activeAccountId, activeProvider, native]);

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
      ? ['youtube_transcript', 'youtube_download', 'book_translation', 'book_audiobook']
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
      if (detail.type === 'library.updated') {
        const bookIds = removalBookIds(detail.payload);
        if (bookIds.length) {
          window.dispatchEvent(new CustomEvent('plip:peer-books-removed', { detail: { bookIds } }));
          return;
        }
      }
      if (detail.type === 'job.cancelled' && detail.payload?.removed === true) {
        const fromList = Array.isArray(detail.payload.jobIds)
          ? detail.payload.jobIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        const jobId = typeof detail.payload.jobId === 'string' ? detail.payload.jobId : '';
        const jobIds = fromList.length ? fromList : (jobId ? [jobId] : []);
        const removedAt = typeof detail.payload.removedAt === 'number' ? detail.payload.removedAt : Date.now();
        void applyRemoteDesktopJobRemovals(jobIds, removedAt).then(() => {
          if (navigator.onLine === false) return;
          void sync(!native, false);
        });
        return;
      }
      if (
        detail.type === 'job.requested'
        || detail.type === 'job.completed'
        || detail.type === 'job.failed'
        || detail.type === 'job.cancelled'
        || detail.type === 'library.updated'
      ) {
        if (navigator.onLine === false) return;
        window.clearTimeout(pullTimer);
        pullTimer = window.setTimeout(() => {
          pullTimer = undefined;
          void sync(!native, false);
        }, 400);
      }
    };
    const onBusReconnected = () => {
      if (navigator.onLine === false) return;
      window.clearTimeout(pullTimer);
      pullTimer = window.setTimeout(() => {
        pullTimer = undefined;
        void sync(!native, false);
      }, 600);
    };
    window.addEventListener(DEVICE_BUS_EVENT, onPeerEvent);
    window.addEventListener(DEVICE_BUS_RECONNECTED_EVENT, onBusReconnected);
    return () => {
      window.clearTimeout(pullTimer);
      window.removeEventListener(DEVICE_BUS_EVENT, onPeerEvent);
      window.removeEventListener(DEVICE_BUS_RECONNECTED_EVENT, onBusReconnected);
      dispose();
    };
  }, [activeAccountId, activeProvider, busSecret, native, sync]);

  useEffect(() => {
    if (!webSupported) return;
    active.current = true;
    const resume = () => {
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

  async function connect(config: WebDavConfig): Promise<boolean> {
    if (native) {
      if (nativeRunning.current) return false;
      nativeRunning.current = true;
      setNativePending('webdav');
      setNativeError('');
      let ok = false;
      try {
        const nextStatus = await nativeCloudLibraryConnect(config);
        setNativeStatus(nextStatus);
        ok = nextStatus.connected;
      } catch (reason) {
        const code = nativeErrorCode(reason);
        if (code !== 'cancelled') setNativeError(code);
      } finally {
        nativeRunning.current = false;
        setNativePending(null);
      }
      if (ok) {
        nativeAutoSync.current = Date.now();
        void sync(true, false);
      }
      return ok;
    }
    if (!webSupported || running.current) return false;
    running.current = true;
    setPending('webdav');
    setError('');
    let ok = false;
    try {
      const authorization = await connectWebDav(config);
      remember(authorization);
      setProgress({ ...progress.current, queued: true });
      void writeCloudSyncQueued(authorization, true);
      ok = true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'cloud_sync_failed');
    } finally {
      running.current = false;
      setPending(null);
    }
    if (ok) void sync(true, false);
    return ok;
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
    setWebAccountLabel(null);
    setWebServerUrl(null);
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
        webdav: nativeStatus?.webdavSupported !== false,
      },
      connected: activeProvider,
      account: nativeStatus?.connected ? (nativeStatus.account ?? nativeStatus.serverUrl ?? null) : null,
      serverUrl: nativeStatus?.connected ? (nativeStatus.serverUrl ?? null) : null,
      accountId: nativeStatus?.accountId ?? nativeStatus?.account ?? null,
      pending: nativePending,
      lastSync: nativeStatus?.lastSync ?? undefined,
      error: nativeError,
      connect,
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
      webdav: webSupported,
    },
    connected,
    account: webAccountLabel,
    serverUrl: webServerUrl,
    accountId: webAccountId,
    pending,
    lastSync,
    error,
    connect,
    sync,
    disconnect,
    attachSession,
  };
}
