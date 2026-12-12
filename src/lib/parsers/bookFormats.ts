import formats from './book-formats.json';

export type BookFormat = keyof typeof formats;

export const BOOK_FORMATS = Object.keys(formats) as BookFormat[];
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

export function bookFileType(fileName: string) {
  const lower = fileName.toLowerCase();
  return extensions.find(({ extension }) => lower.endsWith(`.${extension}`));
}

export function isSupportedBookFile(fileName: string): boolean {
  return Boolean(bookFileType(fileName));
}
