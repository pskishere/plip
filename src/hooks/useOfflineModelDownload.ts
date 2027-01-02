import { useEffect, useSyncExternalStore } from 'react';
import type { LocalMtProgress, LocalTtsModelVariant } from '../types/book';
import { localizeNativeError } from '../lib/native/localizedErrors';
import {
  getLocalMtStatus, getLocalTtsStatus, installLocalMt, installLocalTts, isTauriApp,
  removeLocalMt, removeLocalTts, subscribeLocalMtProgress, subscribeLocalTtsProgress,
} from '../lib/native/tauriBridge';

type ModelStatus = { ready: boolean; installing: boolean; progress?: LocalMtProgress | null };
type DownloadState<T> = { status: T | null; progress: LocalMtProgress | null; error: string | null };

interface ModelDownloadBridge<T extends ModelStatus, R = void> {
  status: () => Promise<T>;
  install: () => Promise<T>;
  remove: (arg?: R) => Promise<T>;
  listen: (receive: (progress: LocalMtProgress) => void) => Promise<() => void>;
}

interface SharedModelStore<T extends ModelStatus, R = unknown> {
  initial: DownloadState<T>;
  state: DownloadState<T>;
  observation: Promise<unknown> | undefined;
  statusRead: number;
  installing: Promise<T> | undefined;
  subscribers: Set<() => void>;
  bridge: ModelDownloadBridge<T, R>;
}

const STORE_REGISTRY_KEY = '__plipOfflineModelDownloadStores__';

function getSharedStore<T extends ModelStatus, R = void>(
  key: string,
  bridge: ModelDownloadBridge<T, R>,
): SharedModelStore<T, R> {
  const host = globalThis as Record<string, unknown>;
  let registry = host[STORE_REGISTRY_KEY] as Map<string, SharedModelStore<ModelStatus, unknown>> | undefined;
  if (!(registry instanceof Map)) {
    registry = new Map();
    host[STORE_REGISTRY_KEY] = registry;
  }
  const existing = registry.get(key) as SharedModelStore<T, R> | undefined;
  if (existing) {
    existing.bridge = bridge;
    return existing;
  }
  const initial: DownloadState<T> = { status: null, progress: null, error: null };
  const created: SharedModelStore<T, R> = {
    initial,
    state: initial,
    observation: undefined,
    statusRead: 0,
    installing: undefined,
    subscribers: new Set(),
    bridge,
  };
  registry.set(key, created as unknown as SharedModelStore<ModelStatus, unknown>);
  return created;
}

function modelDownload<T extends ModelStatus, R = void>(key: string, bridge: ModelDownloadBridge<T, R>) {
  const store = getSharedStore(key, bridge);

  function update(patch: Partial<DownloadState<T>>) {
    store.state = { ...store.state, ...patch };
    for (const notify of store.subscribers) notify();
  }

  function applyStatus(status: T) {
    store.statusRead++;
    const last = status.progress;
    update({
      status,
      progress: status.installing ? last ?? store.state.progress : null,
      error: status.installing || status.ready ? null
        : last?.stage === 'error' ? localizeNativeError(last.message) : null,
    });
  }

  async function refresh() {
    const read = ++store.statusRead;
    try {
      const status = await store.bridge.status();
      // A status read can precede the native start, but an already-running
      // native download is authoritative after the WebView has been suspended.
      if (store.statusRead !== read || (store.installing && !status.installing)) return;
      const last = status.progress;
      update({
        status,
        progress: status.installing ? last ?? store.state.progress : null,
        error: status.installing || status.ready ? null
          : last?.stage === 'error' ? localizeNativeError(last.message) : store.state.error,
      });
    } catch { /* keep the last known status until the native bridge responds */ }
  }

  function observe() {
    if (!store.observation && isTauriApp()) {
      // The native operation outlives either of the screens that can start it.
      store.observation = store.bridge.listen((progress) => {
        store.statusRead++;
        if (progress.stage === 'done' || progress.stage === 'error') {
          update({ progress: null, error: progress.stage === 'error' ? localizeNativeError(progress.message) : null });
          void refresh();
        } else {
          const status = store.state.status;
          update({ progress, error: null, status: status && !status.installing ? { ...status, installing: true } : status });
        }
      }).catch(() => { store.observation = undefined; });
    }
    return store.observation;
  }

  function subscribe(notify: () => void) {
    store.subscribers.add(notify);
    return () => { store.subscribers.delete(notify); };
  }

  function useDownloadStatus() {
    const snapshot = useSyncExternalStore(subscribe, () => store.state, () => store.initial);
    useEffect(() => {
      const sync = () => { void refresh(); };
      const onVisible = () => { if (document.visibilityState === 'visible') sync(); };
      void observe();
      sync();
      window.addEventListener('focus', sync);
      window.addEventListener('pageshow', sync);
      document.addEventListener('visibilitychange', onVisible);
      return () => {
        window.removeEventListener('focus', sync);
        window.removeEventListener('pageshow', sync);
        document.removeEventListener('visibilitychange', onVisible);
      };
    }, []);
    return snapshot;
  }

  function install() {
    if (store.installing) return store.installing;
    if (store.state.status?.installing) return Promise.resolve(store.state.status);
    store.statusRead++;
    update({ status: store.state.status && { ...store.state.status, installing: true }, progress: null, error: null });
    store.installing = Promise.resolve().then(async () => {
      await observe();
      try {
        const status = await store.bridge.install();
        update({ status, progress: null, error: null });
        return status;
      } catch (error) {
        const status = store.state.status && { ...store.state.status, installing: false };
        update({ status, progress: null, error: localizeNativeError(error) });
        throw error;
      } finally {
        store.installing = undefined;
        void refresh();
      }
    });
    return store.installing;
  }

  async function remove(arg?: R) {
    try {
      const status = await store.bridge.remove(arg);
      store.statusRead++;
      if (status) update({ status, progress: null, error: null });
      else void refresh();
    } catch (error) {
      void refresh();
      throw error;
    }
  }

  function isDownloading() {
    return Boolean(store.installing || store.state.status?.installing);
  }

  return { useDownloadStatus, applyStatus, install, remove, refresh, isDownloading };
}

export const translationModelDownload = modelDownload('translation', {
  status: getLocalMtStatus, install: installLocalMt, remove: removeLocalMt, listen: subscribeLocalMtProgress,
});

export const speechModelDownload = modelDownload<
  Awaited<ReturnType<typeof getLocalTtsStatus>>,
  LocalTtsModelVariant
>('speech', {
  status: getLocalTtsStatus, install: installLocalTts, remove: removeLocalTts, listen: subscribeLocalTtsProgress,
});

export function isOfflineModelDownloading() {
  return translationModelDownload.isDownloading() || speechModelDownload.isDownloading();
}
