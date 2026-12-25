import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudProvider } from '../lib/cloudProviders';
import { setCloudConnectionProvider } from '../lib/cloudConnectionState';
import {
  cloudDeviceSecret, completeDropbox, connectDropbox, dropboxConfigured, hasDropboxCallback, isCloudSyncRetryable,
  readCloudSyncProgress, readCloudSyncQueued, syncCloudLibrary, writeCloudSyncProgress, writeCloudSyncQueued,
  type CloudSession, type CloudSyncProgress,
} from '../lib/cloudSync';
import {
  nativeCloudLibraryCancelConnect, nativeCloudLibraryConnect, nativeCloudLibraryDisconnect,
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
  const nativeInFlight = useRef<Promise<void> | null>(null);
  const nativeTrailing = useRef<{ promise: Promise<void>; notifyPeers: boolean } | null>(null);
  const nativeAutoSync = useRef(0);
  const nativeStarted = useRef(false);
  const localMutationTimer = useRef<number | undefined>(undefined);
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
    setLastSync(progress.current.lastSync);
    // The durable queued intent (IndexedDB) wins over the per-tab session copy.
    void readCloudSyncQueued({ provider, account }).then((queued) => {
      if (queued && session.current && progress.current && !progress.current.queued) {
        progress.current = { ...progress.current, queued: true };
      }
    });
  }, []);

  // The native sync keeps the library in Dropbox. It works on every platform
  // the app runs on, so it does not need a browser that can do the same.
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
      // Single-flight + at-most-1 trailing sync: callers that arrive while a
      // sync is running coalesce into one follow-up round instead of piling up
      // N sequential Dropbox syncs, while still awaiting fresh data.
      const runNativeOnce = async (announcePeers: boolean) => {
        nativeRunning.current = true;
        setNativePending('sync');
        setNativeError('');
        try {
          const status = await nativeCloudLibrarySync();
          setNativeStatus(status);
          if (status.libraryChanged) await onLibraryChanged();
          if (announcePeers) void emitDeviceEvent('library.updated', { changed: status.libraryChanged });
        } catch (reason) {
          const code = nativeErrorCode(reason);
          setNativeError(code);
          // Records are saved before page pictures and the original files are
          // fetched. A failure there must not leave a book that already arrived
          // off the shelf.
          await onLibraryChanged().catch(() => {});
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
      };

      if (!nativeInFlight.current) {
        const flight = runNativeOnce(notifyPeers).finally(() => {
          if (nativeInFlight.current === flight) nativeInFlight.current = null;
        });
        nativeInFlight.current = flight;
        await flight;
        return;
      }

      if (nativeTrailing.current) {
        nativeTrailing.current.notifyPeers = nativeTrailing.current.notifyPeers || notifyPeers;
        await nativeTrailing.current.promise;
        return;
      }

      const currentFlight = nativeInFlight.current;
      const trailing = { notifyPeers, promise: Promise.resolve() };
      trailing.promise = currentFlight
        .catch(() => {})
        .then(() => {
          const shouldNotify = trailing.notifyPeers;
          nativeTrailing.current = null;
          const nextFlight = runNativeOnce(shouldNotify).finally(() => {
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

  // Coalesce nearby book edits and imports into
  // one cloud round, then announce the updated sidecars to the other
  // devices. A mutation that arrives while a round is running schedules one
  // follow-up round instead of building an unbounded queue.
  const scheduleLocalMutationSync = useCallback(() => {
    localMutationPending.current = true;
    if (localMutationTimer.current !== undefined) return;
    localMutationTimer.current = window.setTimeout(() => {
      localMutationTimer.current = undefined;
      if (localMutationRunning.current) return;
      if (!native && running.current) {
        scheduleLocalMutationSync();
        return;
      }
      localMutationPending.current = false;
      localMutationRunning.current = true;
      void sync(true, true).finally(() => {
        localMutationRunning.current = false;
        if (localMutationPending.current) scheduleLocalMutationSync();
      });
    }, 1000);
  }, [native, sync]);

  useEffect(() => {
    const onLocalMutation = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string }>).detail;
      if (!detail?.kind || (native ? !nativeStatus?.connected : !session.current)) return;
      scheduleLocalMutationSync();
    };
    window.addEventListener(LOCAL_LIBRARY_MUTATION_EVENT, onLocalMutation);
    return () => {
      window.removeEventListener(LOCAL_LIBRARY_MUTATION_EVENT, onLocalMutation);
      window.clearTimeout(localMutationTimer.current);
      localMutationTimer.current = undefined;
    };
  }, [native, nativeStatus?.connected, scheduleLocalMutationSync]);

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
      const detail = (ev as CustomEvent<{ notifyPeers?: boolean; removedBookIds?: unknown[]; jobEvent?: { type: 'job.requested' | 'job.completed' | 'job.failed' | 'job.cancelled'; payload: Record<string, unknown> } }>)?.detail;
      const notifyPeers = detail?.notifyPeers !== false;
      // The ids go out before the sidecar sync. The other device can drop
      // those books without downloading the library, which does not yet
      // contain the tombstone.
      if (detail?.removedBookIds?.length) emitBookRemovals(detail.removedBookIds);
      // When a dedicated jobEvent is emitted right after sync, suppress the
      // redundant generic `library.updated` notice so peers only pull once.
      const announceLibrary = notifyPeers && !detail?.jobEvent;
      void sync(true, announceLibrary).then(() => {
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
    let pending = false;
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
      if (cancelled || resolved || pending) return;
      if (navigator.onLine === false) return;
      const authorization = session.current;
      if (!native && !authorization) return;
      pending = true;
      const request = native ? nativeCloudLibraryDeviceSecret() : cloudDeviceSecret(authorization!);
      void request.then(secret => {
        if (cancelled) return;
        resolved = true;
        window.clearTimeout(timer);
        timer = undefined;
        setBusSecret(secret);
      }).catch(() => {
        scheduleRetry();
      }).finally(() => { pending = false; });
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
      // A removal names the books. Apply it locally and do not pull: the
      // cloud sidecar does not have the tombstone yet, and pulling it now
      // would only delay the shelf.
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
        // Drop the row before pulling. A library sync does not yet have this
        // tombstone when the other device has no copy of the book.
        void applyRemoteDesktopJobRemovals(jobIds, removedAt).then(() => {
          if (navigator.onLine === false) return;
          void sync(true, false);
        });
        return;
      }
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
    const onBusReconnected = () => {
      if (navigator.onLine === false) return;
      window.clearTimeout(pullTimer);
      pullTimer = window.setTimeout(() => {
        pullTimer = undefined;
        // Catch up on jobs or library edits missed while the SSE stream was down.
        void sync(true, false);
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
      await connectDropbox();
    } catch (reason) {
      if (reason !== 'cancelled') setError('cloud_authorization_failed');
    } finally {
      running.current = false;
      setPending(null);
      void sync(false);
    }
  }

  function cancelConnect() {
    if (!native || nativePending !== 'dropbox') return;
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
        // The keychain read can fail or never return. The connect button is the
        // only way out of that, so it stays until status says Dropbox is absent.
        dropbox: nativeStatus?.dropboxSupported !== false,
      },
      connected: activeProvider,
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
