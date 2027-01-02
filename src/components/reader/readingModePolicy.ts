import type { BookMeta, ReadingMode } from '../../types/book';

const NON_WEB_ARTICLE_FORMATS = new Set<string>([
  'video',
  'audio',
  'cbz',
  'cbr',
  'cb7',
  'cbt',
  'djvu',
  'cbc',
  'pdf',
  'epub',
]);

/**
 * Identifies web articles / web pages opened in the Reader view (both ephemeral
 * link opens and imported web books) as distinct from media, comics, and full
 * book files downloaded from a URL.
 */
export function isWebArticleBook(
  book: Pick<BookMeta, 'sourceUrl' | 'format'>,
  comicEnabled = false,
): boolean {
  if (comicEnabled) return false;
  if (!book.sourceUrl || !book.sourceUrl.trim()) return false;
  return !NON_WEB_ARTICLE_FORMATS.has(book.format);
}

/**
 * Resolve the effective reading mode for the active Reader session:
 * - Comics use their own per-book comic layout mode.
 * - Web pages default to single-column scroll ('scroll') mode on open so
 *   articles read continuously instead of inheriting desktop two-column spreads
 *   or horizontal pagination from global book settings, while still honoring an
 *   explicit per-session switch.
 * - Regular books follow the global reader reading mode.
 */
export function resolveEffectiveReadingMode({
  globalReadingMode,
  comicMode,
  isWebArticle,
  webReadingMode,
}: {
  globalReadingMode: ReadingMode;
  comicMode: ReadingMode | null;
  isWebArticle: boolean;
  webReadingMode: ReadingMode | null;
}): ReadingMode {
  if (comicMode) return comicMode;
  if (isWebArticle) return webReadingMode ?? 'scroll';
  return globalReadingMode;
}
