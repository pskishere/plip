import type { BookMeta, ChapterData, ReaderDestination } from '../../types/book';

export function startsWithOriginalPdf(book: BookMeta, destination?: ReaderDestination | null) {
  return book.format === 'pdf' && book.progress.pdfLayout !== 'reflow' &&
    destination?.searchQuery === undefined && destination?.textOffset === undefined &&
    destination?.translationLanguage === undefined;
}

export function pdfPageLocations(chapters: readonly ChapterData[], pageCount: number) {
  const imported = chapters.flatMap((chapter, chapterIndex) =>
    (chapter.pdfPageStarts ?? []).map(start => ({ ...start, chapterIndex })),
  );
  if (imported.length > 0 || chapters.length === 0) return imported;

  // Older imports did not store source page boundaries.
  const groupSize = pageCount > 8 && Math.ceil(pageCount / 6) === chapters.length ? 6 : undefined;
  const boundary = (chapter: number) => groupSize === undefined
    ? Math.floor(chapter * pageCount / chapters.length)
    : Math.min(chapter * groupSize, pageCount);
  return chapters.flatMap((chapter, chapterIndex) => {
    const first = boundary(chapterIndex);
    const count = boundary(chapterIndex + 1) - first;
    return Array.from({ length: count }, (_, offset) => ({
      page: first + offset + 1,
      chapterIndex,
      blockIndex: Math.floor(offset * chapter.blocks.length / count),
    }));
  });
}

export function pdfPageForPosition(
  chapters: readonly ChapterData[],
  pageCount: number,
  chapterIndex: number,
  blockIndex: number,
) {
  const locations = pdfPageLocations(chapters, pageCount);
  const chapterPages = locations.filter(location => location.chapterIndex === chapterIndex);
  return (chapterPages.filter(location => location.blockIndex <= blockIndex).at(-1) ??
    chapterPages[0] ?? locations.find(location => location.chapterIndex > chapterIndex) ??
    locations.at(-1))?.page ?? 1;
}

export function pdfPositionForPage(chapters: readonly ChapterData[], pageCount: number, page: number) {
  const locations = pdfPageLocations(chapters, pageCount);
  return locations.filter(location => location.page <= page).at(-1) ?? locations[0];
}
