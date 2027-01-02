import formats from './book-formats.json';
import { getRegisteredParserExtensions, getRegisteredParserFileType } from './parserRegistry';

export type BuiltinBookFormat = keyof typeof formats;
export type BookFormat = BuiltinBookFormat;

const BOOK_FORMATS = Object.keys(formats) as BuiltinBookFormat[];
export const COMIC_FORMATS = new Set<BookFormat>(['cbz', 'cbr', 'cb7', 'cbt']);
export const IMAGE_SPREAD_FORMATS = new Set<BookFormat>(['djvu', 'cbc', ...COMIC_FORMATS]);
export const MEDIA_FORMATS = new Set<BookFormat>(['video', 'audio']);
const CALIBRE_FORMATS = new Set<BookFormat>([
  'kfx', 'azw4', 'chm', 'htmlz', 'lit', 'lrf', 'pdb', 'pml', 'rb', 'snb', 'tcr', 'txtz', 'cbc',
]);

export function bookConversionTool(format: BookFormat): 'word' | 'calibre' | undefined {
  if (format === 'doc') return 'word';
  if (CALIBRE_FORMATS.has(format)) return 'calibre';
}

const extensions = BOOK_FORMATS.flatMap((format) =>
  formats[format].map((extension) => ({ extension, format }))
).sort((a, b) => b.extension.length - a.extension.length);

export const SUPPORTED_EXTENSIONS = extensions.map(({ extension }) => `.${extension}`);

/** Built-in extensions merged with any dynamically registered plugin parser extensions. */
export function getSupportedBookExtensions(): string[] {
  const merged = new Set<string>(SUPPORTED_EXTENSIONS);
  for (const ext of getRegisteredParserExtensions()) merged.add(ext);
  return [...merged];
}

export function bookFileType(fileName: string) {
  const registered = getRegisteredParserFileType(fileName);
  const lower = fileName.toLowerCase();
  const builtin = extensions.find(({ extension }) => lower.endsWith(`.${extension}`));
  if (registered && (!builtin || registered.extension.length >= builtin.extension.length)) {
    return registered;
  }
  return builtin;
}

export function isSupportedBookFile(fileName: string): boolean {
  return Boolean(bookFileType(fileName));
}
