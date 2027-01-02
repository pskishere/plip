import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type {
  Annotation,
  BookMeta,
  BookMetaUpdate,
  Bookmark,
  ChapterData,
  CollectionMeta,
  ReaderSettings,
  TtsSettings,
} from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { hasLocalMediaCopy } from '../native/mediaArchive';
import { MEDIA_FORMATS } from '../parsers/bookFormats';
import {
  ORIGINAL_FILE_FORMATS,
  deleteBook,
  getAllAnnotations,
  getAllBookmarks,
  getAllBooks,
  getAllChaptersForBook,
  getAllCollections,
  getBookmarksForBook,
  getOriginalBookFile,
  getOriginalPdf,
  getReaderSettings,
  getStoredMediaFile,
  getTtsSettings,
  putStoredMediaFile,
  replaceBookChapters,
  saveAnnotation,
  saveBookWithChapters,
  saveBookmark,
  saveCollection,
  saveOriginalBookFile,
  saveOriginalPdf,
  saveReaderSettings,
  saveTtsSettings,
  updateBookMeta,
} from './db';
import {
  exportAllCustomFonts,
  restoreCustomFontsBatch,
  type CustomFontMeta,
  type CustomFontRecord,
} from '../reader/customFonts';

export const PLIP_BACKUP_FORMAT = 'plip-backup-v1' as const;

export interface PlipBackupManifest {
  format: typeof PLIP_BACKUP_FORMAT;
  version: 1;
  exportedAt: number;
  includeOriginals: boolean;
  includePrivate?: boolean;
  counts: {
    books: number;
    annotations: number;
    bookmarks: number;
    collections: number;
    customFonts: number;
    originals: number;
  };
}

export interface PlipBackupLibraryPayload {
  books: BookMeta[];
  collections: CollectionMeta[];
  annotations: Annotation[];
  bookmarks: Bookmark[];
  readerSettings: ReaderSettings;
  ttsSettings: TtsSettings;
}

export interface BackupProgress {
  stage: string;
  percent: number;
}

export interface BackupExportResult {
  blob: Blob;
  fileName: string;
  manifest: PlipBackupManifest;
  warnings?: string[];
  skippedBookIds?: string[];
}

export type BackupConflictStrategy = 'replace' | 'skip';

export interface BackupRestoreResult {
  booksRestored: number;
  booksSkipped?: number;
  skippedBookIds?: string[];
  warnings?: string[];
  errors?: string[];
  annotationsRestored: number;
  bookmarksRestored: number;
  collectionsRestored: number;
  fontsRestored: number;
  originalsRestored: number;
}

type BackupOriginalEntry = {
  bookId: string;
  ext: string;
  isPdf: boolean;
  isMedia?: boolean;
  bytes: Uint8Array;
};

interface ExistingBookSnapshot {
  meta: BookMeta;
  chapters: ChapterData[];
  pdf?: Blob;
  file?: { ext: string; blob: Blob };
  media?: Blob;
}

function sanitizePathSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function buildBackupFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `plip-backup-${stamp}.zip`;
}

function copyUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function validateChapterOwnershipAndShape(
  bookId: string,
  totalChapters: number,
  chapters: ChapterData[],
): { ok: true } | { ok: false; error: string } {
  const seenIds = new Set<string>();
  const seenIndices = new Set<number>();
  for (const ch of chapters) {
    if (!ch || typeof ch !== 'object') {
      return { ok: false, error: `INVALID_CHAPTER_RECORD:${bookId}` };
    }
    if (typeof ch.id !== 'string' || ch.id.trim().length === 0) {
      return { ok: false, error: `INVALID_CHAPTER_ID:${bookId}` };
    }
    if (ch.bookId !== bookId) {
      return { ok: false, error: `CHAPTER_BOOK_ID_MISMATCH:${bookId}` };
    }
    if (typeof ch.index !== 'number' || !Number.isInteger(ch.index) || ch.index < 0) {
      return { ok: false, error: `INVALID_CHAPTER_INDEX:${bookId}` };
    }
    if (!Array.isArray(ch.blocks)) {
      return { ok: false, error: `INVALID_CHAPTER_BLOCKS:${bookId}` };
    }
    if (seenIds.has(ch.id)) {
      return { ok: false, error: `DUPLICATE_CHAPTER_ID:${bookId}:${ch.id}` };
    }
    if (seenIndices.has(ch.index)) {
      return { ok: false, error: `DUPLICATE_CHAPTER_INDEX:${bookId}:${ch.index}` };
    }
    seenIds.add(ch.id);
    seenIndices.add(ch.index);
  }
  if (chapters.length > 0 && chapters.length === totalChapters) {
    for (const index of seenIndices) {
      if (index >= totalChapters) {
        return { ok: false, error: `CHAPTER_INDEX_OUT_OF_RANGE:${bookId}:${index}/${totalChapters}` };
      }
    }
  }
  return { ok: true };
}

function isOriginalOnlyUnparsedBook(book: Pick<BookMeta, 'format' | 'originalAsset'>, chapterCount: number): boolean {
  return chapterCount === 0 && Boolean(book.originalAsset || book.format === 'pdf');
}

function validateBookForExport(
  book: BookMeta,
  chapters: ChapterData[],
): { ok: true } | { ok: false; error: string } {
  if (!book || typeof book.id !== 'string' || book.id.trim().length === 0) {
    return { ok: false, error: 'INVALID_BOOK_META' };
  }
  if (typeof book.totalChapters !== 'number' || !Number.isInteger(book.totalChapters) || book.totalChapters < 0) {
    return { ok: false, error: `INVALID_BOOK_TOTAL_CHAPTERS:${book.id}` };
  }
  const shape = validateChapterOwnershipAndShape(book.id, book.totalChapters, chapters);
  if (!shape.ok) return shape;

  // Match the readIndexedLibrary contract so broken local stores never silently
  // export an incomplete 0-chapter archive.
  if (book.totalChapters !== chapters.length && !isOriginalOnlyUnparsedBook(book, chapters.length)) {
    return {
      ok: false,
      error: `INCOMPLETE_BOOK_CHAPTERS:${book.id}:${chapters.length}/${book.totalChapters}`,
    };
  }
  return { ok: true };
}

function checkExportableRequiredResources(
  book: BookMeta,
  chapters: ChapterData[],
  bookOriginals: BackupOriginalEntry[],
): { ok: true } | { ok: false; warning: string } {
  if (chapters.length > 0) {
    return { ok: true };
  }

  const pdfOrig = bookOriginals.find((item) => item.isPdf && item.bytes.byteLength > 0);
  const fileOrig = bookOriginals.find(
    (item) => !item.isPdf && !item.isMedia && item.bytes.byteLength > 0 && ORIGINAL_FILE_FORMATS.has(item.ext),
  );

  if (book.format === 'pdf') {
    if (pdfOrig) return { ok: true };
    return { ok: false, warning: `MISSING_REQUIRED_ORIGINAL:${book.id}` };
  }
  if (book.originalAsset) {
    if (fileOrig) return { ok: true };
    return { ok: false, warning: `MISSING_REQUIRED_ORIGINAL:${book.id}` };
  }
  if (book.totalChapters === 0 && !pdfOrig && !fileOrig && !MEDIA_FORMATS.has(book.format)) {
    return { ok: false, warning: `EMPTY_BOOK_CHAPTERS:${book.id}` };
  }
  return { ok: true };
}

function isLocalMediaBook(book: BookMeta): boolean {
  if (!MEDIA_FORMATS.has(book.format)) return false;
  return !book.youtubeVideoId && !book.mediaStreamUrl && !book.mediaEmbedUrl;
}

function mediaExtForBook(book: BookMeta, blob: Blob): string {
  const fileName = book.fileName || '';
  const dot = fileName.lastIndexOf('.');
  if (dot > 0 && dot < fileName.length - 1) {
    const ext = fileName.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    if (ext.length > 0 && ext.length <= 10) return ext;
  }
  const mime = (blob.type || '').toLowerCase();
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('quicktime')) return 'mov';
  if (mime.includes('matroska')) return 'mkv';
  if (mime.includes('mpeg')) return 'mp3';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mp4') || mime.includes('m4a')) return book.format === 'audio' ? 'm4a' : 'mp4';
  return book.format === 'audio' ? 'mp3' : 'mp4';
}

function mediaMimeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mov':
      return 'video/quicktime';
    case 'mkv':
      return 'video/x-matroska';
    case 'avi':
      return 'video/x-msvideo';
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
    case 'aac':
      return 'audio/mp4';
    case 'wav':
      return 'audio/wav';
    case 'flac':
      return 'audio/flac';
    case 'ogg':
    case 'opus':
      return 'audio/ogg';
    default:
      return 'application/octet-stream';
  }
}

function validateBookForRestore(
  book: BookMeta,
  chapters: ChapterData[] | undefined,
  bookOriginals: BackupOriginalEntry[],
  isCorruptChapterEntry: boolean,
  chapterOwnerById?: ReadonlyMap<string, string>,
): { ok: true; chapters: ChapterData[] } | { ok: false; error: string } {
  if (!book || typeof book !== 'object' || typeof book.id !== 'string' || book.id.trim().length === 0) {
    return { ok: false, error: 'INVALID_BOOK_META' };
  }
  if (typeof book.format !== 'string' || book.format.trim().length === 0) {
    return { ok: false, error: `INVALID_BOOK_FORMAT:${book.id}` };
  }
  if (typeof book.totalChapters !== 'number' || !Number.isInteger(book.totalChapters) || book.totalChapters < 0) {
    return { ok: false, error: `INVALID_BOOK_TOTAL_CHAPTERS:${book.id}` };
  }
  if (isCorruptChapterEntry) {
    return { ok: false, error: `CORRUPT_CHAPTER_ARCHIVE:${book.id}` };
  }

  const chapterList = chapters ?? [];
  const shape = validateChapterOwnershipAndShape(book.id, book.totalChapters, chapterList);
  if (!shape.ok) return shape;

  if (chapterOwnerById) {
    for (const ch of chapterList) {
      const existingOwner = chapterOwnerById.get(ch.id);
      if (existingOwner && existingOwner !== book.id) {
        return {
          ok: false,
          error: `CHAPTER_ID_CONFLICT:${book.id}:${ch.id}:${existingOwner}`,
        };
      }
    }
  }

  const pdfOrig = bookOriginals.find((item) => item.isPdf && item.bytes.byteLength > 0);
  const fileOrig = bookOriginals.find(
    (item) => !item.isPdf && !item.isMedia && item.bytes.byteLength > 0 && ORIGINAL_FILE_FORMATS.has(item.ext),
  );

  if (book.totalChapters === 0) {
    if (chapterList.length !== 0) {
      return { ok: false, error: `CHAPTER_COUNT_MISMATCH:${book.id}:${chapterList.length}/0` };
    }
    if (book.format === 'pdf' && !pdfOrig) {
      return { ok: false, error: `MISSING_REQUIRED_ORIGINAL:${book.id}` };
    }
    if (book.originalAsset && !(book.format === 'pdf' ? pdfOrig : fileOrig)) {
      return { ok: false, error: `MISSING_REQUIRED_ORIGINAL:${book.id}` };
    }
    if (!pdfOrig && !fileOrig && !MEDIA_FORMATS.has(book.format)) {
      return { ok: false, error: `EMPTY_BOOK_CHAPTERS:${book.id}` };
    }
    return { ok: true, chapters: chapterList };
  }

  if (chapterList.length === book.totalChapters) {
    return { ok: true, chapters: chapterList };
  }

  // Only legitimately original-only unparsed books (PDF or originalAsset) carrying
  // their required original binary may be restored with 0 chapters.
  if (chapterList.length === 0) {
    if (book.format === 'pdf') {
      if (pdfOrig) return { ok: true, chapters: chapterList };
      return { ok: false, error: `MISSING_REQUIRED_ORIGINAL:${book.id}` };
    }
    if (book.originalAsset) {
      if (fileOrig) return { ok: true, chapters: chapterList };
      return { ok: false, error: `MISSING_REQUIRED_ORIGINAL:${book.id}` };
    }
    return { ok: false, error: `INCOMPLETE_BOOK_CHAPTERS:${book.id}:0/${book.totalChapters}` };
  }

  return {
    ok: false,
    error: `CHAPTER_COUNT_MISMATCH:${book.id}:${chapterList.length}/${book.totalChapters}`,
  };
}

function bookMetaToUpdatePatch(book: BookMeta): BookMetaUpdate {
  return {
    title: book.title,
    author: book.author,
    description: book.description,
    publisher: book.publisher,
    language: book.language,
    group: book.group,
    coverTheme: book.coverTheme,
    pinned: book.pinned,
    isPrivate: book.isPrivate,
    lastReadAt: book.lastReadAt,
    finished: book.finished,
    totalChapters: book.totalChapters,
    totalChars: book.totalChars,
    toc: book.toc,
    downloadedVideo: book.downloadedVideo,
    youtubeRestricted: book.youtubeRestricted,
    mediaEmbedUrl: book.mediaEmbedUrl,
    mediaDownloadRequired: book.mediaDownloadRequired,
    collectionIds: book.collectionIds,
    coverDataUrl: book.coverDataUrl ?? null,
    progress: {
      chapterIndex: book.progress.chapterIndex,
      blockIndex: book.progress.blockIndex,
      scrollRatio: book.progress.scrollRatio,
      pageIndex: book.progress.pageIndex ?? null,
      comicPageOffset: book.progress.comicPageOffset,
      percent: book.progress.percent,
      pdfLayout: book.progress.pdfLayout,
      pdfSourcePage: book.progress.pdfSourcePage,
    },
  };
}

function makeBackupFile(bytes: Uint8Array, name: string, type: string): File {
  return new File([copyUint8Array(bytes)], name, { type });
}

function makeBackupBlob(bytes: Uint8Array, type: string): Blob {
  return new Blob([copyUint8Array(bytes)], { type });
}

async function writeRestoredBook(
  book: BookMeta,
  chapters: ChapterData[],
  bookOriginals: BackupOriginalEntry[],
  isExistingBook: boolean,
): Promise<number> {
  const pdfOrig = bookOriginals.find((item) => item.isPdf && item.bytes.byteLength > 0);
  const mediaOrig = bookOriginals.find((item) => item.isMedia && item.bytes.byteLength > 0);
  const nonPdfOrigs = bookOriginals.filter(
    (item) => !item.isPdf && !item.isMedia && item.bytes.byteLength > 0 && ORIGINAL_FILE_FORMATS.has(item.ext),
  );
  const matchedFormatOrig =
    book.format !== 'pdf' && ORIGINAL_FILE_FORMATS.has(book.format)
      ? nonPdfOrigs.find((item) => item.ext === book.format)
      : undefined;

  let writtenOriginals = 0;

  if (isTauriApp() && isExistingBook) {
    if (chapters.length > 0) {
      await replaceBookChapters(book.id, chapters);
    } else if (book.totalChapters > 0 && !isOriginalOnlyUnparsedBook(book, 0)) {
      throw new Error(`INCOMPLETE_BOOK_CHAPTERS:${book.id}`);
    }
    await updateBookMeta(book.id, bookMetaToUpdatePatch(book));
    if (pdfOrig) {
      await saveOriginalPdf(book.id, makeBackupBlob(pdfOrig.bytes, 'application/pdf'));
      writtenOriginals += 1;
    }
    for (const orig of nonPdfOrigs) {
      await saveOriginalBookFile(book.id, orig.ext, makeBackupBlob(orig.bytes, 'application/octet-stream'));
      writtenOriginals += 1;
    }
    return writtenOriginals;
  }

  let primarySource: File | undefined;
  let primaryWasPdf = false;
  let primaryNonPdfOrig: BackupOriginalEntry | undefined;

  if (book.format === 'pdf' && pdfOrig) {
    primarySource = makeBackupFile(pdfOrig.bytes, book.fileName || `${book.id}.pdf`, 'application/pdf');
    primaryWasPdf = true;
  } else if (matchedFormatOrig) {
    primarySource = makeBackupFile(
      matchedFormatOrig.bytes,
      book.fileName || `${book.id}.${matchedFormatOrig.ext}`,
      'application/octet-stream',
    );
    primaryNonPdfOrig = matchedFormatOrig;
  }

  await saveBookWithChapters(book, chapters, primarySource);
  if (primaryWasPdf || primaryNonPdfOrig) {
    writtenOriginals += 1;
  }

  if (pdfOrig && !primaryWasPdf) {
    await saveOriginalPdf(book.id, makeBackupBlob(pdfOrig.bytes, 'application/pdf'));
    writtenOriginals += 1;
  }
  for (const orig of nonPdfOrigs) {
    if (orig === primaryNonPdfOrig) continue;
    await saveOriginalBookFile(book.id, orig.ext, makeBackupBlob(orig.bytes, 'application/octet-stream'));
    writtenOriginals += 1;
  }
  if (mediaOrig && !isTauriApp()) {
    await putStoredMediaFile(book.id, makeBackupBlob(mediaOrig.bytes, mediaMimeFromExt(mediaOrig.ext)));
    writtenOriginals += 1;
  }

  return writtenOriginals;
}

async function verifyPersistedBook(
  book: BookMeta,
  expectedChapters: ChapterData[],
  bookOriginals: BackupOriginalEntry[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  const persistedBooks = await getAllBooks();
  const persistedMeta = persistedBooks.find((item) => item.id === book.id);
  if (!persistedMeta) {
    return { ok: false, error: `PERSISTED_BOOK_MISSING:${book.id}` };
  }
  if (book.isPrivate === true && persistedMeta.isPrivate !== true) {
    return { ok: false, error: `PERSISTED_PRIVACY_MISMATCH:${book.id}` };
  }

  const persistedChapters = await getAllChaptersForBook(book.id);
  if (persistedChapters.length !== expectedChapters.length) {
    return {
      ok: false,
      error: `PERSISTED_CHAPTER_COUNT_MISMATCH:${book.id}:${persistedChapters.length}/${expectedChapters.length}`,
    };
  }

  const shape = validateChapterOwnershipAndShape(book.id, persistedMeta.totalChapters, persistedChapters);
  if (!shape.ok) return shape;

  const isOriginalOnly = isOriginalOnlyUnparsedBook(persistedMeta, persistedChapters.length);
  if (persistedMeta.totalChapters !== persistedChapters.length && !isOriginalOnly) {
    return {
      ok: false,
      error: `PERSISTED_BOOK_INCOMPLETE:${book.id}:${persistedChapters.length}/${persistedMeta.totalChapters}`,
    };
  }

  if (persistedChapters.length > 0 && !persistedChapters.some((ch) => ch.index === 0)) {
    return { ok: false, error: `PERSISTED_CHAPTER_ZERO_MISSING:${book.id}` };
  }

  const expectedPdf = bookOriginals.find((item) => item.isPdf && item.bytes.byteLength > 0);
  if (expectedPdf || (isOriginalOnly && persistedMeta.format === 'pdf')) {
    const persistedPdf = await getOriginalPdf(book.id);
    if (!persistedPdf || persistedPdf.size === 0) {
      return { ok: false, error: `PERSISTED_ORIGINAL_PDF_MISSING:${book.id}` };
    }
  }

  const expectedNonPdf = bookOriginals.find(
    (item) => !item.isPdf && !item.isMedia && item.bytes.byteLength > 0 && ORIGINAL_FILE_FORMATS.has(item.ext),
  );
  if (expectedNonPdf || (isOriginalOnly && persistedMeta.format !== 'pdf')) {
    const persistedOrig = await getOriginalBookFile(book.id);
    if (!persistedOrig?.blob || persistedOrig.blob.size === 0) {
      return { ok: false, error: `PERSISTED_ORIGINAL_FILE_MISSING:${book.id}` };
    }
  }

  const expectedMedia = bookOriginals.find((item) => item.isMedia && item.bytes.byteLength > 0);
  if (!isTauriApp() && expectedMedia) {
    const persistedMedia = await getStoredMediaFile(book.id);
    if (!persistedMedia || persistedMedia.size === 0) {
      return { ok: false, error: `PERSISTED_MEDIA_FILE_MISSING:${book.id}` };
    }
  }

  return { ok: true };
}

async function rollbackBookWrite(bookId: string, snapshot: ExistingBookSnapshot | null): Promise<void> {
  if (!snapshot) {
    await deleteBook(bookId).catch(() => {});
    return;
  }

  try {
    // Check if the database still holds the untouched snapshot (e.g., an atomic
    // IndexedDB transaction aborted before commit). If so, no rewrite is needed.
    const [currentBooks, currentChapters] = await Promise.all([
      getAllBooks(),
      getAllChaptersForBook(bookId),
    ]);
    const currentMeta = currentBooks.find((item) => item.id === bookId);
    const metaUnchanged = currentMeta && JSON.stringify(currentMeta) === JSON.stringify(snapshot.meta);
    const chaptersUnchanged =
      currentChapters.length === snapshot.chapters.length
      && JSON.stringify(currentChapters) === JSON.stringify(snapshot.chapters);

    if (!metaUnchanged || !chaptersUnchanged) {
      if (isTauriApp()) {
        if (snapshot.chapters.length > 0) {
          await replaceBookChapters(bookId, snapshot.chapters);
        }
        await updateBookMeta(bookId, bookMetaToUpdatePatch(snapshot.meta));
      } else {
        const pdfSource =
          snapshot.meta.format === 'pdf' && snapshot.pdf
            ? new File([snapshot.pdf], snapshot.meta.fileName || `${bookId}.pdf`, { type: 'application/pdf' })
            : undefined;
        await saveBookWithChapters(snapshot.meta, snapshot.chapters, pdfSource);
      }
    }

    if (snapshot.pdf) {
      await saveOriginalPdf(bookId, snapshot.pdf);
    }
    if (snapshot.file) {
      await saveOriginalBookFile(bookId, snapshot.file.ext, snapshot.file.blob);
    }
    if (snapshot.media && !isTauriApp()) {
      await putStoredMediaFile(bookId, snapshot.media);
    }
  } catch {
    // Preserve caller error reporting even if rollback hits a secondary storage error.
  }
}

export function packLibraryBackupZip(input: {
  manifest: PlipBackupManifest;
  library: PlipBackupLibraryPayload;
  chaptersByBookId: Record<string, ChapterData[]>;
  originals?: BackupOriginalEntry[];
  fonts?: CustomFontRecord[];
}): Uint8Array {
  const files: Zippable = {};
  files['manifest.json'] = [strToU8(JSON.stringify(input.manifest, null, 2)), { level: 6 }];
  files['library.json'] = [strToU8(JSON.stringify(input.library)), { level: 6 }];

  for (const [bookId, chapters] of Object.entries(input.chaptersByBookId)) {
    const safeId = sanitizePathSegment(bookId);
    files[`chapters/${safeId}.json`] = [strToU8(JSON.stringify({ bookId, chapters })), { level: 6 }];
  }

  for (const orig of input.originals ?? []) {
    const safeId = sanitizePathSegment(orig.bookId);
    const safeExt = orig.ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || (orig.isPdf ? 'pdf' : 'bin');
    const prefix = orig.isMedia ? 'media' : (orig.isPdf ? 'original-pdfs' : 'originals');
    // Store original binary books/PDFs/media uncompressed inside the zip to stay fast and memory-friendly.
    files[`${prefix}/${safeId}.${safeExt}`] = [orig.bytes, { level: 0 }];
  }

  for (const font of input.fonts ?? []) {
    const safeId = sanitizePathSegment(font.id);
    const meta: CustomFontMeta = {
      id: font.id,
      name: font.name,
      fileName: font.fileName,
      family: font.family,
      size: font.size,
      addedAt: font.addedAt,
    };
    files[`fonts/${safeId}.meta.json`] = [strToU8(JSON.stringify(meta)), { level: 6 }];
    files[`fonts/${safeId}.bin`] = [new Uint8Array(font.data), { level: 0 }];
  }

  return zipSync(files);
}

export function unpackLibraryBackupZip(zipBytes: Uint8Array): {
  manifest: PlipBackupManifest;
  library: PlipBackupLibraryPayload;
  chaptersByBookId: Map<string, ChapterData[]>;
  corruptChapterBookIds: Set<string>;
  originals: BackupOriginalEntry[];
  fonts: CustomFontRecord[];
} {
  const entries = unzipSync(zipBytes);
  const manifestRaw = entries['manifest.json'];
  const libraryRaw = entries['library.json'];
  if (!manifestRaw || !libraryRaw) {
    throw new Error('INVALID_BACKUP_ARCHIVE');
  }
  let manifest: PlipBackupManifest;
  let library: PlipBackupLibraryPayload;
  try {
    manifest = JSON.parse(strFromU8(manifestRaw)) as PlipBackupManifest;
  } catch {
    throw new Error('INVALID_BACKUP_ARCHIVE');
  }
  if (manifest?.format !== PLIP_BACKUP_FORMAT || manifest.version !== 1) {
    throw new Error('UNSUPPORTED_BACKUP_VERSION');
  }
  try {
    library = JSON.parse(strFromU8(libraryRaw)) as PlipBackupLibraryPayload;
  } catch {
    throw new Error('INVALID_BACKUP_ARCHIVE');
  }
  if (!library || !Array.isArray(library.books)) {
    throw new Error('INVALID_BACKUP_ARCHIVE');
  }

  const bookIdBySafe = new Map<string, string>();
  for (const book of library.books) {
    if (book && typeof book.id === 'string' && book.id.length > 0) {
      bookIdBySafe.set(sanitizePathSegment(book.id), book.id);
    }
  }

  const chaptersByBookId = new Map<string, ChapterData[]>();
  const corruptChapterBookIds = new Set<string>();
  const originals: BackupOriginalEntry[] = [];
  const fontMetaBySafe = new Map<string, CustomFontMeta>();
  const fontBinBySafe = new Map<string, Uint8Array>();

  for (const [path, bytes] of Object.entries(entries)) {
    if (path.startsWith('chapters/') && path.endsWith('.json')) {
      const safeId = path.slice('chapters/'.length, -'.json'.length);
      const expectedBookId = bookIdBySafe.get(safeId);
      try {
        const parsed = JSON.parse(strFromU8(bytes)) as { bookId?: string; chapters?: ChapterData[] };
        if (
          parsed
          && typeof parsed.bookId === 'string'
          && parsed.bookId.length > 0
          && Array.isArray(parsed.chapters)
          && sanitizePathSegment(parsed.bookId) === safeId
        ) {
          chaptersByBookId.set(parsed.bookId, parsed.chapters);
        } else if (expectedBookId) {
          corruptChapterBookIds.add(expectedBookId);
        }
      } catch {
        if (expectedBookId) corruptChapterBookIds.add(expectedBookId);
      }
      continue;
    }
    if (path.startsWith('original-pdfs/') || path.startsWith('originals/') || path.startsWith('media/')) {
      const isPdf = path.startsWith('original-pdfs/');
      const isMedia = path.startsWith('media/');
      const filePart = path.slice(path.indexOf('/') + 1);
      const dot = filePart.lastIndexOf('.');
      const safeId = dot > 0 ? filePart.slice(0, dot) : filePart;
      const ext = (dot > 0 ? filePart.slice(dot + 1) : (isPdf ? 'pdf' : 'bin')).toLowerCase();
      const bookId = bookIdBySafe.get(safeId) ?? safeId;
      originals.push({ bookId, ext, isPdf, ...(isMedia ? { isMedia: true } : {}), bytes });
      continue;
    }
    if (path.startsWith('fonts/') && path.endsWith('.meta.json')) {
      const safeId = path.slice('fonts/'.length, -'.meta.json'.length);
      try {
        fontMetaBySafe.set(safeId, JSON.parse(strFromU8(bytes)) as CustomFontMeta);
      } catch {
        // ignore
      }
      continue;
    }
    if (path.startsWith('fonts/') && path.endsWith('.bin')) {
      const safeId = path.slice('fonts/'.length, -'.bin'.length);
      fontBinBySafe.set(safeId, bytes);
    }
  }

  const fonts: CustomFontRecord[] = [];
  for (const [safeId, meta] of fontMetaBySafe.entries()) {
    const bin = fontBinBySafe.get(safeId);
    if (!bin || bin.byteLength === 0) continue;
    const copy = copyUint8Array(bin);
    fonts.push({ ...meta, data: copy.buffer });
  }

  return { manifest, library, chaptersByBookId, corruptChapterBookIds, originals, fonts };
}

export async function exportLibraryBackup(options?: {
  includeOriginals?: boolean;
  includePrivate?: boolean;
  authorizePrivate?: () => Promise<boolean>;
  onProgress?: (progress: BackupProgress) => void;
}): Promise<BackupExportResult> {
  const includeOriginals = options?.includeOriginals !== false;
  const includePrivate = options?.includePrivate === true;
  const report = (stage: string, percent: number) => options?.onProgress?.({ stage, percent });

  if (includePrivate && options?.authorizePrivate) {
    const authorized = await options.authorizePrivate();
    if (!authorized) {
      throw new Error('PRIVATE_BACKUP_AUTH_CANCELLED');
    }
  }

  report('reading', 8);
  const [allBooks, allCollections, allAnnotations, readerSettings, ttsSettings, fonts] = await Promise.all([
    getAllBooks(),
    getAllCollections(),
    getAllAnnotations(),
    getReaderSettings(),
    getTtsSettings(),
    exportAllCustomFonts().catch(() => [] as CustomFontRecord[]),
  ]);

  const candidateBooks = includePrivate
    ? allBooks
    : allBooks.filter((book) => !book.isPrivate);

  const exportedBooks: BookMeta[] = [];
  const exportedBookIds = new Set<string>();
  const skippedBookIds: string[] = [];
  const bookmarks: Bookmark[] = [];
  const chaptersByBookId: Record<string, ChapterData[]> = {};
  const originals: BackupOriginalEntry[] = [];
  const exportWarnings: string[] = [];

  for (let i = 0; i < candidateBooks.length; i++) {
    const book = candidateBooks[i];
    const pct = 15 + Math.round(((i + 1) / Math.max(1, candidateBooks.length)) * 65);
    report('packing', pct);

    // Never swallow chapter/bookmark read errors into empty arrays.
    const [bookChapters, bookBookmarks] = await Promise.all([
      getAllChaptersForBook(book.id),
      getBookmarksForBook(book.id),
    ]);

    const validation = validateBookForExport(book, bookChapters);
    if (!validation.ok) {
      throw new Error(validation.error);
    }

    const bookOriginals: BackupOriginalEntry[] = [];
    const bookWarnings: string[] = [];

    if (MEDIA_FORMATS.has(book.format)) {
      if (includeOriginals) {
        if (!isTauriApp()) {
          const mediaBlob = await getStoredMediaFile(book.id);
          if (mediaBlob && mediaBlob.size > 0) {
            bookOriginals.push({
              bookId: book.id,
              ext: mediaExtForBook(book, mediaBlob),
              isPdf: false,
              isMedia: true,
              bytes: new Uint8Array(await mediaBlob.arrayBuffer()),
            });
          } else if (isLocalMediaBook(book)) {
            bookWarnings.push(`MEDIA_FILE_MISSING:${book.id}`);
          }
        } else if (isLocalMediaBook(book)) {
          bookWarnings.push(`MEDIA_FILE_MISSING:${book.id}`);
        }
      } else if (isLocalMediaBook(book)) {
        bookWarnings.push(`MEDIA_FILE_OMITTED:${book.id}`);
      }
    } else if (includeOriginals) {
      if (book.format === 'pdf') {
        const pdfBlob = await getOriginalPdf(book.id);
        if (pdfBlob && pdfBlob.size > 0) {
          bookOriginals.push({
            bookId: book.id,
            ext: 'pdf',
            isPdf: true,
            bytes: new Uint8Array(await pdfBlob.arrayBuffer()),
          });
        }
      } else {
        const orig = await getOriginalBookFile(book.id);
        if (orig?.blob && orig.blob.size > 0) {
          const ext = (orig.ext || book.format).toLowerCase();
          if (ext === 'pdf') {
            bookOriginals.push({
              bookId: book.id,
              ext: 'pdf',
              isPdf: true,
              bytes: new Uint8Array(await orig.blob.arrayBuffer()),
            });
          } else if (ORIGINAL_FILE_FORMATS.has(ext)) {
            bookOriginals.push({
              bookId: book.id,
              ext,
              isPdf: false,
              bytes: new Uint8Array(await orig.blob.arrayBuffer()),
            });
          }
        }
      }
    }

    const resourceCheck = checkExportableRequiredResources(book, bookChapters, bookOriginals);
    if (!resourceCheck.ok) {
      skippedBookIds.push(book.id);
      exportWarnings.push(resourceCheck.warning);
      continue;
    }

    exportedBooks.push(book);
    exportedBookIds.add(book.id);
    if (bookChapters.length > 0) chaptersByBookId[book.id] = bookChapters;
    for (const bm of bookBookmarks) {
      if (bm.bookId === book.id) bookmarks.push(bm);
    }
    originals.push(...bookOriginals);
    exportWarnings.push(...bookWarnings);
  }

  const annotations = allAnnotations.filter((anno) => exportedBookIds.has(anno.bookId));
  const collections: CollectionMeta[] = allCollections.map((collection) => {
    const withBookIds = collection as CollectionMeta & { bookIds?: unknown };
    if (!Array.isArray(withBookIds.bookIds)) return collection;
    return {
      ...collection,
      bookIds: withBookIds.bookIds.filter(
        (id): id is string => typeof id === 'string' && exportedBookIds.has(id),
      ),
    } as CollectionMeta;
  });

  report('compressing', 88);
  const manifest: PlipBackupManifest = {
    format: PLIP_BACKUP_FORMAT,
    version: 1,
    exportedAt: Date.now(),
    includeOriginals,
    includePrivate,
    counts: {
      books: exportedBooks.length,
      annotations: annotations.length,
      bookmarks: bookmarks.length,
      collections: collections.length,
      customFonts: fonts.length,
      originals: originals.length,
    },
  };

  const zipBytes = packLibraryBackupZip({
    manifest,
    library: {
      books: exportedBooks,
      collections,
      annotations,
      bookmarks,
      readerSettings,
      ttsSettings,
    },
    chaptersByBookId,
    originals,
    fonts,
  });

  report('done', 100);
  const exactCopy = copyUint8Array(zipBytes);
  return {
    blob: new Blob([exactCopy], { type: 'application/zip' }),
    fileName: buildBackupFileName(),
    manifest,
    warnings: exportWarnings,
    skippedBookIds,
  };
}

export async function restoreLibraryBackup(
  input: File | Uint8Array,
  options?: {
    conflictStrategy?: BackupConflictStrategy;
    allowDowngradePrivate?: boolean;
    onProgress?: (progress: BackupProgress) => void;
  },
): Promise<BackupRestoreResult> {
  const report = (stage: string, percent: number) => options?.onProgress?.({ stage, percent });
  const conflictStrategy: BackupConflictStrategy = options?.conflictStrategy ?? 'replace';
  const allowDowngradePrivate = options?.allowDowngradePrivate === true;

  report('reading', 10);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(await input.arrayBuffer());
  const { manifest, library, chaptersByBookId, corruptChapterBookIds, originals, fonts } =
    unpackLibraryBackupZip(bytes);

  const warnings: string[] = [];
  const errors: string[] = [];
  const skippedBookIds: string[] = [];
  const skippedBookIdsSet = new Set<string>();

  if (
    manifest.counts
    && typeof manifest.counts.books === 'number'
    && manifest.counts.books !== library.books.length
  ) {
    warnings.push(`MANIFEST_BOOK_COUNT_MISMATCH:${library.books.length}/${manifest.counts.books}`);
  }

  const originalsByBookId = new Map<string, BackupOriginalEntry[]>();
  for (const item of originals) {
    const list = originalsByBookId.get(item.bookId);
    if (list) list.push(item);
    else originalsByBookId.set(item.bookId, [item]);
  }

  const existingBooks = await getAllBooks();
  const existingBooksById = new Map<string, BookMeta>(existingBooks.map((book) => [book.id, book]));

  // Track chapter ID ownership across existing local books and newly restored
  // books in this archive so a colliding chapter ID in book B can never clobber book A.
  const chapterOwnerById = new Map<string, string>();
  const existingChaptersByBookId = new Map<string, ChapterData[]>();
  await Promise.all(
    existingBooks.map(async (existingBook) => {
      const existingChapters = await getAllChaptersForBook(existingBook.id);
      existingChaptersByBookId.set(existingBook.id, existingChapters);
      for (const ch of existingChapters) {
        if (typeof ch.id === 'string' && ch.id.length > 0) {
          chapterOwnerById.set(ch.id, ch.bookId || existingBook.id);
        }
      }
    }),
  );

  const backupBookIds = new Set<string>();
  const seenBackupBookIds = new Set<string>();
  for (const book of library.books) {
    if (book && typeof book.id === 'string' && book.id.length > 0) {
      backupBookIds.add(book.id);
    }
  }

  let booksRestored = 0;
  let booksSkipped = 0;
  let originalsRestored = 0;

  for (let i = 0; i < library.books.length; i++) {
    const book = library.books[i];
    const pct = 18 + Math.round(((i + 1) / Math.max(1, library.books.length)) * 52);
    report('restoring', pct);

    const bookId = book && typeof book.id === 'string' ? book.id : '';
    const bookOriginals = bookId ? (originalsByBookId.get(bookId) ?? []) : [];

    if (bookId && seenBackupBookIds.has(bookId)) {
      booksSkipped += 1;
      skippedBookIds.push(bookId);
      skippedBookIdsSet.add(bookId);
      const msg = `DUPLICATE_BOOK_ID:${bookId}`;
      errors.push(msg);
      warnings.push(msg);
      continue;
    }
    if (bookId) seenBackupBookIds.add(bookId);

    const validation = validateBookForRestore(
      book,
      bookId ? chaptersByBookId.get(bookId) : undefined,
      bookOriginals,
      bookId ? corruptChapterBookIds.has(bookId) : false,
      chapterOwnerById,
    );
    if (!validation.ok) {
      booksSkipped += 1;
      if (bookId) {
        skippedBookIds.push(bookId);
        skippedBookIdsSet.add(bookId);
      }
      errors.push(validation.error);
      warnings.push(validation.error);
      continue;
    }

    const existingBook = existingBooksById.get(book.id);
    if (existingBook && conflictStrategy === 'skip') {
      booksSkipped += 1;
      skippedBookIds.push(book.id);
      skippedBookIdsSet.add(book.id);
      warnings.push(`CONFLICT_SKIPPED:${book.id}`);
      continue;
    }

    let bookToPersist: BookMeta = book;
    let privacyPreserved = false;
    if (existingBook?.isPrivate === true && !book.isPrivate && !allowDowngradePrivate) {
      const existingWithPrivateAt = existingBook as BookMeta & { privateAt?: unknown };
      bookToPersist = {
        ...book,
        isPrivate: true,
        ...(existingWithPrivateAt.privateAt !== undefined
          ? { privateAt: existingWithPrivateAt.privateAt }
          : {}),
      } as BookMeta;
      privacyPreserved = true;
    }

    let snapshot: ExistingBookSnapshot | null = null;
    if (existingBook) {
      const [prevChapters, prevPdf, prevOrig, prevMedia] = await Promise.all([
        existingChaptersByBookId.has(book.id)
          ? Promise.resolve(existingChaptersByBookId.get(book.id)!)
          : getAllChaptersForBook(book.id),
        getOriginalPdf(book.id),
        getOriginalBookFile(book.id),
        !isTauriApp() ? getStoredMediaFile(book.id) : Promise.resolve(undefined),
      ]);
      snapshot = {
        meta: existingBook,
        chapters: prevChapters,
        pdf: prevPdf,
        file: prevOrig && prevOrig.ext !== 'pdf' ? prevOrig : undefined,
        media: prevMedia,
      };
    }

    try {
      const writtenOriginals = await writeRestoredBook(
        bookToPersist,
        validation.chapters,
        bookOriginals,
        Boolean(existingBook),
      );
      const verification = await verifyPersistedBook(bookToPersist, validation.chapters, bookOriginals);
      if (!verification.ok) {
        throw new Error(verification.error);
      }

      if (snapshot) {
        for (const oldCh of snapshot.chapters) {
          if (chapterOwnerById.get(oldCh.id) === bookToPersist.id) {
            chapterOwnerById.delete(oldCh.id);
          }
        }
      }
      for (const ch of validation.chapters) {
        chapterOwnerById.set(ch.id, bookToPersist.id);
      }
      existingChaptersByBookId.set(bookToPersist.id, validation.chapters);

      booksRestored += 1;
      originalsRestored += writtenOriginals;
      existingBooksById.set(bookToPersist.id, bookToPersist);

      if (privacyPreserved) {
        warnings.push(`PRIVACY_STATUS_PRESERVED:${bookToPersist.id}`);
      }

      const restoredMediaOrig = !isTauriApp()
        ? bookOriginals.find((item) => item.isMedia && item.bytes.byteLength > 0)
        : undefined;
      if (isLocalMediaBook(bookToPersist) && !restoredMediaOrig) {
        const hasLocalMedia = isTauriApp()
          ? await hasLocalMediaCopy(bookToPersist.id).catch(() => false)
          : Boolean((await getStoredMediaFile(bookToPersist.id))?.size);
        if (!hasLocalMedia) {
          warnings.push(`MEDIA_FILE_MISSING:${bookToPersist.id}`);
        }
      }
    } catch (error) {
      await rollbackBookWrite(book.id, snapshot);
      booksSkipped += 1;
      skippedBookIds.push(book.id);
      skippedBookIdsSet.add(book.id);
      const detail = error instanceof Error ? error.message : String(error);
      const msg = `RESTORE_BOOK_FAILED:${book.id}:${detail}`;
      errors.push(msg);
      warnings.push(msg);
    }
  }

  // Restore any stray originals whose book already existed separately (never for
  // skipped/rejected or nonexistent books).
  for (const orig of originals) {
    if (backupBookIds.has(orig.bookId)) continue;
    if (!existingBooksById.has(orig.bookId)) continue;
    if (orig.bytes.byteLength === 0) continue;
    if (orig.isMedia) {
      if (!isTauriApp()) {
        await putStoredMediaFile(orig.bookId, makeBackupBlob(orig.bytes, mediaMimeFromExt(orig.ext)));
        originalsRestored += 1;
      }
      continue;
    }
    if (!orig.isPdf && !ORIGINAL_FILE_FORMATS.has(orig.ext)) continue;
    const blob = makeBackupBlob(orig.bytes, orig.isPdf ? 'application/pdf' : 'application/octet-stream');
    if (orig.isPdf) await saveOriginalPdf(orig.bookId, blob);
    else await saveOriginalBookFile(orig.bookId, orig.ext, blob);
    originalsRestored += 1;
  }

  report('restoring', 78);
  let collectionsRestored = 0;
  for (const col of library.collections ?? []) {
    if (!col || typeof col.id !== 'string' || col.id.length === 0) continue;
    const withBookIds = col as CollectionMeta & { bookIds?: unknown };
    const sanitized = Array.isArray(withBookIds.bookIds)
      ? ({
          ...col,
          bookIds: withBookIds.bookIds.filter(
            (id): id is string => typeof id === 'string' && existingBooksById.has(id),
          ),
        } as CollectionMeta)
      : col;
    await saveCollection(sanitized);
    collectionsRestored += 1;
  }

  // Guard cross-book annotation and bookmark ID ownership across all existing
  // local records (including private books) and earlier records in this archive.
  const [existingAnnotations, existingBookmarks] = await Promise.all([
    (library.annotations?.length ?? 0) > 0 ? getAllAnnotations() : Promise.resolve([] as Annotation[]),
    (library.bookmarks?.length ?? 0) > 0 ? getAllBookmarks() : Promise.resolve([] as Bookmark[]),
  ]);

  const annotationOwnerById = new Map<string, string>();
  for (const existing of existingAnnotations) {
    if (existing && typeof existing.id === 'string' && existing.id.length > 0 && typeof existing.bookId === 'string') {
      annotationOwnerById.set(existing.id, existing.bookId);
    }
  }

  let annotationsRestored = 0;
  for (const anno of library.annotations ?? []) {
    if (
      !anno
      || typeof anno.id !== 'string'
      || anno.id.trim().length === 0
      || typeof anno.bookId !== 'string'
      || anno.bookId.trim().length === 0
    ) {
      continue;
    }
    if (skippedBookIdsSet.has(anno.bookId)) continue;
    if (!existingBooksById.has(anno.bookId)) continue;
    const existingOwner = annotationOwnerById.get(anno.id);
    if (existingOwner !== undefined && existingOwner !== anno.bookId) {
      warnings.push(`ANNOTATION_ID_CONFLICT:${anno.id}`);
      continue;
    }
    await saveAnnotation(anno);
    annotationOwnerById.set(anno.id, anno.bookId);
    annotationsRestored += 1;
  }

  const bookmarkOwnerById = new Map<string, string>();
  for (const existing of existingBookmarks) {
    if (existing && typeof existing.id === 'string' && existing.id.length > 0 && typeof existing.bookId === 'string') {
      bookmarkOwnerById.set(existing.id, existing.bookId);
    }
  }

  let bookmarksRestored = 0;
  for (const bm of library.bookmarks ?? []) {
    if (
      !bm
      || typeof bm.id !== 'string'
      || bm.id.trim().length === 0
      || typeof bm.bookId !== 'string'
      || bm.bookId.trim().length === 0
    ) {
      continue;
    }
    if (skippedBookIdsSet.has(bm.bookId)) continue;
    if (!existingBooksById.has(bm.bookId)) continue;
    const existingOwner = bookmarkOwnerById.get(bm.id);
    if (existingOwner !== undefined && existingOwner !== bm.bookId) {
      warnings.push(`BOOKMARK_ID_CONFLICT:${bm.id}`);
      continue;
    }
    await saveBookmark(bm);
    bookmarkOwnerById.set(bm.id, bm.bookId);
    bookmarksRestored += 1;
  }

  report('restoring', 90);
  if (library.readerSettings) {
    await saveReaderSettings(library.readerSettings);
  }
  if (library.ttsSettings) {
    await saveTtsSettings(library.ttsSettings);
  }

  const fontsRestored = fonts.length > 0 ? await restoreCustomFontsBatch(fonts) : 0;

  report('done', 100);
  return {
    booksRestored,
    booksSkipped,
    skippedBookIds,
    warnings,
    errors,
    annotationsRestored,
    bookmarksRestored,
    collectionsRestored,
    fontsRestored,
    originalsRestored,
  };
}
