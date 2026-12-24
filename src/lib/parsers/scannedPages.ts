import type { BookBlock, ChapterData } from '../../types/book';

const PAGE_INDEX_TITLE = /^第?\s*\d{1,4}\s*页?$/;

/**
 * A PDF outline that is really a bookmark on every page (titles are the
 * printed page numbers). Splitting a chapter there turns the book into
 * hundreds of one-page chapters.
 */
export function outlineIsPageIndex(
  outline: readonly { title: string; startPage: number }[],
  pages: readonly { page: number }[],
): boolean {
  if (outline.length < 8) return false;
  let numbered = 0;
  let single = 0;
  for (let i = 0; i < outline.length; i++) {
    if (PAGE_INDEX_TITLE.test(outline[i].title.trim())) numbered++;
    const start = outline[i].startPage;
    const end = outline[i + 1]?.startPage ?? Number.POSITIVE_INFINITY;
    let count = 0;
    for (const page of pages) {
      if (page.page >= start && page.page < end) count++;
      if (count > 1) break;
    }
    if (count <= 1) single++;
  }
  return numbered / outline.length >= 0.75 && single / outline.length >= 0.75;
}

export interface ChapterImagePage {
  blockIndex: number;
  image: Extract<BookBlock, { type: 'image' }>;
  pdfPage?: number;
}

/** Pages of a chapter that is only pictures, ignoring a repeated chapter title. */
export function imagePagesOfChapter(chapter: ChapterData): ChapterImagePage[] | null {
  const pages: ChapterImagePage[] = [];
  for (const [blockIndex, block] of chapter.blocks.entries()) {
    if (blockIndex === 0 && block.type === 'heading' && block.text === chapter.title) continue;
    if (block.type !== 'image') return null;
    pages.push({ blockIndex, image: block, pdfPage: pdfPageAt(chapter, blockIndex) });
  }
  return pages.length > 0 ? pages : null;
}

function pdfPageAt(chapter: ChapterData, blockIndex: number): number | undefined {
  const starts = chapter.pdfPageStarts;
  if (!starts?.length) return undefined;
  let page = starts[0].page;
  for (const start of starts) {
    if (start.blockIndex <= blockIndex) page = start.page;
  }
  return page;
}

export interface ScanPageRef extends ChapterImagePage {
  chapterIndex: number;
}

export interface ScanSpread {
  /** Left-hand chapter, or the only chapter when the spread has one page. */
  start: number;
  /** Chapters this spread covers, including one that is still loading. A page turn moves by this many. */
  count: number;
  /** A null slot is the facing page that has not loaded yet. */
  pages: Array<ScanPageRef | null>;
}

function singleScanPage(chapters: readonly ChapterData[], index: number): ScanPageRef | null {
  const chapter = chapters[index];
  if (!chapter || chapter.blocks.length === 0) return null;
  const pages = imagePagesOfChapter(chapter);
  if (!pages || pages.length !== 1) return null;
  return { chapterIndex: index, ...pages[0] };
}

/** A not-yet-loaded chapter whose title is a printed page number. */
function pendingPageIndex(chapters: readonly ChapterData[], index: number): boolean {
  const chapter = chapters[index];
  if (!chapter || chapter.blocks.length > 0) return false;
  return PAGE_INDEX_TITLE.test(chapter.title.trim());
}

/**
 * One scanned PDF page stored as its own chapter, shown with its facing page.
 * Pairs are fixed (even chapter on the left) so turning never skips a page.
 * A chapter that is not a single picture is left alone.
 */
export function scanChapterSpread(
  chapters: readonly ChapterData[],
  index: number,
  columns: number,
): ScanSpread | null {
  const current = singleScanPage(chapters, index);
  if (!current) return null;
  if (columns < 2) return { start: index, count: 1, pages: [current] };

  const leftIndex = index % 2 === 0 ? index : index - 1;
  const rightIndex = leftIndex + 1;
  const left = leftIndex === index ? current : singleScanPage(chapters, leftIndex);
  const right = rightIndex === index ? current : singleScanPage(chapters, rightIndex);
  if (left && right) return { start: leftIndex, count: 2, pages: [left, right] };
  // Keep the open page on its own side while the facing chapter loads, so it
  // does not jump across the gutter when the picture arrives.
  if (left && pendingPageIndex(chapters, rightIndex)) return { start: leftIndex, count: 2, pages: [left, null] };
  if (right && pendingPageIndex(chapters, leftIndex)) return { start: leftIndex, count: 2, pages: [null, right] };
  return { start: index, count: 1, pages: [current] };
}

/** Chapter a page turn backward should open, or -1 on the first page. */
export function previousScanSpreadStart(
  chapters: readonly ChapterData[],
  spread: ScanSpread,
  columns: number,
): number {
  const before = spread.start - 1;
  if (before < 0) return -1;
  return scanChapterSpread(chapters, before, columns)?.start ?? before;
}
