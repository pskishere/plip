import type { BookMeta } from '../../types/book';
import { formatBookAuthor } from '../../lib/i18n/libraryLabels';

export type ShelfTab = 'all' | 'reading' | 'finished';
export type SortBy = 'recent' | 'added' | 'progress' | 'title';
export type SearchScope = 'shelf' | 'fulltext';

// How long the full-text results take to slide out before the shelf takes
// their place. Matches `.plip-shelf-text-results`.
export const TEXT_RESULTS_EXIT_MS = 405;

export function syncScrolledPair(
  header: HTMLElement | null,
  viewport: HTMLElement | null,
  scrolled: boolean,
) {
  if (header) {
    if (scrolled) {
      if (header.dataset.scrolled !== 'true') header.dataset.scrolled = 'true';
    } else if (header.dataset.scrolled !== undefined) {
      delete header.dataset.scrolled;
    }
  }
  if (viewport) {
    if (scrolled) {
      if (viewport.dataset.scrolled !== 'true') viewport.dataset.scrolled = 'true';
    } else if (viewport.dataset.scrolled !== undefined) {
      delete viewport.dataset.scrolled;
    }
  }
}

export function bookOnShelf(
  book: BookMeta,
  tab: ShelfTab,
  group: string | null,
  collectionId: string | null,
  knownCollectionIds: ReadonlySet<string>,
  query: string,
) {
  if (tab === 'reading' && (book.finished || book.progress.percent <= 0)) return false;
  if (tab === 'finished' && !book.finished && book.progress.percent < 99) return false;
  if (group !== null && (book.group || '默认书架') !== group) return false;
  const membership = book.collectionIds ?? [];
  if (collectionId) {
    if (!membership.includes(collectionId)) return false;
  } else if (membership.some((id) => knownCollectionIds.has(id))) {
    // A book that belongs to a collection on this device lives in that
    // collection. An id from the other device is not a collection here,
    // so the video stays on the shelf until the shared id catches up.
    return false;
  }
  if (!query) return true;
  const author = book.author.toLowerCase();
  return (
    book.title.toLowerCase().includes(query)
    || author.includes(query)
    || formatBookAuthor(book.author).toLowerCase().includes(query)
    || book.fileName.toLowerCase().includes(query)
  );
}

export function resolveCollectionSubpageLayout(params: {
  collectionCount: number;
  pendingCount: number;
  source: 'manual' | 'youtube-playlist' | 'youtube-channel' | string;
  hasError: boolean;
}) {
  const hasImportedBooks = params.collectionCount > 0;
  const hasPendingSection =
    params.source !== 'manual' || params.pendingCount > 0 || params.hasError;
  return {
    hasCollectionActions: params.pendingCount > 0 || params.source !== 'manual',
    hasImportedBooks,
    hasPendingSection,
    showShelfControls: hasImportedBooks,
    showBooksSection: hasImportedBooks || !hasPendingSection,
  };
}

export function revealShelfFilter(button: HTMLButtonElement | null) {
  const strip = button?.closest<HTMLElement>('.plip-shelf-filters');
  if (!button || !strip || strip.scrollWidth <= strip.clientWidth) return;
  const bounds = strip.getBoundingClientRect();
  const item = button.getBoundingClientRect();
  const inset = Math.max(0, Math.min(8, (bounds.width - item.width) / 2));
  if (item.left < bounds.left + inset || item.width > bounds.width) {
    strip.scrollLeft += item.left - bounds.left - inset;
  } else if (item.right > bounds.right - inset) {
    strip.scrollLeft += item.right - bounds.right + inset;
  }
}
