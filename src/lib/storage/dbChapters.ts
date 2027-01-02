import { invoke } from '@tauri-apps/api/core';
import type { BookMeta, ChapterData } from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { bookConversionTool } from '../parsers/bookFormats';
import { IMAGE_PAGE_WEIGHT } from '../parsers/importedBook';
import { comicImagesInChapter } from './comicPageLayout';
import {
  decodeNativeEntry,
  decodeNativeRows,
  openDB,
  registerDbVersionChangeListener,
  reqToPromise,
  STORES,
  type NativeJsonBytes,
  type NativeJsonRows,
} from './dbCore';

const CHAPTER_CACHE_MAX = 48;
const CHAPTER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const chapterCache = new Map<string, { chapter: ChapterData; size: number }>();
let chapterCacheBytes = 0;
const chapterRequests = new Map<string, Promise<ChapterData | undefined>>();
const fullChapterRequests = new Map<string, Promise<ChapterData[]>>();
let fullChaptersCache: { bookId: string; chapters: ChapterData[] } | null = null;
export type ComicPageBlocks = number[][];
const comicLayoutCache = new Map<string, Promise<ComicPageBlocks | undefined>>();

function estimatedChapterSize(chapter: ChapterData) {
  // Imported images are data URLs. Their encoded strings are often much larger
  // than the rest of the chapter, even before image decoding.
  let size = 128 + chapter.blocks.length * 128;
  for (const block of chapter.blocks) {
    if (block.type === 'image' || block.type === 'video') size += block.src.length * 2;
    else if (block.type === 'table') {
      size += block.headers.reduce((a, b) => a + b.length * 2, 0);
      size += block.rows.reduce((a, row) => a + row.reduce((x, c) => x + c.length * 2, 0), 0);
    }
    else if ('text' in block) size += block.text.length * 2;
  }
  return size;
}

function forgetChapter(key: string) {
  const entry = chapterCache.get(key);
  if (entry) {
    chapterCacheBytes -= entry.size;
    chapterCache.delete(key);
  }
}

function rememberChapter(bookId: string, chapter: ChapterData) {
  const key = `${bookId}:${chapter.index}`;
  const size = estimatedChapterSize(chapter);
  forgetChapter(key);
  if (size > CHAPTER_CACHE_MAX_BYTES) return;
  chapterCache.set(key, { chapter, size });
  chapterCacheBytes += size;
  while (chapterCache.size > CHAPTER_CACHE_MAX || chapterCacheBytes > CHAPTER_CACHE_MAX_BYTES) {
    const oldest = chapterCache.keys().next().value;
    if (oldest === undefined) break;
    forgetChapter(oldest);
  }
}

export function invalidateBookChapterCache(bookId?: string) {
  if (!bookId) {
    chapterCache.clear();
    chapterCacheBytes = 0;
    chapterRequests.clear();
    fullChapterRequests.clear();
    fullChaptersCache = null;
    comicLayoutCache.clear();
    return;
  }
  if (fullChaptersCache?.bookId === bookId) fullChaptersCache = null;
  comicLayoutCache.delete(bookId);
  fullChapterRequests.delete(bookId);
  const prefix = `${bookId}:`;
  for (const key of chapterCache.keys()) {
    if (key.startsWith(prefix)) forgetChapter(key);
  }
  for (const key of chapterRequests.keys()) {
    if (key.startsWith(prefix)) chapterRequests.delete(key);
  }
}

registerDbVersionChangeListener(() => invalidateBookChapterCache());

export function getCachedAllChaptersForBook(bookId: string): ChapterData[] | null {
  return fullChaptersCache?.bookId === bookId ? fullChaptersCache.chapters : null;
}

async function readIndexedComicPageBlocks(book: BookMeta): Promise<ComicPageBlocks | undefined> {
  const db = await openDB();
  const index = db.transaction(STORES.CHAPTERS, 'readonly').objectStore(STORES.CHAPTERS).index('bookId');
  return new Promise((resolve, reject) => {
    const request = index.openCursor(IDBKeyRange.only(book.id));
    const result: ComicPageBlocks = new Array(book.totalChapters);
    let chapters = 0;
    let pages = 0;
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(chapters === book.totalChapters && pages >= 2 ? result : undefined);
        return;
      }
      const chapter = cursor.value as ChapterData;
      const images = comicImagesInChapter(chapter, book.title);
      if (!images || !Number.isInteger(chapter.index) ||
          chapter.index < 0 || chapter.index >= book.totalChapters || result[chapter.index]) {
        resolve(undefined);
        return;
      }
      result[chapter.index] = images;
      chapters += 1;
      pages += images.length;
      cursor.continue();
    };
  });
}

export async function getComicPageBlocks(book: BookMeta): Promise<ComicPageBlocks | undefined> {
  // These formats can be either text ebooks or picture-only comics/scanned books. Skip the
  // storage scan for ordinary books using the already loaded contents metadata.
  if (book.format !== 'epub' && book.format !== 'mobi' && book.format !== 'fb2' &&
      book.format !== 'pdf' && bookConversionTool(book.format) !== 'calibre') return;
  if (book.totalChapters < 1 || book.toc.length !== book.totalChapters ||
    book.toc.some(chapter => chapter.charCount % IMAGE_PAGE_WEIGHT > 48)) return;

  const cached = comicLayoutCache.get(book.id);
  if (cached) return cached;
  const read = isTauriApp()
    ? invoke<ComicPageBlocks | null>('db_get_comic_page_blocks', {
      bookId: book.id, bookTitle: book.title, chapterCount: book.totalChapters,
    }).then(layout => layout ?? undefined)
    : readIndexedComicPageBlocks(book);
  const pending = read.catch(error => {
    if (comicLayoutCache.get(book.id) === pending) comicLayoutCache.delete(book.id);
    console.warn('Could not identify comic pages', error);
    return undefined;
  });
  comicLayoutCache.set(book.id, pending);
  if (comicLayoutCache.size > 8) {
    const oldest = comicLayoutCache.keys().next().value;
    if (oldest !== undefined) comicLayoutCache.delete(oldest);
  }
  return pending;
}

export async function getBookChapter(bookId: string, chapterIndex: number): Promise<ChapterData | undefined> {
  const cachedFull = getCachedAllChaptersForBook(bookId);
  if (cachedFull) {
    const found = cachedFull[chapterIndex]?.index === chapterIndex
      ? cachedFull[chapterIndex]
      : cachedFull.find(item => item.index === chapterIndex);
    if (found) return found;
  }
  const cacheKey = `${bookId}:${chapterIndex}`;
  const cached = chapterCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order.
    chapterCache.delete(cacheKey);
    chapterCache.set(cacheKey, cached);
    return cached.chapter;
  }

  const pending = chapterRequests.get(cacheKey);
  if (pending) return pending;
  const request = readBookChapter(bookId, chapterIndex, cacheKey).then(chapter => {
    if (chapter && chapterRequests.get(cacheKey) === request) rememberChapter(bookId, chapter);
    return chapter;
  }).finally(() => {
    if (chapterRequests.get(cacheKey) === request) chapterRequests.delete(cacheKey);
  });
  chapterRequests.set(cacheKey, request);
  return request;
}

async function readBookChapter(bookId: string, chapterIndex: number, cacheKey: string): Promise<ChapterData | undefined> {
  if (isTauriApp()) {
    const row = await invoke<NativeJsonBytes | string | null>('db_get_chapter', { bookId, chapterIndex });
    return decodeNativeEntry<ChapterData>(row);
  }
  const db = await openDB();
  const store = db.transaction(STORES.CHAPTERS, 'readonly').objectStore(STORES.CHAPTERS);
  const chapter = await reqToPromise<ChapterData | undefined>(store.get(cacheKey));
  if (chapter?.bookId === bookId && chapter.index === chapterIndex) {
    return chapter;
  }

  // Older chapter records may use a different primary key.
  return (await getAllChaptersForBook(bookId)).find(item => item.index === chapterIndex);
}

export async function getAllChaptersForBook(bookId: string): Promise<ChapterData[]> {
  const cached = getCachedAllChaptersForBook(bookId);
  if (cached) return cached;
  const pending = fullChapterRequests.get(bookId);
  if (pending) return pending;
  const request = readAllBookChapters(bookId).then(chapters => {
    if (fullChapterRequests.get(bookId) === request) {
      let size = 0;
      for (const chapter of chapters) {
        size += estimatedChapterSize(chapter);
        if (size > CHAPTER_CACHE_MAX_BYTES) return chapters;
      }
      fullChaptersCache = { bookId, chapters };
    }
    return chapters;
  }).finally(() => {
    if (fullChapterRequests.get(bookId) === request) fullChapterRequests.delete(bookId);
  });
  fullChapterRequests.set(bookId, request);
  return request;
}

export async function readChaptersForSearch(bookId: string): Promise<ChapterData[]> {
  const cached = getCachedAllChaptersForBook(bookId);
  if (cached) return cached;
  const pending = fullChapterRequests.get(bookId);
  if (pending) return pending;
  return readAllBookChapters(bookId);
}

async function readAllBookChapters(bookId: string): Promise<ChapterData[]> {
  if (isTauriApp()) {
    const raw = await invoke<NativeJsonRows>('db_get_chapters_for_book', { bookId });
    return decodeNativeRows<ChapterData>(raw).sort((a, b) => a.index - b.index);
  }
  const db = await openDB();
  const tx = db.transaction(STORES.CHAPTERS, 'readonly');
  const index = tx.objectStore(STORES.CHAPTERS).index('bookId');
  return (await reqToPromise<ChapterData[]>(index.getAll(IDBKeyRange.only(bookId))))
    .sort((a, b) => a.index - b.index);
}
