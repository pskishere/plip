/**
 * The paging rules of the z-library catalogue.
 *
 * These helpers are pure so the pager can be reasoned about (and tested)
 * without touching the network or the Tauri bridge.
 */

/** How many books the catalogue returns per page. */
export const ZLIB_PAGE_SIZE = 10;

export interface ZlibPagination {
  current?: number;
  total_pages?: number;
  totalPages?: number;
  total_items?: number;
  /** The page that follows, when there is one. */
  next?: number | boolean | null;
  /** The page that precedes, when there is one. */
  before?: number | boolean | null;
}

export interface ZlibPageState {
  page: number;
  total_pages: number;
  /** Whether a further page may exist. */
  has_more: boolean;
  /** The page that follows, when the catalogue names one. */
  next_page: number | null;
  /** The page that precedes, when the catalogue names one. */
  prev_page: number | null;
  /** How many books the whole result set holds. */
  total_items: number | null;
}

/**
 * Work out where the catalogue says we are.
 *
 * The catalogue names the neighbouring pages, which is the most reliable
 * answer. When it does not, a full page means there may be another one, so
 * the pager stays usable instead of stopping at page one.
 */
export function resolveZlibPagination(
  pagination: ZlibPagination | null | undefined,
  page: number,
  bookCount: number,
): ZlibPageState {
  const reportedPages = pagination?.total_pages ?? pagination?.totalPages;
  const totalPages = reportedPages && reportedPages > 0 ? reportedPages : page;
  const current = pagination?.current && pagination.current > 0 ? pagination.current : page;
  // The catalogue uses `false` for "no such page", not `null`.
  const nextPage = typeof pagination?.next === 'number' ? pagination.next : null;
  const prevPage = typeof pagination?.before === 'number' ? pagination.before : null;
  const hasMore = nextPage !== null
    ? nextPage > current
    : reportedPages
      ? current < totalPages
      : bookCount >= ZLIB_PAGE_SIZE;
  return {
    page: current,
    total_pages: Math.max(totalPages, current),
    has_more: hasMore,
    next_page: nextPage,
    prev_page: prevPage,
    total_items: pagination?.total_items ?? null,
  };
}

/**
 * The pages worth offering next to the current one: a short window around
 * it, plus the first and the last one when the catalogue knows them.
 */
export function zlibPageWindow(
  page: number,
  totalPages: number,
  hasMore: boolean,
): number[] {
  const pages = new Set<number>([1, page]);
  for (let offset = -1; offset <= 1; offset += 1) {
    const candidate = page + offset;
    if (candidate >= 1 && candidate <= totalPages) pages.add(candidate);
  }
  if (totalPages > 1) pages.add(totalPages);
  if (hasMore && totalPages <= page) pages.add(page + 1);
  return [...pages].sort((a, b) => a - b);
}
