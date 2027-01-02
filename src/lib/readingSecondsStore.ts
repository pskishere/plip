import { useSyncExternalStore } from 'react';
import type { BookMeta } from '../types/book';

/**
 * Lightweight external store for per-book `readingSeconds`.
 *
 * Keeps `ReaderTopBar`'s reading duration counter updated every 60s without
 * invalidating `readerBook` or re-rendering the entire `ReaderView` subtree.
 */
const readingSecondsByBook = new Map<string, number>();
const listenersByBook = new Map<string, Set<() => void>>();

function notifyBook(bookId: string) {
  const listeners = listenersByBook.get(bookId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function syncBooksReadingSeconds(books: readonly Pick<BookMeta, 'id' | 'readingSeconds'>[]) {
  for (const book of books) {
    const prev = readingSecondsByBook.get(book.id);
    if (prev !== book.readingSeconds) {
      readingSecondsByBook.set(book.id, book.readingSeconds);
      notifyBook(book.id);
    }
  }
}

export function useBookReadingSeconds(bookId: string, fallbackSeconds: number): number {
  return useSyncExternalStore(
    (listener) => {
      let set = listenersByBook.get(bookId);
      if (!set) {
        set = new Set();
        listenersByBook.set(bookId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) listenersByBook.delete(bookId);
      };
    },
    () => readingSecondsByBook.get(bookId) ?? fallbackSeconds,
    () => fallbackSeconds,
  );
}
