import { translate } from '../i18n';
import { convertBookLocally } from '../native/bookConversion';
import type { BookMeta, ParsedBookResult } from '../../types/book';
import { parseTitleAndAuthorFromFilename } from './coverGenerator';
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
    case 'video':
    case 'audio': {
      const { parseMediaBookFile } = await import('./mediaParser');
      return parseMediaBookFile(file, format, onProgress);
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
