import { useEffect, useMemo, useState } from 'react';
import { searchAllBooksText } from '../lib/storage/db';
import type { BookMeta, GlobalSearchHit } from '../types/book';

interface SearchResult {
  query: string;
  bookIdsKey: string;
  limit: number;
  libraryRevision: number;
  hits: GlobalSearchHit[];
  failed: boolean;
}

export function useLibraryTextSearch(input: string, books: readonly BookMeta[], limit: number, libraryRevision: number) {
  const query = input.trim();
  const [result, setResult] = useState<SearchResult>();
  const bookIdsKey = useMemo(() => JSON.stringify(books.map(book => book.id)), [books]);
  const active = Boolean(query && books.length);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const bookIds = JSON.parse(bookIdsKey) as string[];
        const hits = await searchAllBooksText(query, limit, bookIds, controller.signal);
        if (!cancelled && !controller.signal.aborted) {
          setResult({ query, bookIdsKey, limit, libraryRevision, hits, failed: false });
        }
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          setResult({ query, bookIdsKey, limit, libraryRevision, hits: [], failed: true });
        }
      }
    }, 200);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, query, bookIdsKey, limit, libraryRevision]);

  const current = active && result?.query === query && result.bookIdsKey === bookIdsKey &&
    result.limit === limit && result.libraryRevision === libraryRevision
    ? result : undefined;
  return { hits: current?.hits ?? [], searching: active && !current, failed: current?.failed ?? false };
}
