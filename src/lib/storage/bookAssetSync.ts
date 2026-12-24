import { gunzipSync, gzipSync } from 'fflate';
import type { Annotation, Bookmark, BookMeta, ChapterData } from '../../types/book';
import { sha256Hex } from '../bytes.ts';
import {
  parseTranslationBookId,
  bookAssetLimit,
  type LibraryChanges,
  type LibraryEntries,
  type LibraryRecord,
  type SyncBaseline,
  type SyncFingerprints,
} from './cloudLibrary.ts';

/** Shared chapter and asset wire structures used by each book sidecar. */
const INLINE_CHAPTER_THRESHOLD = 32 * 1024;
const INLINE_TRANSLATION_THRESHOLD = 16 * 1024;

export interface BookChapter {
  id: string;
  index: number;
  json: string;
}

export type BookPayloadWire =
  | {
      kind: 'book';
      updated: number;
      meta: string;
      chapters: BookChapter[];
      chapters_asset?: string;
      chapters_hash?: string;
      /** Cloud file holding the original PDF. Same pin the native apps write. */
      pdf_asset?: string;
      /** SHA-256 of that PDF, so a device that already has the bytes can skip it. */
      pdf_hash?: string;
      /** Cloud file holding the book's page pictures. */
      pages_asset?: string;
      /** Digest of those pictures, so a device that already has them can skip them. */
      pages_hash?: string;
    }
  | {
      kind: 'annotation';
      json: string;
    }
  | {
      kind: 'bookmark';
      json: string;
    };

export interface TranslationShardRef {
  asset: string;
  hash: string;
  revision: number;
}

export interface BookContentShard {
  version: 1;
  bookId: string;
  contentHash: string;
  chapters: BookChapter[];
}

export interface BookTranslationsShard {
  version: 1;
  bookId: string;
  translationsHash: string;
  translations: Record<string, BookScopedEntryWire>;
}

export interface BookShardTransport {
  fetchShard: (assetName: string) => Promise<Uint8Array | null>;
  saveShard: (assetName: string, bytes: Uint8Array) => Promise<void>;
  deleteShard?: (assetName: string) => Promise<void>;
}

export interface BookEntry {
  book: string;
  revision: number;
  data: BookPayloadWire | null;
}

export interface BookScopedEntryWire {
  book: string;
  revision: number;
  value: string | null;
}

export interface BookState {
  version: 1;
  entries: Record<string, BookEntry>;
  translations: Record<string, BookScopedEntryWire>;
  translation_shards?: Record<string, TranslationShardRef>;
}

async function shardAssetName(prefix: string, bookId: string, extension: string): Promise<string> {
  const hash = await sha256Hex(bookId);
  return `${prefix}${hash.slice(0, 32)}.${extension}`;
}

async function bookShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-book-v1-', bookId, 'json.gz');
}

async function translationShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-trans-v1-', bookId, 'json.gz');
}

async function pdfShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-pdf-v1-', bookId, 'pdf');
}

export async function originalFileAssetName(bookId: string, ext: string): Promise<string> {
  return ext.toLowerCase() === 'pdf'
    ? pdfShardAssetName(bookId)
    : shardAssetName('plip-file-v2-', bookId, ext.toLowerCase());
}

async function comicShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-comic-v1-', bookId, 'zip');
}

async function pagePackAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-pages-v1-', bookId, 'zip');
}

function isComicArchiveAsset(asset: string | undefined): boolean {
  return Boolean(asset?.startsWith('plip-comic-v1-'));
}

type BookPayload = Extract<BookPayloadWire, { kind: 'book' }>;

function pdfPin(data: BookPayload): Pick<BookPayload, 'pdf_asset' | 'pdf_hash'> {
  return data.pdf_asset && data.pdf_hash
    ? { pdf_asset: data.pdf_asset, pdf_hash: data.pdf_hash }
    : {};
}

function pagesPin(data: BookPayload): Pick<BookPayload, 'pages_asset' | 'pages_hash'> {
  return data.pages_asset && data.pages_hash
    ? { pages_asset: data.pages_asset, pages_hash: data.pages_hash }
    : {};
}

/** A comic archive lives in a ZIP the web reader cannot open. The pin stays in the cloud. */
function isUnstoredCloudBook(data: BookPayloadWire | null | undefined): boolean {
  if (!data || data.kind !== 'book') return false;
  if (isComicArchiveAsset(data.chapters_asset)) return true;
  try {
    const meta = JSON.parse(data.meta) as { localComicArchive?: boolean };
    return meta.localComicArchive === true;
  } catch {
    return false;
  }
}

function encodeGzipJson(value: unknown): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(value));
  if (jsonBytes.byteLength > bookAssetLimit) {
    throw new Error('cloud_too_large');
  }
  const gz = gzipSync(jsonBytes, { level: 6 });
  if (gz.byteLength > bookAssetLimit) {
    throw new Error('cloud_too_large');
  }
  return gz;
}

function decodeGzipJson<T>(bytes: Uint8Array): T {
  if (bytes.byteLength > bookAssetLimit) throw new Error('cloud_too_large');
  const rawBytes =
    bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
      ? (() => {
          try {
            return gunzipSync(bytes);
          } catch {
            throw new Error('invalid_cloud_library');
          }
        })()
      : bytes;
  if (rawBytes.byteLength > bookAssetLimit) throw new Error('cloud_too_large');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)) as T;
  } catch {
    throw new Error('invalid_cloud_library');
  }
}

function chaptersSerializedLen(chapters: BookChapter[]): number {
  return chapters.reduce((sum, ch) => sum + ch.id.length + ch.json.length + 24, 0);
}

function translationsGroupLen(entries: Record<string, BookScopedEntryWire>): number {
  let sum = 0;
  for (const [k, v] of Object.entries(entries)) {
    sum += k.length + (v.value?.length ?? 0) + 32;
  }
  return sum;
}

async function translationsGroupHash(entries: Record<string, BookScopedEntryWire>): Promise<string> {
  const pairs = Object.keys(entries)
    .sort()
    .map((k) => [k, entries[k].value] as const);
  return sha256Hex(JSON.stringify(pairs));
}

export async function hydrateBookShards(params: {
  remoteState: BookState;
  localEntries: LibraryEntries;
  shards?: BookShardTransport;
}): Promise<{
  hydrated: BookState;
  remoteBookHashes: Map<string, string>;
  remoteTransHashes: Map<string, string>;
  remotePdfHashes: Map<string, string>;
  remoteComicBooks: Set<string>;
}> {
  const { remoteState, localEntries, shards } = params;
  const remoteBookHashes = new Map<string, string>();
  const remoteTransHashes = new Map<string, string>();
  const remotePdfHashes = new Map<string, string>();
  const remoteComicBooks = new Set<string>();

  const entries: Record<string, BookEntry> = {};
  for (const [key, entry] of Object.entries(remoteState.entries)) {
    if (entry.data?.kind === 'book' && entry.data.pdf_hash) {
      remotePdfHashes.set(entry.book, entry.data.pdf_hash);
    }
    if (entry.data?.kind === 'book' && entry.data.chapters_asset && entry.data.chapters_hash) {
      const asset = entry.data.chapters_asset;
      const hash = entry.data.chapters_hash;
      remoteBookHashes.set(entry.book, hash);
      // A comic ZIP rides on the same two fields as a chapter shard. The pages
      // stay where they are; fetching the ZIP as chapter JSON would fail the sync.
      if (isComicArchiveAsset(asset)) {
        remoteComicBooks.add(entry.book);
        entries[key] = entry;
        continue;
      }
      let chapters = entry.data.chapters;
      if (chapters.length === 0) {
        const localRec = localEntries.get(key);
        let reused = false;
        if (localRec?.kind === 'book') {
          const localChapters = [...localRec.chapters]
            .sort((a, b) => a.index - b.index)
            .map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) }));
          if ((await sha256Hex(JSON.stringify(localChapters))) === hash) {
            chapters = localChapters;
            reused = true;
          }
        }
        if (!reused && shards) {
          const bytes = await shards.fetchShard(asset);
          if (!bytes) throw new Error('invalid_cloud_library');
          const decoded = decodeGzipJson<BookContentShard>(bytes);
          if (decoded.version !== 1 || decoded.bookId !== entry.book || !Array.isArray(decoded.chapters)) {
            throw new Error('invalid_cloud_library');
          }
          chapters = decoded.chapters;
        }
      }
      entries[key] = {
        ...entry,
        data: {
          kind: 'book',
          updated: entry.data.updated,
          meta: entry.data.meta,
          chapters,
          ...pdfPin(entry.data),
          ...pagesPin(entry.data),
        },
      };
    } else {
      entries[key] = entry;
    }
  }

  const translations: Record<string, BookScopedEntryWire> = { ...remoteState.translations };
  const unavailableTranslationShards: Record<string, TranslationShardRef> = {};
  for (const [bookId, ref] of Object.entries(remoteState.translation_shards ?? {})) {
    remoteTransHashes.set(bookId, ref.hash);
    const localGroup: Record<string, BookScopedEntryWire> = {};
    for (const [, rec] of localEntries) {
      if (rec.kind === 'translation' && rec.bookId === bookId) {
        const value = JSON.stringify(rec.value);
        localGroup[rec.key] = { book: bookId, revision: jsonRevisionHint(value), value };
      }
    }
    const sortedLocalKeys = Object.keys(localGroup).sort();
    const sortedLocalObj: Record<string, BookScopedEntryWire> = {};
    for (const k of sortedLocalKeys) sortedLocalObj[k] = localGroup[k];
    if (sortedLocalKeys.length > 0 && (await translationsGroupHash(sortedLocalObj)) === ref.hash) {
      for (const [k, v] of Object.entries(sortedLocalObj)) {
        if (!(k in translations)) translations[k] = v;
      }
      continue;
    }
    if (!shards) {
      unavailableTranslationShards[bookId] = ref;
      continue;
    }
    const bytes = await shards.fetchShard(ref.asset);
    if (!bytes) {
      // A missing shard can be transient. Keep its pin so a later sync can
      // retry instead of rewriting the book sidecar without translations.
      unavailableTranslationShards[bookId] = ref;
      continue;
    }
    const decoded = decodeGzipJson<BookTranslationsShard>(bytes);
    if (decoded.version !== 1 || decoded.bookId !== bookId || !decoded.translations) {
      throw new Error('invalid_cloud_library');
    }
    for (const [k, v] of Object.entries(decoded.translations)) {
      if (!(k in translations)) translations[k] = v;
    }
  }

  return {
    hydrated: {
      version: 1,
      entries,
      translations,
      translation_shards: unavailableTranslationShards,
    },
    remoteBookHashes,
    remoteTransHashes,
    remotePdfHashes,
    remoteComicBooks,
  };
}

export async function externalizeBookShards(params: {
  mergedState: BookState;
  remoteBookHashes: Map<string, string>;
  remoteTransHashes: Map<string, string>;
  remotePdfHashes?: Map<string, string>;
  remoteComicBooks?: Set<string>;
  shards?: BookShardTransport;
  chapterThreshold?: number;
  translationThreshold?: number;
}): Promise<BookState> {
  const {
    mergedState,
    remoteBookHashes,
    remoteTransHashes,
    remotePdfHashes = new Map<string, string>(),
    remoteComicBooks = new Set<string>(),
    shards,
    chapterThreshold = INLINE_CHAPTER_THRESHOLD,
    translationThreshold = INLINE_TRANSLATION_THRESHOLD,
  } = params;
  if (!shards) return mergedState;

  const entries: Record<string, BookEntry> = {};
  const deletedBooks = new Set<string>();

  for (const [key, entry] of Object.entries(mergedState.entries)) {
    if (key.startsWith('b:') && entry.data === null) {
      deletedBooks.add(entry.book);
      entries[key] = entry;
      continue;
    }
    if (key.startsWith('b:') && entry.data?.kind === 'book') {
      // The comic ZIP was placed by the device that holds it. The pages are
      // not chapter records, so they must not be rewritten as a book shard.
      if (isComicArchiveAsset(entry.data.chapters_asset)) {
        entries[key] = entry;
        continue;
      }
      if (chaptersSerializedLen(entry.data.chapters) >= chapterThreshold) {
        const hash = await sha256Hex(JSON.stringify(entry.data.chapters));
        const asset = await bookShardAssetName(entry.book);
        if (remoteBookHashes.get(entry.book) !== hash) {
          const shard: BookContentShard = {
            version: 1,
            bookId: entry.book,
            contentHash: hash,
            chapters: entry.data.chapters,
          };
          await shards.saveShard(asset, encodeGzipJson(shard));
        }
        entries[key] = {
          ...entry,
          data: {
            kind: 'book',
            updated: entry.data.updated,
            meta: entry.data.meta,
            chapters: [],
            chapters_asset: asset,
            chapters_hash: hash,
            ...pdfPin(entry.data),
            ...pagesPin(entry.data),
          },
        };
        continue;
      }
    }
    entries[key] = entry;
  }

  const byBook = new Map<string, Record<string, BookScopedEntryWire>>();
  for (const [k, v] of Object.entries(mergedState.translations)) {
    const group = byBook.get(v.book) ?? {};
    group[k] = v;
    byBook.set(v.book, group);
  }
  const inlineTranslations: Record<string, BookScopedEntryWire> = {};
  const translationShards: Record<string, TranslationShardRef> = { ...mergedState.translation_shards };
  for (const [bookId, group] of byBook) {
    if (translationsGroupLen(group) >= translationThreshold) {
      const sortedObj: Record<string, BookScopedEntryWire> = {};
      for (const k of Object.keys(group).sort()) sortedObj[k] = group[k];
      const hash = await translationsGroupHash(sortedObj);
      const asset = await translationShardAssetName(bookId);
      const maxRev = Object.values(sortedObj).reduce((m, e) => Math.max(m, e.revision), 1);
      if (remoteTransHashes.get(bookId) !== hash) {
        const shard: BookTranslationsShard = {
          version: 1,
          bookId,
          translationsHash: hash,
          translations: sortedObj,
        };
        await shards.saveShard(asset, encodeGzipJson(shard));
      }
      translationShards[bookId] = { asset, hash, revision: maxRev };
    } else {
      Object.assign(inlineTranslations, group);
    }
  }

  for (const bookId of deletedBooks) {
    if (remoteBookHashes.has(bookId) && shards.deleteShard) {
      const asset = remoteComicBooks.has(bookId)
        ? await comicShardAssetName(bookId)
        : await bookShardAssetName(bookId);
      await shards.deleteShard(asset).catch(() => {});
    }
    if (remoteTransHashes.has(bookId) && shards.deleteShard) {
      await shards.deleteShard(await translationShardAssetName(bookId)).catch(() => {});
    }
    if (remotePdfHashes.has(bookId) && shards.deleteShard) {
      await shards.deleteShard(await pdfShardAssetName(bookId)).catch(() => {});
    }
    if (shards.deleteShard) {
      await shards.deleteShard(await pagePackAssetName(bookId)).catch(() => {});
    }
  }

  return {
    version: 1,
    entries,
    translations: inlineTranslations,
    translation_shards: translationShards,
  };
}

/** Move each book's original source file through its per-book sidecar. */
export async function syncOriginalFileShards(params: {
  mergedState: BookState;
  shards: BookShardTransport;
  listLocalFiles: () => Promise<string[]>;
  readLocalFile: (bookId: string) => Promise<{ ext: string; bytes: Uint8Array } | null>;
  writeLocalFile: (bookId: string, ext: string, bytes: Uint8Array) => Promise<void>;
}): Promise<void> {
  const { mergedState, shards, listLocalFiles, readLocalFile, writeLocalFile } = params;
  for (const bookId of await listLocalFiles()) {
    const entry = mergedState.entries[`b:${bookId}`];
    if (entry?.data?.kind !== 'book') continue;
    const local = await readLocalFile(bookId);
    if (!local || local.bytes.byteLength === 0) continue;
    const hash = await sha256Hex(local.bytes);
    const asset = await originalFileAssetName(bookId, local.ext);
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(entry.data.meta) as Record<string, unknown>;
    } catch {
      continue;
    }
    const pdf = local.ext.toLowerCase() === 'pdf';
    const recordedHash = pdf ? entry.data.pdf_hash : meta.originalHash;
    const recordedAsset = pdf ? entry.data.pdf_asset : meta.originalAsset;
    if (recordedHash !== hash || recordedAsset !== asset) {
      await shards.saveShard(asset, local.bytes);
      if (pdf) {
        entry.data = { ...entry.data, pdf_asset: asset, pdf_hash: hash };
      } else {
        meta.originalAsset = asset;
        meta.originalHash = hash;
        entry.data = { ...entry.data, meta: JSON.stringify(meta) };
      }
    }
  }

  for (const entry of Object.values(mergedState.entries)) {
    if (entry.data?.kind !== 'book') continue;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(entry.data.meta) as Record<string, unknown>;
    } catch {
      continue;
    }
    const assetFromMeta = typeof meta.originalAsset === 'string' ? meta.originalAsset : '';
    const hashFromMeta = typeof meta.originalHash === 'string' ? meta.originalHash : '';
    const asset = assetFromMeta || (entry.data.pdf_asset ?? '');
    const expectedHash = hashFromMeta || (entry.data.pdf_hash ?? '');
    if (!asset || !expectedHash || (!asset.startsWith('plip-file-v2-') && !asset.startsWith('plip-pdf-v1-'))) continue;
    const ext = asset.startsWith('plip-pdf-v1-') ? 'pdf' : (asset.split('.').pop() ?? '');
    if (!/^[a-z0-9]{1,8}$/i.test(ext) || asset !== await originalFileAssetName(entry.book, ext)) continue;
    const local = await readLocalFile(entry.book);
    if (local && await sha256Hex(local.bytes) === expectedHash) continue;
    const bytes = await shards.fetchShard(asset).catch(() => null);
    if (!bytes || (await sha256Hex(bytes)) !== expectedHash) continue;
    await writeLocalFile(entry.book, ext, bytes);
  }
}

function carryPdfPin(localEntry: BookEntry, remoteEntry: BookEntry | undefined, revision: number): BookEntry {
  const next: BookEntry = { ...localEntry, revision };
  if (!remoteEntry?.data || remoteEntry.data.kind !== 'book' || !next.data || next.data.kind !== 'book') {
    return next;
  }
  // The pin belongs to the file, not to whichever record was edited last.
  if (!next.data.pdf_asset && remoteEntry.data.pdf_asset && remoteEntry.data.pdf_hash) {
    next.data = { ...next.data, pdf_asset: remoteEntry.data.pdf_asset, pdf_hash: remoteEntry.data.pdf_hash };
  }
  if (!next.data.pages_asset && remoteEntry.data.pages_asset && remoteEntry.data.pages_hash) {
    next.data = { ...next.data, pages_asset: remoteEntry.data.pages_asset, pages_hash: remoteEntry.data.pages_hash };
  }
  try {
    const meta = JSON.parse(next.data.meta) as Record<string, unknown>;
    const remoteMeta = JSON.parse(remoteEntry.data.meta) as Record<string, unknown>;
    if (!meta.originalAsset && typeof remoteMeta.originalAsset === 'string' && typeof remoteMeta.originalHash === 'string') {
      next.data = { ...next.data, meta: JSON.stringify({ ...meta, originalAsset: remoteMeta.originalAsset, originalHash: remoteMeta.originalHash }) };
    }
  } catch {
    // The normal record decoder handles invalid metadata.
  }
  return next;
}

function jsonRevisionHint(raw: string): number {
  try {
    const val = JSON.parse(raw) as unknown;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const obj = val as { updatedAt?: unknown; createdAt?: unknown };
      const ts =
        typeof obj.updatedAt === 'number'
          ? obj.updatedAt
          : typeof obj.createdAt === 'number'
            ? obj.createdAt
            : 1;
      return Math.max(1, Math.trunc(ts));
    }
    if (Array.isArray(val)) {
      let maxTs = 1;
      for (const item of val) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as { updatedAt?: unknown; createdAt?: unknown };
        const ts =
          typeof obj.updatedAt === 'number'
            ? obj.updatedAt
            : typeof obj.createdAt === 'number'
              ? obj.createdAt
              : 1;
        if (ts > maxTs) maxTs = Math.trunc(ts);
      }
      return maxTs;
    }
  } catch {
    // ignore
  }
  return 1;
}

function entryRevisionHint(record: LibraryRecord): number {
  switch (record.kind) {
    case 'book':
      return Math.max(1, Math.trunc(record.meta.lastReadAt ?? record.meta.addedAt ?? 1));
    case 'annotation':
      return Math.max(1, Math.trunc(record.value.updatedAt || record.value.createdAt || 1));
    case 'bookmark':
      return Math.max(1, Math.trunc(record.value.createdAt || 1));
    case 'translation':
      return jsonRevisionHint(JSON.stringify(record.value));

  }
}

function toBookEntry(record: LibraryRecord): BookEntry | null {
  if (record.kind === 'book') {
    if (record.meta.isPrivate || record.meta.localComicArchive) return null;
    const updated = Math.trunc(record.meta.lastReadAt ?? record.meta.addedAt ?? Date.now());
    return {
      book: record.meta.id,
      revision: Math.max(1, updated),
      data: {
        kind: 'book',
        updated,
        meta: JSON.stringify(record.meta),
        chapters: [...record.chapters]
          .sort((a, b) => a.index - b.index)
          .map((ch) => ({ id: ch.id, index: ch.index, json: JSON.stringify(ch) })),
      },
    };
  }
  if (record.kind === 'annotation') {
    return {
      book: record.value.bookId,
      revision: entryRevisionHint(record),
      data: { kind: 'annotation', json: JSON.stringify(record.value) },
    };
  }
  if (record.kind === 'bookmark') {
    return {
      book: record.value.bookId,
      revision: entryRevisionHint(record),
      data: { kind: 'bookmark', json: JSON.stringify(record.value) },
    };
  }
  return null;
}

function fromBookEntry(key: string, entry: BookEntry): LibraryRecord | null {
  if (!entry.data) return null;
  try {
    if (entry.data.kind === 'book' && key.startsWith('b:')) {
      const meta = JSON.parse(entry.data.meta) as BookMeta;
      if (!meta?.id || meta.isPrivate || meta.localComicArchive) return null;
      const chapters = entry.data.chapters.map((ch) => JSON.parse(ch.json) as ChapterData);
      if (meta.totalChapters !== chapters.length && !(chapters.length === 0 && (meta.originalAsset || meta.format === 'pdf'))) return null;
      return { kind: 'book', meta, chapters };
    }
    if (entry.data.kind === 'annotation' && key.startsWith('a:')) {
      const value = JSON.parse(entry.data.json) as Annotation;
      if (!value?.id || !value.bookId) return null;
      return { kind: 'annotation', value };
    }
    if (entry.data.kind === 'bookmark' && key.startsWith('m:')) {
      const value = JSON.parse(entry.data.json) as Bookmark;
      if (!value?.id || !value.bookId) return null;
      return { kind: 'bookmark', value };
    }
  } catch {
    return null;
  }
  return null;
}

function stableEntryFingerprintInput(entry: BookEntry | null): string {
  const data = entry?.data;
  if (data?.kind === 'book') {
    // Asset pins are cloud-only references. They are not present in the local
    // database, so including them would make an unchanged local book look
    // edited on every device after the first upload.
    return JSON.stringify({ kind: 'book', updated: data.updated, meta: data.meta, chapters: data.chapters });
  }
  return JSON.stringify(data ?? null);
}

export interface BookMergeResult {
  mergedState: BookState;
  changedRemote: boolean;
  apply: LibraryChanges;
  nextBaseline: SyncBaseline;
  sent: SyncFingerprints;
}

export async function mergeBookRecords(params: {
  localEntries: LibraryEntries;
  localPrivateBooks: Set<string>;
  localBaseline: SyncBaseline;
  remoteState: BookState;
  now?: number;
}): Promise<BookMergeResult> {
  const {
    localEntries,
    localPrivateBooks,
    localBaseline,
    remoteState,
    now = Date.now(),
  } = params;

  const baseRecords = localBaseline.records ?? {};
  const previousPrivate = new Set(localBaseline.privateBooks ?? []);
  const apply: LibraryChanges = new Map();
  const nextRecords: SyncFingerprints = {};
  const sent: SyncFingerprints = {};

  // Copy the remote book state before merging.
  const merged: BookState = {
    version: 1,
    entries: { ...remoteState.entries },
    translations: { ...remoteState.translations },
    translation_shards: { ...remoteState.translation_shards },
  };

  // Collect book records and translations.
  const localMain = new Map<string, BookEntry>();
  const localTranslations = new Map<string, BookScopedEntryWire>();

  for (const [key, record] of localEntries) {
    if (record.kind === 'book' || record.kind === 'annotation' || record.kind === 'bookmark') {
      const unified = toBookEntry(record);
      if (unified && !localPrivateBooks.has(unified.book)) {
        localMain.set(key, unified);
      }
    } else if (record.kind === 'translation') {
      if (!localPrivateBooks.has(record.bookId) && localEntries.has('b:' + record.bookId)) {
        const value = JSON.stringify(record.value);
        localTranslations.set(record.key, {
          book: record.bookId,
          revision: jsonRevisionHint(value),
          value,
        });
      }
    }
  }

  // 1. Main entries (books, annotations, bookmarks)
  const mainKeys = new Set<string>([
    ...Object.keys(merged.entries),
    ...localMain.keys(),
    ...Object.keys(baseRecords).filter((k) => k.startsWith('b:') || k.startsWith('a:') || k.startsWith('m:')),
  ]);
  for (const key of mainKeys) {
    const remoteEntry = merged.entries[key];
    const localEntry = localMain.get(key);
    const bookId = localEntry?.book ?? remoteEntry?.book ?? (key.startsWith('b:') ? key.slice(2) : '');
    if (bookId && localPrivateBooks.has(bookId)) {
      // A book that moved to the private shelf is absent from localMain. Keep
      // that privacy change durable by tombstoning the public cloud copy. The
      // next sync can explicitly republish it after the book leaves the
      // private shelf.
      if (remoteEntry && remoteEntry.data !== null) {
        merged.entries[key] = {
          book: remoteEntry.book,
          revision: Math.max(remoteEntry.revision + 1, now),
          data: null,
        };
      }
      continue;
    }

    if (localEntry) {
      const localFp = await sha256Hex(stableEntryFingerprintInput(localEntry));
      const baseFp = baseRecords[key];
      const localChanged = baseFp !== localFp;
      if (!remoteEntry) {
        if (!baseFp || localChanged || previousPrivate.has(bookId)) {
          const stored = carryPdfPin(localEntry, remoteEntry, Math.max(localEntry.revision, now));
          merged.entries[key] = stored;
          sent[key] = await sha256Hex(stableEntryFingerprintInput(stored));
        }
      } else if (remoteEntry.data === null) {
        // Tombstone in cloud wins unless local was freshly created/edited after deletion.
        // A book that was private on this device has no local baseline record.
        // Leaving the private shelf is an explicit republish, so it also wins
        // over the tombstone that privacy created on the previous sync.
        if ((!baseFp && localEntry.revision > remoteEntry.revision) || previousPrivate.has(bookId)) {
          const stored = carryPdfPin(localEntry, remoteEntry, Math.max(localEntry.revision, now));
          merged.entries[key] = stored;
          sent[key] = await sha256Hex(stableEntryFingerprintInput(stored));
        }
      } else if (localChanged && (!baseFp ? localEntry.revision >= remoteEntry.revision : true)) {
        const remoteFp = await sha256Hex(stableEntryFingerprintInput(remoteEntry));
        if (remoteFp !== localFp && (!baseFp || baseFp === remoteFp || localEntry.revision >= remoteEntry.revision)) {
          const stored = carryPdfPin(localEntry, remoteEntry, Math.max(localEntry.revision, remoteEntry.revision + 1, now));
          merged.entries[key] = stored;
          sent[key] = await sha256Hex(stableEntryFingerprintInput(stored));
        }
      }
    } else if (
      baseRecords[key] && remoteEntry && remoteEntry.data !== null && !isUnstoredCloudBook(remoteEntry.data)
    ) {
      // Deleted locally since last baseline -> write tombstone unless remote was updated more recently.
      const remoteFp = await sha256Hex(stableEntryFingerprintInput(remoteEntry));
      if (remoteFp === baseRecords[key]) {
        merged.entries[key] = {
          book: remoteEntry.book,
          revision: Math.max(remoteEntry.revision + 1, now),
          data: null,
        };
      }
    }
  }

  // Cascade tombstones: if a book is deleted, tombstone its child annotations/bookmarks/translations.
  const deletedBooks = new Set<string>();
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (key.startsWith('b:') && entry.data === null) {
      deletedBooks.add(entry.book);
    }
  }
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (!key.startsWith('b:') && deletedBooks.has(entry.book) && entry.data !== null) {
      merged.entries[key] = { ...entry, revision: Math.max(entry.revision + 1, now), data: null };
    }
  }

  // Apply merged main entries back to local changes.
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (localPrivateBooks.has(entry.book)) continue;
    if (entry.data === null) {
      if (localEntries.has(key)) {
        apply.set(key, null);
      }
      continue;
    }
    // A comic archive never lands in the web library. Recording it in the
    // baseline would look like a local deletion on the next sync and tombstone it.
    if (isUnstoredCloudBook(entry.data)) continue;
    const record = fromBookEntry(key, entry);
    if (!record) continue;
    const fp = await sha256Hex(stableEntryFingerprintInput(entry));
    nextRecords[key] = fp;
    const localEntry = localMain.get(key);
    const localFp = localEntry ? await sha256Hex(stableEntryFingerprintInput(localEntry)) : null;
    if (localFp !== fp) apply.set(key, record);
  }

  // 2. Book-scoped translations
  const transKeys = new Set<string>([
    ...Object.keys(merged.translations),
    ...localTranslations.keys(),
  ]);
  for (const transKey of transKeys) {
    const syncKey = 't:' + transKey;
    const remoteEntry = merged.translations[transKey];
    const localEntry = localTranslations.get(transKey);
    const bookId = localEntry?.book ?? remoteEntry?.book ?? parseTranslationBookId(transKey) ?? '';
    if (!bookId || localPrivateBooks.has(bookId) || deletedBooks.has(bookId)) {
      if (remoteEntry && deletedBooks.has(bookId) && remoteEntry.value !== null) {
        merged.translations[transKey] = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
      }
      continue;
    }
    if (localEntry?.value != null) {
      const localFp = await sha256Hex(localEntry.value);
      const baseFp = baseRecords[syncKey];
      const localChanged = baseFp !== localFp;
      if (!remoteEntry || remoteEntry.value === null) {
        if (!remoteEntry || !baseFp || localChanged) {
          merged.translations[transKey] = { ...localEntry, revision: Math.max(localEntry.revision, now) };
          sent[syncKey] = localFp;
        }
      } else if (localChanged) {
        const remoteFp = await sha256Hex(remoteEntry.value);
        const localWins = !baseFp
          ? localEntry.revision >= remoteEntry.revision
          : baseFp === remoteFp || localEntry.revision >= remoteEntry.revision;
        if (remoteFp !== localFp && localWins) {
          merged.translations[transKey] = { ...localEntry, revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now) };
          sent[syncKey] = localFp;
        }
      }
    }
    const finalEntry = merged.translations[transKey];
    if (!finalEntry) continue;
    if (finalEntry.value === null) {
      if (localEntries.has(syncKey)) apply.set(syncKey, null);
    } else {
      const fp = await sha256Hex(finalEntry.value);
      nextRecords[syncKey] = fp;
      const localFp = localEntry?.value != null ? await sha256Hex(localEntry.value) : null;
      if (localFp !== fp) {
        try {
          apply.set(syncKey, {
            kind: 'translation',
            bookId: finalEntry.book,
            key: transKey,
            value: JSON.parse(finalEntry.value),
          });
        } catch {
          // ignore invalid json
        }
      }
    }
  }

  const changedRemote = JSON.stringify(merged) !== JSON.stringify(remoteState);
  return {
    mergedState: merged,
    changedRemote,
    apply,
    nextBaseline: {
      records: nextRecords,
      privateBooks: [...localPrivateBooks].sort(),
    },
    sent,
  };
}
