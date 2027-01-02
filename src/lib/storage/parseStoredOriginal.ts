import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { isTauriApp } from '../native/tauriBridge';
import { parseBookFile } from '../parsers';
import type { BookParseProgress } from '../parsers/importProgress';
import type { BookMeta, ChapterData } from '../../types/book';
import { adoptParsedChapters } from './adoptParsedChapters';
import {
  getOriginalBookFile,
  getOriginalPdf,
  ORIGINAL_FILE_FORMATS,
  replaceBookChapters,
} from './db';

/**
 * Turn the original file already stored for this book into chapters.
 *
 * Sync delivers the file and the shelf record, and leaves the chapter table
 * empty until this device parses the file. Nothing is parsed when the file
 * is not here. The shelf record keeps its title, cover and reading position.
 */
export async function parseStoredOriginal(
  book: BookMeta,
  onProgress?: BookParseProgress,
): Promise<{ chapters: ChapterData[]; book?: BookMeta } | undefined> {
  const file = await readStoredOriginal(book);
  if (!file) return undefined;
  onProgress?.(translate('正在解析这本书…'), 0);
  const parsed = await parseBookFile(file, onProgress);
  const chapters = adoptParsedChapters(book.id, parsed.chapters);
  if (!chapters.length) return undefined;
  return replaceBookChapters(book.id, chapters);
}

function originalExtension(book: BookMeta): string | undefined {
  const fromAsset = book.originalAsset?.split('.').pop()?.toLowerCase();
  if (fromAsset && ORIGINAL_FILE_FORMATS.has(fromAsset)) return fromAsset;
  return ORIGINAL_FILE_FORMATS.has(book.format) ? book.format : undefined;
}

function fileName(book: BookMeta, ext: string): string {
  const current = book.fileName?.trim();
  if (current && current.toLowerCase().endsWith(`.${ext}`)) return current;
  const title = book.title?.trim() || 'book';
  return `${title}.${ext}`;
}

async function readStoredOriginal(book: BookMeta): Promise<File | undefined> {
  if (book.format === 'pdf') {
    const blob = await getOriginalPdf(book.id);
    if (!blob?.size) return undefined;
    return new File([blob], fileName(book, 'pdf'), { type: 'application/pdf' });
  }
  const ext = originalExtension(book);
  if (!ext) return undefined;
  if (!isTauriApp()) {
    const stored = await getOriginalBookFile(book.id);
    if (!stored?.blob.size || stored.ext !== ext) return undefined;
    return new File([stored.blob], fileName(book, stored.ext));
  }
  const bytes = await invoke<ArrayBuffer | number[]>('db_read_original_file', {
    bookId: book.id,
    ext,
  });
  const data = new Uint8Array(bytes);
  if (!data.byteLength) return undefined;
  return new File([data], fileName(book, ext));
}
