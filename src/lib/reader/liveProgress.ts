import { useSyncExternalStore } from 'react';

export interface LiveProgress {
  percent: number;
  finished: boolean;
}

const EMPTY: LiveProgress = { percent: 0, finished: false };

interface ProgressStore {
  snapshot: LiveProgress;
  listeners: Set<() => void>;
}

const stores = new Map<string, ProgressStore>();

function storeFor(bookId: string): ProgressStore {
  let store = stores.get(bookId);
  if (!store) {
    store = { snapshot: EMPTY, listeners: new Set() };
    stores.set(bookId, store);
  }
  return store;
}

/**
 * Tell the reader chrome where the book is.
 *
 * Saving progress replaces the book object in the library, and a new object
 * would re-render the whole reader on every scroll pause and page turn. The
 * chrome reads the position from here instead, so only the numbers move.
 */
export function publishLiveProgress(bookId: string, next: LiveProgress) {
  const store = storeFor(bookId);
  if (store.snapshot.percent === next.percent && store.snapshot.finished === next.finished) return;
  store.snapshot = next;
  for (const listener of [...store.listeners]) listener();
}

function subscribe(bookId: string, listener: () => void) {
  const store = storeFor(bookId);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

/** Read the live reading position of one book. */
export function useLiveProgress(bookId: string): LiveProgress {
  return useSyncExternalStore(
    listener => subscribe(bookId, listener),
    () => storeFor(bookId).snapshot,
  );
}
