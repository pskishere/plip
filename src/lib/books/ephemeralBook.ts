const EPHEMERAL_BOOK_PREFIX = 'ephemeral:';
const LEGACY_NEWS_PREFIX = 'news:';

/** Build an ephemeral (in-memory, non-library) book id for temporary webpage reading. */
export function createEphemeralBookId(id: string): string {
  return `${EPHEMERAL_BOOK_PREFIX}${id}`;
}

/**
 * Returns true when `bookId` refers to an ephemeral web-preview book rather than a
 * persisted library book (supports both current `ephemeral:` and legacy `news:` ids).
 */
export function isEphemeralBookId(bookId?: string | null): boolean {
  if (!bookId) return false;
  return bookId.startsWith(EPHEMERAL_BOOK_PREFIX) || bookId.startsWith(LEGACY_NEWS_PREFIX);
}
