import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CloudProvider } from '../lib/cloudProviders';
import { setCloudConnectionProvider } from '../lib/cloudConnectionState';
import {
  clearWebCloudSession,
  isCloudSyncRetryable,
  readCloudSyncProgress, readCloudSyncQueued, readWebCloudSession,
  writeCloudSyncProgress, writeCloudSyncQueued, writeWebCloudSession,
  type CloudSession, type CloudSyncProgress, type WebDavConfig,
} from '../lib/cloudSyncProgress';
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
  getDeviceBusSnapshot,
  pruneLiveJobProgress,
  removalBookIds,
  setLocalPresenceLanEncrypted,
  startDeviceEventBus,
  stopDeviceEventBus,
  subscribeDeviceBus,
  type DeviceBusEvent,
} from '../lib/media/deviceEventBus';
import {
  decryptLanPeerAnnouncement,
  encryptLanPeerAnnouncement,
  setNativeLanPeerTargets,
  startNativeLanPeerServer,
  stopNativeLanPeerServer,
  type LanPeerTarget,
} from '../lib/native/lanPeer';
import {
  applyRemoteDesktopJobRemovals,
  canRunDesktopComputeJobs,
  loadDesktopComputeJobs,
} from '../lib/media/desktopComputeJobs';
import {
  getPreferredDesktopDeviceId,
  rankDesktopPeers,
  subscribePreferredDesktop,
} from '../lib/media/desktopComputeRouting';
import { startDesktopComputeTelemetry } from '../lib/media/desktopComputeTelemetry';
import {
  LOCAL_LIBRARY_MUTATION_EVENT,
} from '../lib/storage/db';

const loadWebCloudSync = () => import('../lib/cloudSync');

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
  return code === 'cloud_expired'
    || code === 'cloudExpired'
    || code === 'cloudAuthFailed'
    || code === 'cloudForbidden';
}

function isNativeTransientError(code: string): boolean {
  return code === 'cloudSyncFailed'
    || code === 'cloudConflict'
    || code === 'cloud_sync_failed'
    || code === 'cloud_unavailable'
    || code === 'cloud_conflict';
}

export interface CloudSyncCallOptions {
  targetBookIds?: string[];
  jobsOnly?: boolean;
}

type SyncScope =
  | { mode: 'full' }
  | { mode: 'jobs' }
  | { mode: 'books'; bookIds: string[] };

function normalizeSyncScope(options?: CloudSyncCallOptions): SyncScope {
  if (options?.jobsOnly) return { mode: 'jobs' };
  const ids = Array.from(new Set((options?.targetBookIds ?? []).filter((id) => typeof id === 'string' && id.trim().length > 0)));
  if (ids.length > 0) return { mode: 'books', bookIds: ids };
  return { mode: 'full' };
}

function mergeSyncScopes(a: SyncScope, b: SyncScope): SyncScope {
  if (a.mode === 'full' || b.mode === 'full') return { mode: 'full' };
  if (a.mode === 'jobs') return b;
  if (b.mode === 'jobs') return a;
  return { mode: 'books', bookIds: Array.from(new Set([...a.bookIds, ...b.bookIds])) };
}

function scopeToOptions(scope: SyncScope): CloudSyncCallOptions | undefined {
  if (scope.mode === 'jobs') return { jobsOnly: true };
  if (scope.mode === 'books') return { targetBookIds: scope.bookIds };
  return undefined;
}

const SINGLE_BOOK_MUTATION_KINDS = new Set([
  'book.updated',
  'annotation.updated',
  'bookmark.updated',
  'translation.updated',
  'study.updated',
  'glossary.updated',
]);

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
  const nativeInFlight = useRef<Promise<boolean> | null>(null);
  const nativeTrailing = useRef<{ promise: Promise<boolean>; notifyPeers: boolean; manual: boolean; scope: SyncScope } | null>(null);
  const webInFlight = useRef<Promise<boolean> | null>(null);
  const webTrailing = useRef<{ promise: Promise<boolean>; notifyPeers: boolean; manual: boolean; scope: SyncScope } | null>(null);
  const webSessionMutated = useRef(false);
  const webAutoSync = useRef(0);
  const webStarted = useRef(false);
  const nativeAutoSync = useRef(0);
  const nativeStarted = useRef(false);
  const nativeRetryTimer = useRef<number | undefined>(undefined);
  const nativeRetries = useRef(0);
  const nativeNeedsRetryOnOnline = useRef(false);
  const nativeRetryNotifyPeers = useRef(false);
  const localMutationTimer = useRef<number | undefined>(undefined);
  const localMutationFirstQueuedAt = useRef(0);
  const localMutationPending = useRef(false);
  const localMutationRunning = useRef(false);
  const localMutationScope = useRef<SyncScope | null>(null);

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

  // Restore the persisted encrypted WebDAV session on web page reload / PWA reopen.
  useEffect(() => {
    if (!webSupported) return;
    let cancelled = false;
    void readWebCloudSession()
      .then((saved) => {
        if (cancelled || !saved || webSessionMutated.current || session.current) return;
        remember(saved);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [webSupported, remember]);

  const sync = useCallback(async function sync(
    manual = true,
    notifyPeers = false,
    options?: CloudSyncCallOptions,
  ): Promise<boolean> {
    const requestedScope = normalizeSyncScope(options);
    if (native) {
      // Single-flight + at-most-1 trailing sync: callers that arrive while a
      // sync is running coalesce into one follow-up round instead of piling up
      // N sequential WebDAV syncs, while still awaiting fresh data.
      const runNativeOnce = async (
        announcePeers: boolean,
        isManual: boolean,
        scope: SyncScope,
      ): Promise<boolean> => {
        nativeRunning.current = true;
        window.clearTimeout(nativeRetryTimer.current);
        nativeRetryTimer.current = undefined;
        if (scope.mode !== 'jobs') setNativePending('sync');
        setNativeError('');
        let scheduleTransientRetry = false;
        let succeeded = false;
        try {
          const nativeOpts =
            scope.mode === 'jobs'
              ? { jobsOnly: true }
              : scope.mode === 'books'
                ? { bookIds: scope.bookIds }
                : undefined;
          const status = await nativeCloudLibrarySync(isManual, nativeOpts);
          succeeded = true;
          nativeRetries.current = 0;
          nativeNeedsRetryOnOnline.current = false;
          const shouldNotify = announcePeers || nativeRetryNotifyPeers.current;
          nativeRetryNotifyPeers.current = false;
          setNativeStatus(status);
          if (status.libraryChanged) {
            window.dispatchEvent(new Event('plip:desktop-jobs-changed'));
            if (scope.mode !== 'jobs') {
              await onLibraryChanged();
            }
          }
          void loadDesktopComputeJobs().then((store) => pruneLiveJobProgress(store.jobs)).catch(() => {});
          if (shouldNotify) {
            const payload: Record<string, unknown> = { changed: status.libraryChanged };
            if (scope.mode === 'books' && scope.bookIds.length === 1) {
              payload.bookId = scope.bookIds[0];
            }
            void emitDeviceEvent('library.updated', payload);
          }
        } catch (reason) {
          const code = nativeErrorCode(reason);
          setNativeError(code);
          if (scope.mode !== 'jobs') await onLibraryChanged().catch(() => {});
          if (isCloudAuthError(code)) {
            nativeRetries.current = 0;
            nativeNeedsRetryOnOnline.current = false;
            nativeRetryNotifyPeers.current = false;
            void nativeCloudLibraryStatus()
              .then((status) => setNativeStatus(status))
              .catch(() => {});
          } else if (isNativeTransientError(code)) {
            nativeNeedsRetryOnOnline.current = true;
            if (announcePeers || canRunDesktopComputeJobs()) {
              nativeRetryNotifyPeers.current = true;
            }
            if (navigator.onLine !== false && nativeRetries.current < 2) {
              scheduleTransientRetry = true;
            }
          }
        } finally {
          nativeRunning.current = false;
          setNativePending(null);
          if (scheduleTransientRetry) {
            const delay = nativeRetries.current === 0 ? 5_000 : 15_000;
            nativeRetries.current += 1;
            nativeRetryTimer.current = window.setTimeout(() => {
              nativeRetryTimer.current = undefined;
              if (navigator.onLine !== false) {
                void sync(false, nativeRetryNotifyPeers.current, scopeToOptions(scope));
              }
            }, delay);
          }
        }
        return succeeded;
      };

      if (!nativeInFlight.current) {
        const flight = runNativeOnce(notifyPeers, manual, requestedScope).finally(() => {
          if (nativeInFlight.current === flight) nativeInFlight.current = null;
        });
        nativeInFlight.current = flight;
        return await flight;
      }

      if (nativeTrailing.current) {
        nativeTrailing.current.notifyPeers = nativeTrailing.current.notifyPeers || notifyPeers;
        nativeTrailing.current.manual = nativeTrailing.current.manual || manual;
        nativeTrailing.current.scope = mergeSyncScopes(nativeTrailing.current.scope, requestedScope);
        return await nativeTrailing.current.promise;
      }

      const currentFlight = nativeInFlight.current;
      const trailing = {
        notifyPeers,
        manual,
        scope: requestedScope,
        promise: Promise.resolve(false),
      };
      trailing.promise = currentFlight
        .catch(() => false)
        .then(() => {
          const shouldNotify = trailing.notifyPeers;
          const isManual = trailing.manual;
          const scope = trailing.scope;
          nativeTrailing.current = null;
          const nextFlight = runNativeOnce(shouldNotify, isManual, scope).finally(() => {
            if (nativeInFlight.current === nextFlight) nativeInFlight.current = null;
          });
          nativeInFlight.current = nextFlight;
          return nextFlight;
        });
      nativeTrailing.current = trailing;
      return await trailing.promise;
    }

    const runWebOnce = async (
      announcePeers: boolean,
      isManual: boolean,
      scope: SyncScope,
    ): Promise<boolean> => {
      const current = session.current;
      if (!current) return false;
      if (!isManual && !progress.current.queued) return false;
      window.clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
      if (isManual && scope.mode !== 'jobs') {
        retries.current = 0;
        setProgress({ ...progress.current, queued: true });
        void writeCloudSyncQueued(current, true);
      }
      if (navigator.onLine === false) {
        setError('cloud_unavailable');
        return false;
      }
      running.current = true;
      if (scope.mode !== 'jobs') setPending('sync');
      setError('');
      let shouldRetry = false;
      let succeeded = false;
      try {
        const { syncCloudLibrary } = await loadWebCloudSync();
        const changed = await syncCloudLibrary(current, scopeToOptions(scope));
        succeeded = true;
        if (scope.mode !== 'jobs') {
          setProgress({ queued: false, lastSync: Date.now() });
          void writeCloudSyncQueued(current, false);
        }
        if (changed && scope.mode !== 'jobs') await onLibraryChanged();
        void loadDesktopComputeJobs().then((store) => pruneLiveJobProgress(store.jobs)).catch(() => {});
        if (announcePeers) {
          const payload: Record<string, unknown> = { changed };
          if (scope.mode === 'books' && scope.bookIds.length === 1) {
            payload.bookId = scope.bookIds[0];
          }
          void emitDeviceEvent('library.updated', payload);
        }
      } catch (reason) {
        const code = reason instanceof Error ? reason.message : 'cloud_sync_failed';
        if (code === 'cloud_expired') {
          webSessionMutated.current = true;
          webStarted.current = false;
          webAutoSync.current = 0;
          session.current = null;
          authorizedAccount.current = null;
          setConnected(null);
          setWebAccountId(null);
          setWebAccountLabel(null);
          setWebServerUrl(null);
          setProgress({ queued: false });
          void writeCloudSyncQueued(current, false);
          void clearWebCloudSession();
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
      return succeeded;
    };

    if (!session.current) return false;
    if (!manual && !progress.current.queued) return false;

    // Single-flight + at-most-1 trailing sync on web as well so rapid peer
    // events (`job.completed` arriving mid-sync) never drop their pull.
    if (!webInFlight.current) {
      const flight = runWebOnce(notifyPeers, manual, requestedScope).finally(() => {
        if (webInFlight.current === flight) webInFlight.current = null;
      });
      webInFlight.current = flight;
      return await flight;
    }

    if (webTrailing.current) {
      webTrailing.current.notifyPeers = webTrailing.current.notifyPeers || notifyPeers;
      webTrailing.current.manual = webTrailing.current.manual || manual;
      webTrailing.current.scope = mergeSyncScopes(webTrailing.current.scope, requestedScope);
      return await webTrailing.current.promise;
    }

    const currentFlight = webInFlight.current;
    const trailing = {
      notifyPeers,
      manual,
      scope: requestedScope,
      promise: Promise.resolve(false),
    };
    trailing.promise = currentFlight
      .catch(() => false)
      .then(() => {
        const shouldNotify = trailing.notifyPeers;
        const isManual = trailing.manual;
        const scope = trailing.scope;
        webTrailing.current = null;
        if (!session.current) return false;
        const nextFlight = runWebOnce(shouldNotify, isManual, scope).finally(() => {
          if (webInFlight.current === nextFlight) webInFlight.current = null;
        });
        webInFlight.current = nextFlight;
        return nextFlight;
      });
    webTrailing.current = trailing;
    return await trailing.promise;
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
    const scope = localMutationScope.current ?? { mode: 'full' };
    localMutationPending.current = false;
    localMutationFirstQueuedAt.current = 0;
    localMutationScope.current = null;
    localMutationRunning.current = true;
    void sync(!native, true, scopeToOptions(scope)).finally(() => {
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
  // leaving the page flushes immediately. Single-book mutations narrow the
  // sync scope to only that book folder instead of scanning the entire drive.
  const scheduleLocalMutationSync = useCallback((kind?: string, bookId?: string) => {
    const now = Date.now();
    if (!localMutationPending.current) {
      localMutationFirstQueuedAt.current = now;
    }
    const nextScope: SyncScope =
      kind && SINGLE_BOOK_MUTATION_KINDS.has(kind) && bookId
        ? { mode: 'books', bookIds: [bookId] }
        : { mode: 'full' };
    localMutationScope.current = localMutationScope.current
      ? mergeSyncScopes(localMutationScope.current, nextScope)
      : nextScope;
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
      const detail = (event as CustomEvent<{ kind?: string; bookId?: string }>).detail;
      if (!detail?.kind || (native ? !nativeStatus?.connected : !session.current)) return;
      scheduleLocalMutationSync(detail.kind, detail.bookId);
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
    const onNativeOnline = () => {
      if (nativeNeedsRetryOnOnline.current && nativeStatus?.connected) {
        nativeNeedsRetryOnOnline.current = false;
        nativeRetries.current = 0;
        nativeAutoSync.current = Date.now();
        void sync(false, nativeRetryNotifyPeers.current);
        return;
      }
      resume();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', onNativeOnline);
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen('tauri://resumed', () => { automaticSync(); })
      .then((dispose) => { if (cancelled) dispose(); else unlisten = dispose; })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
      window.clearTimeout(nativeRetryTimer.current);
      nativeRetryTimer.current = undefined;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', onNativeOnline);
    };
  }, [native, nativeStatus?.connected, automaticSync, sync]);

  useEffect(() => {
    const onRequestSync = (ev: Event) => {
      if (native && !nativeStatus?.connected) return;
      if (!native && !session.current) return;
      if (navigator.onLine === false) return;
      const detail = (ev as CustomEvent<{
        notifyPeers?: boolean;
        bookId?: string;
        jobsOnly?: boolean;
        removedBookIds?: unknown[];
        jobEvent?: { type: 'job.requested' | 'job.completed' | 'job.failed' | 'job.cancelled'; payload: Record<string, unknown> };
      }>)?.detail;
      const notifyPeers = detail?.notifyPeers !== false;
      const removedIds = Array.isArray(detail?.removedBookIds)
        ? Array.from(
            new Set(
              detail.removedBookIds
                .filter((id): id is string => typeof id === 'string')
                .map((id) => id.trim())
                .filter(Boolean),
            ),
          )
        : [];
      if (removedIds.length) emitBookRemovals(removedIds);
      const announceLibrary = notifyPeers && !detail?.jobEvent;
      let syncOptions: CloudSyncCallOptions | undefined;
      if (detail?.jobsOnly) {
        syncOptions = { jobsOnly: true };
      } else if (
        detail?.jobEvent &&
        (detail.jobEvent.type === 'job.requested' || detail.jobEvent.type === 'job.cancelled' || detail.jobEvent.type === 'job.failed')
      ) {
        syncOptions = { jobsOnly: true };
      } else if (typeof detail?.bookId === 'string' && detail.bookId.trim()) {
        syncOptions = { targetBookIds: [detail.bookId.trim()] };
      } else if (removedIds.length > 0) {
        syncOptions = { targetBookIds: removedIds };
      } else if (
        detail?.jobEvent?.type === 'job.completed' &&
        typeof detail.jobEvent.payload?.bookId === 'string' &&
        detail.jobEvent.payload.bookId.trim()
      ) {
        syncOptions = { targetBookIds: [detail.jobEvent.payload.bookId.trim()] };
      }
      void sync(!native, announceLibrary, syncOptions).then(() => {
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
      const request = native
        ? nativeCloudLibraryDeviceSecret()
        : loadWebCloudSync().then(({ cloudDeviceSecret }) => cloudDeviceSecret(authorization!));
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
      ? ['youtube_transcript', 'youtube_download', 'book_translation', 'book_audiobook', 'live_translation', 'live_tts']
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
    let pendingPullScope: SyncScope | null = null;
    const schedulePeerPull = (scope: SyncScope, delayMs = 400) => {
      if (navigator.onLine === false) return;
      pendingPullScope = pendingPullScope ? mergeSyncScopes(pendingPullScope, scope) : scope;
      window.clearTimeout(pullTimer);
      pullTimer = window.setTimeout(() => {
        pullTimer = undefined;
        const nextScope = pendingPullScope ?? { mode: 'full' };
        pendingPullScope = null;
        void sync(!native, false, scopeToOptions(nextScope));
      }, delayMs);
    };

    const onPeerEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
      if (!detail) return;
      if (detail.type === 'library.updated') {
        const bookIds = removalBookIds(detail.payload);
        if (bookIds.length) {
          window.dispatchEvent(new CustomEvent('plip:peer-books-removed', { detail: { bookIds } }));
          return;
        }
        const singleBookId = typeof detail.payload?.bookId === 'string' && detail.payload.bookId.trim()
          ? detail.payload.bookId.trim()
          : '';
        schedulePeerPull(singleBookId ? { mode: 'books', bookIds: [singleBookId] } : { mode: 'full' }, 400);
        return;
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
          void sync(!native, false, { jobsOnly: true });
        });
        return;
      }
      if (detail.type === 'job.requested' || detail.type === 'job.failed' || detail.type === 'job.cancelled') {
        schedulePeerPull({ mode: 'jobs' }, 300);
        return;
      }
      if (detail.type === 'job.completed') {
        const completedBookId = typeof detail.payload?.bookId === 'string' && detail.payload.bookId.trim()
          ? detail.payload.bookId.trim()
          : '';
        schedulePeerPull(completedBookId ? { mode: 'books', bookIds: [completedBookId] } : { mode: 'full' }, 400);
      }
    };
    const onBusReconnected = () => {
      schedulePeerPull({ mode: 'full' }, 600);
    };

    // Optional authenticated LAN direct acceleration (#9):
    // - Desktop starts an ephemeral bearer-token HTTP server and attaches its
    //   E2E-encrypted `{ urls, token }` blob to `device.presence`.
    // - Mobile decrypts online desktop peers' LAN endpoints and registers them
    //   with the native runtime for LAN-first download with automatic WebDAV fallback.
    let lanDisposed = false;
    let unsubscribeLanPeers: (() => void) | undefined;
    let unsubscribePreferredDesktop: (() => void) | undefined;
    let cleanupDesktopLanListeners: (() => void) | undefined;
    let stopDesktopTelemetry: (() => void) | undefined;
    if (isDesktopWorker) {
      stopDesktopTelemetry = startDesktopComputeTelemetry();
    }
    if (native && isDesktopWorker) {
      let lastLanSig = '';
      let lastLanRefreshAt = 0;
      const refreshLanAnnouncement = (force = false) => {
        if (lanDisposed) return;
        const now = Date.now();
        if (!force && now - lastLanRefreshAt < 30_000) return;
        lastLanRefreshAt = now;
        void startNativeLanPeerServer(busSecret)
          .then(async (info) => {
            if (lanDisposed) return;
            if (!info || !info.urls.length) {
              if (lastLanSig) {
                lastLanSig = '';
                setLocalPresenceLanEncrypted(null);
              }
              return;
            }
            const sig = `${info.port}|${info.urls.join(',')}`;
            if (sig === lastLanSig) return;
            lastLanSig = sig;
            const encrypted = await encryptLanPeerAnnouncement(info, busSecret);
            if (!lanDisposed && encrypted) {
              setLocalPresenceLanEncrypted(encrypted);
            }
          })
          .catch(() => {});
      };
      refreshLanAnnouncement(true);
      const onNetworkOrFocus = () => refreshLanAnnouncement(false);
      window.addEventListener('online', onNetworkOrFocus);
      window.addEventListener('focus', onNetworkOrFocus);
      window.addEventListener(DEVICE_BUS_RECONNECTED_EVENT, onNetworkOrFocus);
      cleanupDesktopLanListeners = () => {
        window.removeEventListener('online', onNetworkOrFocus);
        window.removeEventListener('focus', onNetworkOrFocus);
        window.removeEventListener(DEVICE_BUS_RECONNECTED_EVENT, onNetworkOrFocus);
      };
    } else if (native && !isDesktopWorker) {
      let lastSignature = '';
      const syncLanTargets = () => {
        const snapshot = getDeviceBusSnapshot();
        const lanPeers = snapshot.peers.filter((peer) => peer.role === 'desktop' && peer.lanEncrypted);
        // Preserve last-known LAN endpoints during transient bus disconnects or
        // background reconnects so direct LAN desktop TTS / transfers stay up.
        if (!snapshot.connected && lanPeers.length === 0) return;
        const rankedLanPeers = rankDesktopPeers(
          lanPeers,
          { kind: 'live_tts' },
          getPreferredDesktopDeviceId(),
        ).map((entry) => entry.peer);
        const signature = rankedLanPeers
          .map((peer) => `${peer.device}:${peer.lanEncrypted?.iv ?? ''}:${peer.lanEncrypted?.ct ?? ''}`)
          .join('|');
        if (signature === lastSignature) return;
        lastSignature = signature;
        void Promise.all(
          rankedLanPeers.map(async (peer): Promise<LanPeerTarget | null> => {
            if (!peer.lanEncrypted) return null;
            const decoded = await decryptLanPeerAnnouncement(peer.lanEncrypted, busSecret).catch(() => null);
            if (!decoded) return null;
            return { deviceId: peer.device, urls: decoded.urls, token: decoded.token };
          }),
        )
          .then((resolved) => {
            if (lanDisposed) return;
            const valid = resolved.filter((item): item is LanPeerTarget => item !== null);
            return setNativeLanPeerTargets(valid);
          })
          .catch(() => {});
      };
      syncLanTargets();
      unsubscribeLanPeers = subscribeDeviceBus(syncLanTargets);
      unsubscribePreferredDesktop = subscribePreferredDesktop(syncLanTargets);
    }

    window.addEventListener(DEVICE_BUS_EVENT, onPeerEvent);
    window.addEventListener(DEVICE_BUS_RECONNECTED_EVENT, onBusReconnected);
    return () => {
      lanDisposed = true;
      stopDesktopTelemetry?.();
      cleanupDesktopLanListeners?.();
      unsubscribeLanPeers?.();
      unsubscribePreferredDesktop?.();
      if (native && isDesktopWorker) {
        setLocalPresenceLanEncrypted(null);
        void stopNativeLanPeerServer().catch(() => {});
      } else if (native && !isDesktopWorker) {
        void setNativeLanPeerTargets([]).catch(() => {});
      }
      window.clearTimeout(pullTimer);
      window.removeEventListener(DEVICE_BUS_EVENT, onPeerEvent);
      window.removeEventListener(DEVICE_BUS_RECONNECTED_EVENT, onBusReconnected);
      dispose();
    };
  }, [activeAccountId, activeProvider, busSecret, native, sync]);

  const webAutomaticSync = useCallback(() => {
    if (!webSupported || !session.current) return false;
    if (!canAutoSync) return false;
    if (document.visibilityState === 'hidden') return false;
    if (navigator.onLine === false) return false;
    const now = Date.now();
    if (now - webAutoSync.current < automaticSyncInterval) return false;
    webAutoSync.current = now;
    void sync(true, false);
    return true;
  }, [canAutoSync, webSupported, sync]);

  useEffect(() => {
    if (!webSupported) return;
    active.current = true;
    if (connected && !webStarted.current && webAutomaticSync()) {
      webStarted.current = true;
    }
    const resume = () => {
      if (retryTimer.current !== undefined) return;
      if (webAutomaticSync()) {
        webStarted.current = true;
        return;
      }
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
  }, [connected, webSupported, webAutomaticSync, sync]);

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
      const { connectWebDav } = await loadWebCloudSync();
      const authorization = await connectWebDav(config);
      webSessionMutated.current = true;
      await writeWebCloudSession(authorization);
      remember(authorization);
      webStarted.current = true;
      webAutoSync.current = Date.now();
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
    window.clearTimeout(localMutationTimer.current);
    localMutationTimer.current = undefined;
    localMutationPending.current = false;
    if (native) {
      if (nativeRunning.current) return;
      window.clearTimeout(nativeRetryTimer.current);
      nativeRetryTimer.current = undefined;
      nativeRetries.current = 0;
      nativeNeedsRetryOnOnline.current = false;
      nativeRetryNotifyPeers.current = false;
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
    webSessionMutated.current = true;
    webStarted.current = false;
    webAutoSync.current = 0;
    webTrailing.current = null;
    const current0 = session.current;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    setProgress({ ...progress.current, queued: false });
    if (current0) void writeCloudSyncQueued(current0, false);
    void clearWebCloudSession();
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
    webSessionMutated.current = true;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    void writeWebCloudSession(authorization);
    remember(authorization);
    setError('');
    void sync(false);
  }

  const actionsRef = useRef({ connect, sync, disconnect, attachSession });
  actionsRef.current = { connect, sync, disconnect, attachSession };
  const stableConnect = useCallback((config: WebDavConfig) => actionsRef.current.connect(config), []);
  const stableSync = useCallback(
    (manual = true, showPending = true, options?: CloudSyncCallOptions) =>
      actionsRef.current.sync(manual, showPending, options),
    [],
  );
  const stableSyncJobs = useCallback(
    () => actionsRef.current.sync(!native, false, { jobsOnly: true }),
    [native],
  );
  const stableDisconnect = useCallback(() => actionsRef.current.disconnect(), []);
  const stableAttachSession = useCallback((authorization: CloudSession) => actionsRef.current.attachSession(authorization), []);

  const nativeWebdavSupported = nativeStatus?.webdavSupported !== false;
  const nativeAccount = nativeStatus?.connected ? (nativeStatus.account ?? nativeStatus.serverUrl ?? null) : null;
  const nativeServerUrl = nativeStatus?.connected ? (nativeStatus.serverUrl ?? null) : null;
  const nativeAccountId = nativeStatus?.accountId ?? nativeStatus?.account ?? null;
  const nativeLastSync = nativeStatus?.lastSync ?? undefined;

  return useMemo(() => {
    if (native) {
      return {
        web,
        native,
        supported: true,
        available: {
          webdav: nativeWebdavSupported,
        },
        connected: activeProvider,
        account: nativeAccount,
        serverUrl: nativeServerUrl,
        accountId: nativeAccountId,
        pending: nativePending,
        lastSync: nativeLastSync,
        error: nativeError,
        connect: stableConnect,
        sync: stableSync,
        syncJobs: stableSyncJobs,
        disconnect: stableDisconnect,
        attachSession: stableAttachSession,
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
      connect: stableConnect,
      sync: stableSync,
      syncJobs: stableSyncJobs,
      disconnect: stableDisconnect,
      attachSession: stableAttachSession,
    };
  }, [
    activeProvider, connected, error, lastSync, native, nativeAccount, nativeAccountId,
    nativeError, nativeLastSync, nativePending, nativeServerUrl, nativeWebdavSupported,
    pending, stableAttachSession, stableConnect, stableDisconnect, stableSync, stableSyncJobs,
    web, webAccountId, webAccountLabel, webServerUrl, webSupported,
  ]);
}
