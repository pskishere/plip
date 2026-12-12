import { useEffect, useSyncExternalStore } from 'react';
import type { LocalMtProgress } from '../types/book';
import { localizeNativeError } from '../lib/native/localizedErrors';
import {
  getLocalMtStatus, getLocalTtsStatus, installLocalMt, installLocalTts, isTauriApp,
  removeLocalMt, removeLocalTts, subscribeLocalMtProgress, subscribeLocalTtsProgress,
} from '../lib/native/tauriBridge';

type ModelStatus = { ready: boolean; installing: boolean; progress?: LocalMtProgress | null };
type DownloadState<T> = { status: T | null; progress: LocalMtProgress | null; error: string | null };

function modelDownload<T extends ModelStatus>(bridge: {
  status: () => Promise<T>;
  install: () => Promise<T>;
  remove: () => Promise<T>;
  listen: (receive: (progress: LocalMtProgress) => void) => Promise<() => void>;
}) {
  const initial: DownloadState<T> = { status: null, progress: null, error: null };
  let state = initial;
  let observation: Promise<unknown> | undefined;
  let statusRead = 0;
  let installing: Promise<T> | undefined;
  const subscribers = new Set<() => void>();

  function update(patch: Partial<DownloadState<T>>) {
    state = { ...state, ...patch };
    for (const notify of subscribers) notify();
  }

  async function refresh() {
    const read = ++statusRead;
    try {
      const status = await bridge.status();
      // A status read can precede the native start, but an already-running
      // native download is authoritative after the WebView has been suspended.
      if (statusRead !== read || (installing && !status.installing)) return;
      const last = status.progress;
      update({
        status,
        progress: status.installing ? last ?? state.progress : null,
        error: status.installing || status.ready ? null
          : last?.stage === 'error' ? localizeNativeError(last.message) : state.error,
      });
    } catch { /* keep the last known status until the native bridge responds */ }
  }

  function observe() {
    if (!observation && isTauriApp()) {
      // The native operation outlives either of the screens that can start it.
      observation = bridge.listen((progress) => {
        statusRead++;
        if (progress.stage === 'done' || progress.stage === 'error') {
          update({ progress: null, error: progress.stage === 'error' ? localizeNativeError(progress.message) : null });
          void refresh();
        } else {
          const status = state.status;
          update({ progress, error: null, status: status && !status.installing ? { ...status, installing: true } : status });
        }
      }).catch(() => { observation = undefined; });
    }
    return observation;
  }

  function subscribe(notify: () => void) {
    subscribers.add(notify);
    return () => { subscribers.delete(notify); };
  }

  function useDownloadStatus() {
    const snapshot = useSyncExternalStore(subscribe, () => state, () => initial);
    useEffect(() => {
      const sync = () => { void refresh(); };
      const onVisible = () => { if (document.visibilityState === 'visible') sync(); };
      const listening = observe();
      if (listening) void listening.then(sync);
      else sync();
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
    if (installing) return installing;
    if (state.status?.installing) return Promise.resolve(state.status);
    statusRead++;
    update({ status: state.status && { ...state.status, installing: true }, progress: null, error: null });
    installing = Promise.resolve().then(async () => {
      await observe();
      try {
        const status = await bridge.install();
        update({ status, progress: null, error: null });
        return status;
      } catch (error) {
        const status = state.status && { ...state.status, installing: false };
        update({ status, progress: null, error: localizeNativeError(error) });
        throw error;
      } finally {
        installing = undefined;
        void refresh();
      }
    });
    return installing;
  }

  async function remove() {
    try {
      const status = await bridge.remove();
      statusRead++;
      if (status) update({ status, progress: null, error: null });
      else void refresh();
    } catch (error) {
      void refresh();
      throw error;
    }
  }

  function isDownloading() {
    return Boolean(installing || state.status?.installing);
  }

  return { useDownloadStatus, install, remove, refresh, isDownloading };
}

export const translationModelDownload = modelDownload({
  status: getLocalMtStatus, install: installLocalMt, remove: removeLocalMt, listen: subscribeLocalMtProgress,
});

export const speechModelDownload = modelDownload({
  status: getLocalTtsStatus, install: installLocalTts, remove: removeLocalTts, listen: subscribeLocalTtsProgress,
});

export function isOfflineModelDownloading() {
  return translationModelDownload.isDownloading() || speechModelDownload.isDownloading();
}
