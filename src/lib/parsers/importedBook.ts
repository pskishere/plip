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
    blocks.some((block) => block.type === 'image' || ('text' in block && block.text.trim()))
  ).map(({ blocks, title }, index) => ({
    id: `${id}:${index}`, bookId: id, index, title, level: 0, blocks,
    charCount: blocks.reduce((sum, block) => sum + ('text' in block ? block.text.length : block.type === 'image' ? IMAGE_PAGE_WEIGHT : 0), 0),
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

export function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
