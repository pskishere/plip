import { translate } from '../i18n';
import type { BookBlock, BookMeta, ChapterData, ParsedBookResult } from '../../types/book';
import { type BookFormat } from './bookFormats';
import { createBookId, parseTitleAndAuthorFromFilename, pickCoverTheme } from './coverGenerator';

interface Section {
  title: string;
  blocks: BookBlock[];
}

type ImportedMetadata = Partial<Pick<BookMeta, 'title' | 'author' | 'description' | 'publisher' | 'language' | 'coverDataUrl'>>;
type BookFile = Pick<File, 'name' | 'size'>;

export const IMAGE_PAGE_WEIGHT = 120;

export function importedBookMetadata(file: Pick<BookFile, 'name'>) {
  return parseTitleAndAuthorFromFilename(file.name);
}

export function buildImportedBook(
  file: BookFile, format: BookFormat, sections: Section[], metadata: ImportedMetadata = {},
  id = createBookId(file.name, file.size),
): ParsedBookResult {
  const guessed = importedBookMetadata(file);
  const title = metadata.title || guessed.title;
  const author = metadata.author || guessed.author;
  const chapters: ChapterData[] = sections.filter(({ blocks }) =>
    blocks.some((block) =>
      block.type === 'image' ||
      block.type === 'video' ||
      (block.type === 'table' && (block.headers.length > 0 || block.rows.length > 0)) ||
      ('text' in block && block.text.trim())
    )
  ).map(({ blocks, title }, index) => ({
    id: `${id}:${index}`, bookId: id, index, title, level: 0, blocks,
    charCount: blocks.reduce((sum, block) => {
      if ('text' in block) return sum + block.text.length;
      if (block.type === 'table') {
        return sum + block.headers.reduce((a, b) => a + b.length, 0) +
          block.rows.reduce((a, row) => a + row.reduce((x, cell) => x + cell.length, 0), 0);
      }
      return sum + (block.type === 'image' || block.type === 'video' ? IMAGE_PAGE_WEIGHT : 0);
    }, 0),
  }));
  if (chapters.length === 0) throw new Error(translate("没有找到可导入的正文或书页"));
  return {
    meta: {
      ...metadata, id, title, author, format, fileName: file.name, fileSize: file.size,
      coverTheme: pickCoverTheme(title + author),
      totalChapters: chapters.length,
      totalChars: chapters.reduce((sum, chapter) => sum + chapter.charCount, 0),
      toc: chapters.map(({ index, title, level, charCount }) => ({ index, title, level, charCount })),
      group: '默认书架', addedAt: Date.now(), readingSeconds: 0, finished: false,
      progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 0 },
    },
    chapters,
  };
}

export function imageBook(
  file: BookFile, format: BookFormat, pages: Extract<BookBlock, { type: 'image' }>[], id?: string,
) {
  const sections = [];
  for (let start = 0; start < pages.length; start += 8) {
    const end = Math.min(start + 8, pages.length);
    sections.push({
      title: end === start + 1 ? translate("第 {end} 页", { end }) : translate("第 {value1}–{end} 页", { value1: start + 1, end }),
      blocks: pages.slice(start, end),
    });
  }
  return buildImportedBook(file, format, sections, { coverDataUrl: pages[0]?.src }, id);
}
