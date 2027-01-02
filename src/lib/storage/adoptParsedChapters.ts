import type { ChapterData } from '../../types/book';

/**
 * Keep a freshly parsed book attached to the shelf record it belongs to.
 *
 * The parsers mint a new book id. A synced book already has one, and its
 * reading position addresses chapters by index, so the parsed chapters take
 * that id and are numbered from the start of the file.
 */
export function adoptParsedChapters(bookId: string, chapters: ChapterData[]): ChapterData[] {
  return chapters.map((chapter, index) => ({
    ...chapter,
    id: `${bookId}:${index}`,
    bookId,
    index,
  }));
}
