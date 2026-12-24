import formats from './book-formats.json';
import { translate } from '../i18n';
import { convertBookLocally } from '../native/bookConversion';
import type { BookMeta, ParsedBookResult } from '../../types/book';
import { parseTitleAndAuthorFromFilename } from './coverGenerator';
import type { BookParseProgress } from './importProgress';
import { bookFileType } from './bookFormats';
import {
  registerBookParser,
  resolveBookParser,
} from './parserRegistry';

export { SUPPORTED_EXTENSIONS, getSupportedBookExtensions, isSupportedBookFile } from './bookFormats';
export {
  listRegisteredBookParsers,
  registerBookParser,
  resolveBookParser,
  type BookParserContribution,
} from './parserRegistry';

let builtinParsersRegistered = false;

/**
 * Lazily register all built-in book parsers into the extensible `parserRegistry`.
 * Custom/plugin parsers with higher `priority` or new extensions override or extend
 * these without modifying this module.
 */
export function ensureBuiltinBookParsersRegistered(): void {
  if (builtinParsersRegistered) return;
  builtinParsersRegistered = true;

  // PalmDOC and Mobipocket share the `.prc` extension; sniff the header at higher priority.
  registerBookParser({
    id: 'builtin.palmdoc',
    extensions: ['prc'],
    format: 'mobi',
    priority: 10,
    canParse: async (file) => (await file.slice(60, 68).text()) === 'TEXtREAd',
    parse: (file, { format, extension, onProgress }) =>
      parseConvertedBook(file, format, extension, onProgress),
  });

  registerBookParser({
    id: 'builtin.epub',
    extensions: formats.epub,
    format: 'epub',
    parse: async (file, { onProgress }) => (await import('./epubParser')).parseEpubFile(file, onProgress),
  });

  registerBookParser({
    id: 'builtin.pdf',
    extensions: formats.pdf,
    format: 'pdf',
    parse: async (file, { onProgress }) => {
      const { parsePdfFile } = await import('./pdfParser');
      return parsePdfFile(file, onProgress);
    },
  });

  registerBookParser({
    id: 'builtin.markdown',
    extensions: formats.md,
    format: 'md',
    parse: async (file) => (await import('./markdownParser')).parseMarkdownFile(file),
  });

  registerBookParser({
    id: 'builtin.txt',
    extensions: formats.txt,
    format: 'txt',
    parse: async (file) => (await import('./txtParser')).parseTxtFile(file),
  });

  for (const format of ['mobi', 'fb2'] as const) {
    registerBookParser({
      id: `builtin.${format}`,
      extensions: formats[format],
      format,
      parse: async (file) => {
        const { parseFoliateBook } = await import('./documentBookParser');
        return parseFoliateBook(file, format);
      },
    });
  }

  for (const format of ['html', 'rtf', 'docx', 'odt'] as const) {
    registerBookParser({
      id: `builtin.${format}`,
      extensions: formats[format],
      format,
      parse: async (file) => {
        const { parseDocumentBook } = await import('./documentBookParser');
        return parseDocumentBook(file, format);
      },
    });
  }

  for (const format of ['cbz', 'cbr', 'cb7', 'cbt'] as const) {
    registerBookParser({
      id: `builtin.${format}`,
      extensions: formats[format],
      format,
      parse: async (file, { onProgress }) => {
        const { parseComicBook } = await import('./imageBookParser');
        return parseComicBook(file, format, onProgress);
      },
    });
  }

  for (const format of ['video', 'audio'] as const) {
    registerBookParser({
      id: `builtin.${format}`,
      extensions: formats[format],
      format,
      parse: async (file, { onProgress }) => {
        const { parseMediaBookFile } = await import('./mediaParser');
        return parseMediaBookFile(file, format, onProgress);
      },
    });
  }

  registerBookParser({
    id: 'builtin.djvu',
    extensions: formats.djvu,
    format: 'djvu',
    parse: async (file, { onProgress }) => {
      const { parseDjvuBook } = await import('./imageBookParser');
      return parseDjvuBook(file, onProgress);
    },
  });
}

export async function parseBookFile(
  file: File,
  onProgress?: BookParseProgress,
): Promise<ParsedBookResult> {
  ensureBuiltinBookParsersRegistered();
  const resolved = await resolveBookParser(file);
  if (resolved) {
    return resolved.parser.parse(file, {
      format: resolved.format,
      extension: resolved.extension,
      onProgress,
    });
  }

  const kind = bookFileType(file.name);
  if (!kind) throw new Error(translate("暂不支持此文件格式：{name}", { name: file.name }));
  return parseConvertedBook(file, kind.format, kind.extension, onProgress);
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
