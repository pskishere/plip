import { translate } from '../i18n';
import { convertBookLocally } from '../native/bookConversion';
import type { BookBlock, BookMeta, ChapterData, ParsedBookResult } from '../../types/book';
import { createBookId, parseTitleAndAuthorFromFilename, pickCoverTheme } from './coverGenerator';
import type { BookParseProgress } from './importProgress';

import { bookFileType } from './bookFormats';

export { SUPPORTED_EXTENSIONS, isSupportedBookFile } from './bookFormats';

export async function parseBookFile(
  file: File,
  onProgress?: BookParseProgress
): Promise<ParsedBookResult> {
  const kind = bookFileType(file.name);
  if (!kind) throw new Error(translate("暂不支持此文件格式：{name}", { name: file.name }));
  const { format, extension } = kind;
  // PalmDOC and Mobipocket share the PRC extension but have different headers.
  const palmDoc = extension === 'prc' && await file.slice(60, 68).text() === 'TEXtREAd';
  if (palmDoc) return parseConvertedBook(file, format, extension, onProgress);

  switch (format) {
    case 'epub': return (await import('./epubParser')).parseEpubFile(file, onProgress);
    case 'pdf': {
      const { parsePdfFile } = await import('./pdfParser');
      return parsePdfFile(file, onProgress);
    }
    case 'md': return (await import('./markdownParser')).parseMarkdownFile(file);
    case 'txt': return (await import('./txtParser')).parseTxtFile(file);
    case 'mobi':
    case 'fb2': {
      const { parseFoliateBook } = await import('./documentBookParser');
      return parseFoliateBook(file, format);
    }
    case 'html':
    case 'rtf':
    case 'docx':
    case 'odt': {
      const { parseDocumentBook } = await import('./documentBookParser');
      return parseDocumentBook(file, format);
    }
    case 'cbz':
    case 'cbr':
    case 'cb7':
    case 'cbt': {
      const { parseComicBook } = await import('./imageBookParser');
      return parseComicBook(file, format, onProgress);
    }
    case 'djvu': {
      const { parseDjvuBook } = await import('./imageBookParser');
      return parseDjvuBook(file, onProgress);
    }
    default: return parseConvertedBook(file, format, extension, onProgress);
  }
}

async function parseConvertedBook(
  file: File,
  format: BookMeta['format'],
  extension: string,
  onProgress?: BookParseProgress,
): Promise<ParsedBookResult> {
  onProgress?.(translate("正在本地转换 {value1}…", { value1: extension.toUpperCase() }));
  const converted = await convertBookLocally(file, extension);
  const parsed = extension === 'doc'
    ? await (await import('./documentBookParser')).parseDocumentBook(converted, 'html')
    : await (await import('./epubParser')).parseEpubFile(converted, onProgress);
  // Calibre calls the extracted PDF tmp.pdf and can propagate that name as the book title.
  const title = format === 'azw4' && parsed.meta.title === 'tmp'
    ? parseTitleAndAuthorFromFilename(file.name).title
    : parsed.meta.title;
  return { ...parsed, meta: { ...parsed.meta, title, format, fileName: file.name, fileSize: file.size } };
}

/**
 * Create a clean local book/article directly from pasted article text or Markdown.
 */
export function createBookFromPastedArticle(
  rawTitle: string,
  rawAuthor: string,
  rawText: string
): ParsedBookResult {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) {
    throw new Error(translate("请粘贴文章正文内容"));
  }

  const lines = normalized.split('\n');
  const cleanTitle =
    rawTitle.trim() ||
    lines.find((l) => l.trim().length > 0)?.replace(/^#+\s*/, '').slice(0, 42) ||
    translate("未命名文章");
  const cleanAuthor = rawAuthor.trim() || '文章摘录';

  const blocks: BookBlock[] = [{ type: 'heading', level: 1, text: cleanTitle }];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      const level = Math.min(3, Math.max(2, hMatch[1].length)) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, text: hMatch[2].trim() });
      continue;
    }
    if (line.startsWith('>')) {
      const q = line.replace(/^>+\s*/, '').trim();
      if (q) blocks.push({ type: 'quote', text: q });
      continue;
    }
    if (/^[-*_]{3,}$/.test(line)) {
      blocks.push({ type: 'divider' });
      continue;
    }
    blocks.push({ type: 'paragraph', text: line });
  }

  const fileName = `${cleanTitle}.md`;
  const fileSize = new Blob([normalized]).size;
  const bookId = createBookId(fileName, fileSize);
  const charCount = blocks.reduce((sum, b) => sum + ('text' in b ? b.text.length : 0), 0);

  const chapter: ChapterData = {
    id: `${bookId}:0`,
    bookId,
    index: 0,
    title: cleanTitle,
    level: 0,
    charCount,
    blocks,
  };

  const firstPara = blocks.find((b) => b.type === 'paragraph');
  const meta: BookMeta = {
    id: bookId,
    title: cleanTitle,
    author: cleanAuthor,
    description: firstPara && 'text' in firstPara ? firstPara.text.slice(0, 140) : undefined,
    format: 'md',
    fileName,
    fileSize,
    coverTheme: pickCoverTheme(cleanTitle + cleanAuthor),
    totalChapters: 1,
    totalChars: charCount,
    toc: [{ index: 0, title: cleanTitle, level: 0, charCount }],
    group: '文章收藏',
    addedAt: Date.now(),
    progress: {
      chapterIndex: 0,
      blockIndex: 0,
      scrollRatio: 0,
      percent: 0,
    },
    readingSeconds: 0,
    finished: false,
  };

  return { meta, chapters: [chapter] };
}
