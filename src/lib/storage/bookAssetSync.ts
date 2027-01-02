import { gunzipSync, gzipSync } from 'fflate';
import type { Annotation, Bookmark, BookMeta, ChapterData } from '../../types/book';
import { sha256Hex } from '../bytes.ts';
import {
  parseGlossaryBookId,
  parseStudyBookId,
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
const INLINE_STUDY_THRESHOLD = 16 * 1024;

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

export interface BookStudyShard {
  version: 1;
  bookId: string;
  studyHash: string;
  study: Record<string, BookScopedEntryWire>;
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
  study?: Record<string, BookScopedEntryWire>;
  study_shards?: Record<string, TranslationShardRef>;
  glossary?: BookScopedEntryWire;
}

async function shardAssetName(prefix: string, bookId: string, extension: string): Promise<string> {
  const hash = await sha256Hex(bookId);
  return `${prefix}${hash.slice(0, 32)}.${extension}`;
}

async function versionedShardAssetName(
  prefix: string,
  bookId: string,
  contentHash: string,
  extension: string,
): Promise<string> {
  const bookHash32 = (await sha256Hex(bookId)).slice(0, 32);
  const contentHash16 = contentHash.toLowerCase().slice(0, 16);
  return `${prefix}${bookHash32}-${contentHash16}.${extension}`;
}

async function bookShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-book-v1-', bookId, 'json.gz');
}

export async function versionedBookShardAssetName(bookId: string, contentHash: string): Promise<string> {
  return versionedShardAssetName('plip-book-v1-', bookId, contentHash, 'json.gz');
}

async function translationShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-trans-v1-', bookId, 'json.gz');
}

export async function versionedTranslationShardAssetName(
  bookId: string,
  translationsHash: string,
): Promise<string> {
  return versionedShardAssetName('plip-trans-v1-', bookId, translationsHash, 'json.gz');
}

async function studyShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-study-v1-', bookId, 'json.gz');
}

export async function versionedStudyShardAssetName(
  bookId: string,
  studyHash: string,
): Promise<string> {
  return versionedShardAssetName('plip-study-v1-', bookId, studyHash, 'json.gz');
}

async function pdfShardAssetName(bookId: string): Promise<string> {
  return shardAssetName('plip-pdf-v1-', bookId, 'pdf');
}

export async function originalFileAssetName(bookId: string, ext: string): Promise<string> {
  return ext.toLowerCase() === 'pdf'
    ? pdfShardAssetName(bookId)
    : shardAssetName('plip-file-v2-', bookId, ext.toLowerCase());
}

export async function versionedOriginalFileAssetName(
  bookId: string,
  ext: string,
  contentHash: string,
): Promise<string> {
  const lowerExt = ext.toLowerCase();
  return lowerExt === 'pdf'
    ? versionedShardAssetName('plip-pdf-v1-', bookId, contentHash, 'pdf')
    : versionedShardAssetName('plip-file-v2-', bookId, contentHash, lowerExt);
}

export async function isAllowedOriginalFileAssetName(
  bookId: string,
  ext: string,
  asset: string,
  expectedHash?: string,
): Promise<boolean> {
  const lowerExt = ext.toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(lowerExt)) return false;
  if (asset === await originalFileAssetName(bookId, lowerExt)) return true;
  if (expectedHash && /^[a-f0-9]{16,}$/i.test(expectedHash)) {
    if (asset === await versionedOriginalFileAssetName(bookId, lowerExt, expectedHash)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a book shard asset name is deterministically derived from book ID
 * and/or content hash, and therefore reusable when another device reverts
 * (`a -> b -> a`) or republishes identical content.
 */
export function isReusableBookShardAsset(asset: string): boolean {
  return (
    asset.startsWith('plip-book-v1-')
    || asset.startsWith('plip-trans-v1-')
    || asset.startsWith('plip-study-v1-')
    || asset.startsWith('plip-pdf-v1-')
    || asset.startsWith('plip-file-v2-')
    || asset.startsWith('plip-comic-v1-')
    || asset.startsWith('plip-pages-v1-')
  );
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
  remoteBookAssets: Map<string, string>;
  remoteTransHashes: Map<string, string>;
  remoteTransAssets: Map<string, string>;
  remoteStudyHashes: Map<string, string>;
  remoteStudyAssets: Map<string, string>;
  remotePdfHashes: Map<string, string>;
  remotePdfAssets: Map<string, string>;
  remotePagesAssets: Map<string, string>;
  remoteComicBooks: Set<string>;
}> {
  const { remoteState, localEntries, shards } = params;
  const remoteBookHashes = new Map<string, string>();
  const remoteBookAssets = new Map<string, string>();
  const remoteTransHashes = new Map<string, string>();
  const remoteTransAssets = new Map<string, string>();
  const remoteStudyHashes = new Map<string, string>();
  const remoteStudyAssets = new Map<string, string>();
  const remotePdfHashes = new Map<string, string>();
  const remotePdfAssets = new Map<string, string>();
  const remotePagesAssets = new Map<string, string>();
  const remoteComicBooks = new Set<string>();

  const entries: Record<string, BookEntry> = {};
  for (const [key, entry] of Object.entries(remoteState.entries)) {
    if (entry.data?.kind === 'book') {
      if (entry.data.pdf_hash) {
        remotePdfHashes.set(entry.book, entry.data.pdf_hash);
      }
      if (entry.data.pdf_asset) {
        remotePdfAssets.set(entry.book, entry.data.pdf_asset);
      }
      if (entry.data.pages_asset) {
        remotePagesAssets.set(entry.book, entry.data.pages_asset);
      }
      if (entry.data.chapters_asset) {
        remoteBookAssets.set(entry.book, entry.data.chapters_asset);
      }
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
          if (
            !decoded
            || typeof decoded !== 'object'
            || decoded.version !== 1
            || decoded.bookId !== entry.book
            || !Array.isArray(decoded.chapters)
            || decoded.contentHash !== hash
            || (await sha256Hex(JSON.stringify(decoded.chapters))) !== hash
          ) {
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
    if (ref.asset) remoteTransAssets.set(bookId, ref.asset);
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
    if (
      !decoded
      || typeof decoded !== 'object'
      || decoded.version !== 1
      || decoded.bookId !== bookId
      || !decoded.translations
      || typeof decoded.translations !== 'object'
      || Array.isArray(decoded.translations)
      || Object.values(decoded.translations).some(
        (item) =>
          !item
          || typeof item !== 'object'
          || typeof item.book !== 'string'
          || (item.value !== null && typeof item.value !== 'string'),
      )
      || decoded.translationsHash !== ref.hash
      || (await translationsGroupHash(decoded.translations)) !== ref.hash
    ) {
      throw new Error('invalid_cloud_library');
    }
    for (const [k, v] of Object.entries(decoded.translations)) {
      if (!(k in translations)) translations[k] = v;
    }
  }

  const study: Record<string, BookScopedEntryWire> = { ...(remoteState.study ?? {}) };
  const unavailableStudyShards: Record<string, TranslationShardRef> = {};
  for (const [bookId, ref] of Object.entries(remoteState.study_shards ?? {})) {
    remoteStudyHashes.set(bookId, ref.hash);
    if (ref.asset) remoteStudyAssets.set(bookId, ref.asset);
    const localGroup: Record<string, BookScopedEntryWire> = {};
    for (const [, rec] of localEntries) {
      if (rec.kind === 'study' && rec.bookId === bookId) {
        const value = JSON.stringify(rec.value);
        localGroup[rec.key] = { book: bookId, revision: jsonRevisionHint(value), value };
      }
    }
    const sortedLocalKeys = Object.keys(localGroup).sort();
    const sortedLocalObj: Record<string, BookScopedEntryWire> = {};
    for (const k of sortedLocalKeys) sortedLocalObj[k] = localGroup[k];
    if (sortedLocalKeys.length > 0 && (await translationsGroupHash(sortedLocalObj)) === ref.hash) {
      for (const [k, v] of Object.entries(sortedLocalObj)) {
        if (!(k in study)) study[k] = v;
      }
      continue;
    }
    if (!shards) {
      unavailableStudyShards[bookId] = ref;
      continue;
    }
    const bytes = await shards.fetchShard(ref.asset);
    if (!bytes) {
      unavailableStudyShards[bookId] = ref;
      continue;
    }
    const decoded = decodeGzipJson<
      Partial<BookStudyShard> & { translationsHash?: unknown; translations?: Record<string, BookScopedEntryWire> }
    >(bytes);
    const shardHash = typeof decoded?.studyHash === 'string'
      ? decoded.studyHash
      : typeof decoded?.translationsHash === 'string'
        ? decoded.translationsHash
        : '';
    const shardStudy = decoded?.study ?? decoded?.translations;
    if (
      !decoded
      || typeof decoded !== 'object'
      || decoded.version !== 1
      || decoded.bookId !== bookId
      || !shardStudy
      || typeof shardStudy !== 'object'
      || Array.isArray(shardStudy)
      || Object.values(shardStudy).some(
        (item) =>
          !item
          || typeof item !== 'object'
          || typeof item.book !== 'string'
          || (item.value !== null && typeof item.value !== 'string'),
      )
      || shardHash !== ref.hash
      || (await translationsGroupHash(shardStudy)) !== ref.hash
    ) {
      throw new Error('invalid_cloud_library');
    }
    for (const [k, v] of Object.entries(shardStudy)) {
      if (!(k in study)) study[k] = v;
    }
  }

  return {
    hydrated: {
      version: 1,
      entries,
      translations,
      translation_shards: unavailableTranslationShards,
      ...(Object.keys(study).length ? { study } : {}),
      ...(Object.keys(unavailableStudyShards).length ? { study_shards: unavailableStudyShards } : {}),
      ...(remoteState.glossary !== undefined ? { glossary: remoteState.glossary } : {}),
    },
    remoteBookHashes,
    remoteBookAssets,
    remoteTransHashes,
    remoteTransAssets,
    remoteStudyHashes,
    remoteStudyAssets,
    remotePdfHashes,
    remotePdfAssets,
    remotePagesAssets,
    remoteComicBooks,
  };
}

export function referencedBookShardAssets(
  state: Pick<BookState, 'entries' | 'translation_shards' | 'study_shards'>,
): Set<string> {
  const referenced = new Set<string>();
  for (const entry of Object.values(state.entries)) {
    if (entry.data?.kind !== 'book') continue;
    if (entry.data.chapters_asset) referenced.add(entry.data.chapters_asset);
    if (entry.data.pdf_asset) referenced.add(entry.data.pdf_asset);
    if (entry.data.pages_asset) referenced.add(entry.data.pages_asset);
    try {
      const meta = JSON.parse(entry.data.meta) as { originalAsset?: unknown; mediaAsset?: unknown };
      if (typeof meta.originalAsset === 'string' && meta.originalAsset) {
        referenced.add(meta.originalAsset);
      }
      if (typeof meta.mediaAsset === 'string' && meta.mediaAsset) {
        referenced.add(meta.mediaAsset);
      }
    } catch {
      // Ignore malformed metadata while inspecting shard references.
    }
  }
  for (const ref of Object.values(state.translation_shards ?? {})) {
    if (ref?.asset) referenced.add(ref.asset);
  }
  for (const ref of Object.values(state.study_shards ?? {})) {
    if (ref?.asset) referenced.add(ref.asset);
  }
  return referenced;
}

async function collectProtectedBookAssets(
  state: Pick<BookState, 'entries' | 'translation_shards' | 'study_shards'>,
  target: Set<string>,
): Promise<void> {
  for (const asset of referencedBookShardAssets(state)) {
    target.add(asset);
  }
  for (const entry of Object.values(state.entries)) {
    if (entry.data?.kind === 'book') {
      target.add(await pagePackAssetName(entry.book));
    }
  }
}

export async function deleteUnreferencedBookShards(params: {
  shards?: BookShardTransport;
  pendingDeletes: Iterable<string>;
  committedState: Pick<BookState, 'entries' | 'translation_shards' | 'study_shards'>;
  committedRevision?: string | null;
  /**
   * When true, skip deleting deterministic/content-addressed shard paths that
   * another device could concurrently republish or revert to (`a -> b -> a`) in
   * the WebDAV TOCTOU window between verifying the live sidecar and executing
   * HTTP DELETE.
   */
  preserveReusableAssets?: boolean;
  fetchLiveState?: () => Promise<{
    state: Pick<BookState, 'entries' | 'translation_shards' | 'study_shards'>;
    revision?: string | null;
  } | null>;
  revisionsMatch?: (committed: string, live: string) => boolean;
}): Promise<string[]> {
  const {
    shards,
    pendingDeletes,
    committedState,
    committedRevision,
    preserveReusableAssets = false,
    fetchLiveState,
    revisionsMatch = (a, b) => a.trim() === b.trim(),
  } = params;
  if (!shards?.deleteShard) return [];

  const referenced = new Set<string>();
  await collectProtectedBookAssets(committedState, referenced);

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const asset of pendingDeletes) {
    if (!asset || seen.has(asset) || referenced.has(asset)) continue;
    if (preserveReusableAssets && isReusableBookShardAsset(asset)) continue;
    seen.add(asset);
    candidates.push(asset);
  }
  if (candidates.length === 0) return [];

  if (fetchLiveState) {
    let live: {
      state: Pick<BookState, 'entries' | 'translation_shards' | 'study_shards'>;
      revision?: string | null;
    } | null;
    try {
      live = await fetchLiveState();
    } catch {
      // Fail safe: skip all shard deletions if the live remote sidecar cannot be fetched or decoded.
      return [];
    }
    if (!live) {
      // Fail safe: skip cleanup if the sidecar vanished right after commit.
      return [];
    }
    if (committedRevision && live.revision && !revisionsMatch(committedRevision, live.revision)) {
      // Another device modified the sidecar since our upload; skip cleanup completely.
      return [];
    }
    if (
      JSON.stringify(live.state.entries) !== JSON.stringify(committedState.entries)
      || JSON.stringify(live.state.translation_shards ?? {}) !== JSON.stringify(committedState.translation_shards ?? {})
      || JSON.stringify(live.state.study_shards ?? {}) !== JSON.stringify(committedState.study_shards ?? {})
    ) {
      // Live remote sidecar contents diverged from what we committed (even if ETag was missing or collided).
      return [];
    }
    // Always protect every asset referenced by the live remote sidecar as well.
    await collectProtectedBookAssets(live.state, referenced);
  }

  const deleted: string[] = [];
  for (const asset of candidates) {
    if (referenced.has(asset)) continue;
    try {
      await shards.deleteShard(asset);
      deleted.push(asset);
    } catch {
      // Best-effort cleanup after sidecar commit succeeds.
    }
  }
  return deleted;
}

export async function externalizeBookShards(params: {
  mergedState: BookState;
  remoteBookHashes: Map<string, string>;
  remoteTransHashes: Map<string, string>;
  remoteStudyHashes?: Map<string, string>;
  remoteBookAssets?: Map<string, string>;
  remoteTransAssets?: Map<string, string>;
  remoteStudyAssets?: Map<string, string>;
  remotePdfHashes?: Map<string, string>;
  remotePdfAssets?: Map<string, string>;
  remotePagesAssets?: Map<string, string>;
  remoteComicBooks?: Set<string>;
  shards?: BookShardTransport;
  chapterThreshold?: number;
  translationThreshold?: number;
  studyThreshold?: number;
  /** Optional list populated with obsolete shard asset names to delete AFTER sidecar upload commits. */
  pendingDeletes?: string[];
}): Promise<BookState> {
  const {
    mergedState,
    remoteBookHashes,
    remoteTransHashes,
    remoteStudyHashes = new Map<string, string>(),
    remoteBookAssets = new Map<string, string>(),
    remoteTransAssets = new Map<string, string>(),
    remoteStudyAssets = new Map<string, string>(),
    remotePdfHashes = new Map<string, string>(),
    remotePdfAssets = new Map<string, string>(),
    remotePagesAssets = new Map<string, string>(),
    remoteComicBooks = new Set<string>(),
    shards,
    chapterThreshold = INLINE_CHAPTER_THRESHOLD,
    translationThreshold = INLINE_TRANSLATION_THRESHOLD,
    studyThreshold = INLINE_STUDY_THRESHOLD,
    pendingDeletes,
  } = params;
  if (!shards) return mergedState;

  const entries: Record<string, BookEntry> = {};
  const deletedBooks = new Set<string>();
  const obsoleteDeletes = new Set<string>();

  for (const [key, entry] of Object.entries(mergedState.entries)) {
    if (key.startsWith('b:') && entry.data === null) {
      deletedBooks.add(entry.book);
      entries[key] = entry;
      continue;
    }
    if (key.startsWith('b:') && entry.data?.kind === 'book') {
      const prevPdfAsset = remotePdfAssets.get(entry.book);
      if (prevPdfAsset && entry.data.pdf_asset && prevPdfAsset !== entry.data.pdf_asset) {
        obsoleteDeletes.add(prevPdfAsset);
      }
      // The comic ZIP was placed by the device that holds it. The pages are
      // not chapter records, so they must not be rewritten as a book shard.
      if (isComicArchiveAsset(entry.data.chapters_asset)) {
        entries[key] = entry;
        continue;
      }
      if (chaptersSerializedLen(entry.data.chapters) >= chapterThreshold) {
        const hash = await sha256Hex(JSON.stringify(entry.data.chapters));
        const prevAsset = remoteBookAssets.get(entry.book);
        const reuseExisting = remoteBookHashes.get(entry.book) === hash && Boolean(prevAsset);
        const asset = reuseExisting
          ? prevAsset!
          : await versionedBookShardAssetName(entry.book, hash);
        if (!reuseExisting) {
          const shard: BookContentShard = {
            version: 1,
            bookId: entry.book,
            contentHash: hash,
            chapters: entry.data.chapters,
          };
          await shards.saveShard(asset, encodeGzipJson(shard));
          if (prevAsset) {
            if (prevAsset !== asset) obsoleteDeletes.add(prevAsset);
          } else {
            const prevHash = remoteBookHashes.get(entry.book);
            if (prevHash) {
              const prevVersioned = await versionedBookShardAssetName(entry.book, prevHash);
              if (prevVersioned !== asset) obsoleteDeletes.add(prevVersioned);
              const prevLegacy = await bookShardAssetName(entry.book);
              if (prevLegacy !== asset) obsoleteDeletes.add(prevLegacy);
            }
          }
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
      } else if (
        (remoteBookHashes.has(entry.book) || remoteBookAssets.has(entry.book))
        && !remoteComicBooks.has(entry.book)
      ) {
        const prevAsset = remoteBookAssets.get(entry.book);
        if (prevAsset) {
          obsoleteDeletes.add(prevAsset);
        } else {
          const prevHash = remoteBookHashes.get(entry.book);
          if (prevHash) obsoleteDeletes.add(await versionedBookShardAssetName(entry.book, prevHash));
          obsoleteDeletes.add(await bookShardAssetName(entry.book));
        }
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
    if (!deletedBooks.has(bookId) && translationsGroupLen(group) >= translationThreshold) {
      const sortedObj: Record<string, BookScopedEntryWire> = {};
      for (const k of Object.keys(group).sort()) sortedObj[k] = group[k];
      const hash = await translationsGroupHash(sortedObj);
      const maxRev = Object.values(sortedObj).reduce((m, e) => Math.max(m, e.revision), 1);
      const prevAsset = remoteTransAssets.get(bookId);
      const reuseExisting = remoteTransHashes.get(bookId) === hash && Boolean(prevAsset);
      const asset = reuseExisting
        ? prevAsset!
        : await versionedTranslationShardAssetName(bookId, hash);
      if (!reuseExisting) {
        const shard: BookTranslationsShard = {
          version: 1,
          bookId,
          translationsHash: hash,
          translations: sortedObj,
        };
        await shards.saveShard(asset, encodeGzipJson(shard));
        if (prevAsset) {
          if (prevAsset !== asset) obsoleteDeletes.add(prevAsset);
        } else {
          const prevHash = remoteTransHashes.get(bookId);
          if (prevHash) {
            const prevVersioned = await versionedTranslationShardAssetName(bookId, prevHash);
            if (prevVersioned !== asset) obsoleteDeletes.add(prevVersioned);
            const prevLegacy = await translationShardAssetName(bookId);
            if (prevLegacy !== asset) obsoleteDeletes.add(prevLegacy);
          }
        }
      }
      translationShards[bookId] = { asset, hash, revision: maxRev };
    } else {
      Object.assign(inlineTranslations, group);
    }
  }

  const previousTransBooks = new Set<string>([
    ...remoteTransHashes.keys(),
    ...remoteTransAssets.keys(),
  ]);
  for (const bookId of previousTransBooks) {
    if (!translationShards[bookId]) {
      const prevAsset = remoteTransAssets.get(bookId);
      if (prevAsset) {
        obsoleteDeletes.add(prevAsset);
      } else {
        const prevHash = remoteTransHashes.get(bookId);
        if (prevHash) obsoleteDeletes.add(await versionedTranslationShardAssetName(bookId, prevHash));
        obsoleteDeletes.add(await translationShardAssetName(bookId));
      }
    }
  }

  const studyByBook = new Map<string, Record<string, BookScopedEntryWire>>();
  for (const [k, v] of Object.entries(mergedState.study ?? {})) {
    const group = studyByBook.get(v.book) ?? {};
    group[k] = v;
    studyByBook.set(v.book, group);
  }
  const inlineStudy: Record<string, BookScopedEntryWire> = {};
  const studyShards: Record<string, TranslationShardRef> = { ...(mergedState.study_shards ?? {}) };
  for (const [bookId, group] of studyByBook) {
    if (!deletedBooks.has(bookId) && translationsGroupLen(group) >= studyThreshold) {
      const sortedObj: Record<string, BookScopedEntryWire> = {};
      for (const k of Object.keys(group).sort()) sortedObj[k] = group[k];
      const hash = await translationsGroupHash(sortedObj);
      const maxRev = Object.values(sortedObj).reduce((m, e) => Math.max(m, e.revision), 1);
      const prevAsset = remoteStudyAssets.get(bookId);
      const reuseExisting = remoteStudyHashes.get(bookId) === hash && Boolean(prevAsset);
      const asset = reuseExisting
        ? prevAsset!
        : await versionedStudyShardAssetName(bookId, hash);
      if (!reuseExisting) {
        const shard: BookStudyShard = {
          version: 1,
          bookId,
          studyHash: hash,
          study: sortedObj,
        };
        await shards.saveShard(asset, encodeGzipJson(shard));
        if (prevAsset) {
          if (prevAsset !== asset) obsoleteDeletes.add(prevAsset);
        } else {
          const prevHash = remoteStudyHashes.get(bookId);
          if (prevHash) {
            const prevVersioned = await versionedStudyShardAssetName(bookId, prevHash);
            if (prevVersioned !== asset) obsoleteDeletes.add(prevVersioned);
            const prevLegacy = await studyShardAssetName(bookId);
            if (prevLegacy !== asset) obsoleteDeletes.add(prevLegacy);
          }
        }
      }
      studyShards[bookId] = { asset, hash, revision: maxRev };
    } else {
      Object.assign(inlineStudy, group);
    }
  }

  const previousStudyBooks = new Set<string>([
    ...remoteStudyHashes.keys(),
    ...remoteStudyAssets.keys(),
  ]);
  for (const bookId of previousStudyBooks) {
    if (!studyShards[bookId]) {
      const prevAsset = remoteStudyAssets.get(bookId);
      if (prevAsset) {
        obsoleteDeletes.add(prevAsset);
      } else {
        const prevHash = remoteStudyHashes.get(bookId);
        if (prevHash) obsoleteDeletes.add(await versionedStudyShardAssetName(bookId, prevHash));
        obsoleteDeletes.add(await studyShardAssetName(bookId));
      }
    }
  }

  for (const bookId of deletedBooks) {
    delete translationShards[bookId];
    delete studyShards[bookId];
    if (remoteBookHashes.has(bookId) || remoteBookAssets.has(bookId)) {
      const prevAsset = remoteBookAssets.get(bookId);
      if (prevAsset) {
        obsoleteDeletes.add(prevAsset);
      } else if (remoteComicBooks.has(bookId)) {
        obsoleteDeletes.add(await comicShardAssetName(bookId));
      } else {
        const prevHash = remoteBookHashes.get(bookId);
        if (prevHash) obsoleteDeletes.add(await versionedBookShardAssetName(bookId, prevHash));
        obsoleteDeletes.add(await bookShardAssetName(bookId));
      }
    }
    if (remoteTransHashes.has(bookId) || remoteTransAssets.has(bookId)) {
      const prevAsset = remoteTransAssets.get(bookId);
      if (prevAsset) {
        obsoleteDeletes.add(prevAsset);
      } else {
        const prevHash = remoteTransHashes.get(bookId);
        if (prevHash) obsoleteDeletes.add(await versionedTranslationShardAssetName(bookId, prevHash));
        obsoleteDeletes.add(await translationShardAssetName(bookId));
      }
    }
    if (remoteStudyHashes.has(bookId) || remoteStudyAssets.has(bookId)) {
      const prevAsset = remoteStudyAssets.get(bookId);
      if (prevAsset) {
        obsoleteDeletes.add(prevAsset);
      } else {
        const prevHash = remoteStudyHashes.get(bookId);
        if (prevHash) obsoleteDeletes.add(await versionedStudyShardAssetName(bookId, prevHash));
        obsoleteDeletes.add(await studyShardAssetName(bookId));
      }
    }
    if (remotePdfHashes.has(bookId) || remotePdfAssets.has(bookId)) {
      const prevPdfAsset = remotePdfAssets.get(bookId);
      if (prevPdfAsset) {
        obsoleteDeletes.add(prevPdfAsset);
      } else {
        const prevPdfHash = remotePdfHashes.get(bookId);
        if (prevPdfHash) obsoleteDeletes.add(await versionedOriginalFileAssetName(bookId, 'pdf', prevPdfHash));
        obsoleteDeletes.add(await pdfShardAssetName(bookId));
      }
    }
    const prevPagesAsset = remotePagesAssets.get(bookId);
    if (prevPagesAsset) {
      obsoleteDeletes.add(prevPagesAsset);
    }
    obsoleteDeletes.add(await pagePackAssetName(bookId));
  }

  if (pendingDeletes) {
    for (const asset of obsoleteDeletes) {
      if (!pendingDeletes.includes(asset)) pendingDeletes.push(asset);
    }
  }

  return {
    version: 1,
    entries,
    translations: inlineTranslations,
    translation_shards: translationShards,
    ...(Object.keys(inlineStudy).length ? { study: inlineStudy } : {}),
    ...(Object.keys(studyShards).length ? { study_shards: studyShards } : {}),
    ...(mergedState.glossary !== undefined ? { glossary: mergedState.glossary } : {}),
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
  // Cache local original file digests computed in the upload pass so the download
  // pass does not re-read and re-hash multi-MB PDFs/EPUBs a second time per sync.
  const localHashCache = new Map<string, string>();
  for (const bookId of await listLocalFiles()) {
    const entry = mergedState.entries[`b:${bookId}`];
    if (entry?.data?.kind !== 'book') continue;
    const local = await readLocalFile(bookId);
    if (!local || local.bytes.byteLength === 0) continue;
    const lowerExt = local.ext.toLowerCase();
    if (!/^[a-z0-9]{1,8}$/.test(lowerExt)) continue;
    const hash = await sha256Hex(local.bytes);
    localHashCache.set(bookId, hash);
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(entry.data.meta) as Record<string, unknown>;
    } catch {
      continue;
    }
    const pdf = lowerExt === 'pdf';
    const recordedHash = pdf
      ? entry.data.pdf_hash
      : (typeof meta.originalHash === 'string' ? meta.originalHash : undefined);
    const recordedAsset = pdf
      ? entry.data.pdf_asset
      : (typeof meta.originalAsset === 'string' ? meta.originalAsset : undefined);
    const reuseExisting =
      recordedHash === hash
      && typeof recordedAsset === 'string'
      && await isAllowedOriginalFileAssetName(bookId, lowerExt, recordedAsset, hash);
    if (!reuseExisting) {
      const asset = await versionedOriginalFileAssetName(bookId, lowerExt, hash);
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
    const hasMetaOriginal = Boolean(assetFromMeta && hashFromMeta);
    const asset = hasMetaOriginal ? assetFromMeta : (entry.data.pdf_asset ?? '');
    const expectedHash = hasMetaOriginal ? hashFromMeta : (entry.data.pdf_hash ?? '');
    if (!asset || !expectedHash || (!asset.startsWith('plip-file-v2-') && !asset.startsWith('plip-pdf-v1-'))) continue;
    const ext = asset.startsWith('plip-pdf-v1-') ? 'pdf' : (asset.split('.').pop()?.toLowerCase() ?? '');
    if (!(await isAllowedOriginalFileAssetName(entry.book, ext, asset, expectedHash))) continue;
    const cachedLocalHash = localHashCache.get(entry.book);
    if (cachedLocalHash === expectedHash) continue;
    if (cachedLocalHash === undefined) {
      const local = await readLocalFile(entry.book);
      if (local && await sha256Hex(local.bytes) === expectedHash) continue;
    }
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
      const obj = val as Record<string, unknown>;
      if (typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)) {
        return Math.max(1, Math.trunc(obj.updatedAt));
      }
      if (typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt)) {
        return Math.max(1, Math.trunc(obj.createdAt));
      }
      let maxTs = 1;
      for (const child of Object.values(obj)) {
        if (!child || typeof child !== 'object' || Array.isArray(child)) continue;
        const childObj = child as { updatedAt?: unknown; createdAt?: unknown };
        const ts =
          typeof childObj.updatedAt === 'number' && Number.isFinite(childObj.updatedAt)
            ? childObj.updatedAt
            : typeof childObj.createdAt === 'number' && Number.isFinite(childObj.createdAt)
              ? childObj.createdAt
              : 1;
        if (ts > maxTs) maxTs = Math.trunc(ts);
      }
      return Math.max(1, maxTs);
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
    case 'study':
    case 'glossary':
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

export async function computeRecordSyncFingerprint(record: LibraryRecord): Promise<string | null> {
  if (record.kind === 'book' || record.kind === 'annotation' || record.kind === 'bookmark') {
    const entry = toBookEntry(record);
    return entry ? sha256Hex(stableEntryFingerprintInput(entry)) : null;
  }
  return sha256Hex(JSON.stringify(record.value));
}

export interface BookMergeResult {
  mergedState: BookState;
  changedRemote: boolean;
  apply: LibraryChanges;
  nextBaseline: SyncBaseline;
  sent: SyncFingerprints;
}

export function mergeChapterTranslationJson(
  key: string,
  remoteRaw: string,
  localRaw: string,
  preferLocal: boolean,
): string | null {
  if (key.endsWith(':preferences')) return null;
  if (key.endsWith(':packs')) {
    try {
      const remote = JSON.parse(remoteRaw) as unknown;
      const local = JSON.parse(localRaw) as unknown;
      if (
        !remote || typeof remote !== 'object' || Array.isArray(remote)
        || !local || typeof local !== 'object' || Array.isArray(local)
      ) {
        return null;
      }
      const remoteMap = remote as Record<string, unknown>;
      const localMap = local as Record<string, unknown>;
      if (Object.keys(remoteMap).length === 0 || Object.keys(localMap).length === 0) {
        return null;
      }
      const entryTs = (entry: unknown): number => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 0;
        const obj = entry as { updatedAt?: unknown; createdAt?: unknown };
        if (typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)) return obj.updatedAt;
        if (typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt)) return obj.createdAt;
        return 0;
      };
      const merged: Record<string, unknown> = {};
      const packIds = Array.from(new Set([...Object.keys(remoteMap), ...Object.keys(localMap)])).sort();
      for (const packId of packIds) {
        const rVal = remoteMap[packId];
        const lVal = localMap[packId];
        const rValid = rVal !== null && typeof rVal === 'object' && !Array.isArray(rVal);
        const lValid = lVal !== null && typeof lVal === 'object' && !Array.isArray(lVal);
        if (rValid && lValid) {
          const rTs = entryTs(rVal);
          const lTs = entryTs(lVal);
          if (lTs > rTs) merged[packId] = lVal;
          else if (rTs > lTs) merged[packId] = rVal;
          else merged[packId] = preferLocal ? lVal : rVal;
        } else if (lValid) {
          merged[packId] = lVal;
        } else if (rValid) {
          merged[packId] = rVal;
        }
      }
      return Object.keys(merged).length > 0 ? JSON.stringify(merged) : null;
    } catch {
      return null;
    }
  }
  try {
    const remote = JSON.parse(remoteRaw) as Record<string, unknown>;
    const local = JSON.parse(localRaw) as Record<string, unknown>;
    if (!remote || typeof remote !== 'object' || !local || typeof local !== 'object') return null;
    if (typeof remote.signature !== 'string' || !remote.signature || remote.signature !== local.signature) {
      return null;
    }
    const remoteParas = remote.paragraphs as Record<string, unknown> | undefined;
    const localParas = local.paragraphs as Record<string, unknown> | undefined;
    if (!remoteParas || typeof remoteParas !== 'object' || !localParas || typeof localParas !== 'object') {
      return null;
    }
    const hasText = (map: Record<string, unknown>) =>
      Object.values(map).some((v) => typeof v === 'string' && v.trim().length > 0);
    if (!hasText(remoteParas) || !hasText(localParas)) return null;
    const primary = preferLocal ? local : remote;
    const primaryParas = preferLocal ? localParas : remoteParas;
    const secondaryParas = preferLocal ? remoteParas : localParas;
    const mergedParas: Record<string, string> = {};
    for (const [idx, val] of Object.entries(secondaryParas)) {
      if (typeof val === 'string' && val.trim().length > 0) mergedParas[idx] = val;
    }
    for (const [idx, val] of Object.entries(primaryParas)) {
      if (typeof val === 'string' && val.trim().length > 0) mergedParas[idx] = val;
    }
    const maxUpdated = Math.max(
      typeof remote.updatedAt === 'number' ? remote.updatedAt : 0,
      typeof local.updatedAt === 'number' ? local.updatedAt : 0,
    );
    return JSON.stringify({
      ...primary,
      ...(maxUpdated > 0 ? { updatedAt: maxUpdated } : {}),
      paragraphs: mergedParas,
    });
  } catch {
    return null;
  }
}

export function mergeChapterStudyJson(
  key: string,
  remoteRaw: string,
  localRaw: string,
  preferLocal: boolean,
): string | null {
  if (key.endsWith(':preferences')) return null;
  try {
    const remote = JSON.parse(remoteRaw) as Record<string, unknown>;
    const local = JSON.parse(localRaw) as Record<string, unknown>;
    if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return null;
    if (!local || typeof local !== 'object' || Array.isArray(local)) return null;
    if (typeof remote.signature !== 'string' || !remote.signature || remote.signature !== local.signature) {
      return null;
    }
    if (typeof remote.version !== 'number' || remote.version !== local.version) {
      return null;
    }
    if (
      typeof remote.explanationLanguage !== 'string'
      || !remote.explanationLanguage
      || remote.explanationLanguage !== local.explanationLanguage
    ) {
      return null;
    }
    const remoteParas = remote.paragraphs as Record<string, unknown> | undefined;
    const localParas = local.paragraphs as Record<string, unknown> | undefined;
    if (
      !remoteParas || typeof remoteParas !== 'object' || Array.isArray(remoteParas)
      || !localParas || typeof localParas !== 'object' || Array.isArray(localParas)
    ) {
      return null;
    }
    const hasEntries = (map: Record<string, unknown>) =>
      Object.values(map).some((v) => v !== null && typeof v === 'object' && !Array.isArray(v));
    if (!hasEntries(remoteParas) || !hasEntries(localParas)) return null;
    const primary = preferLocal ? local : remote;
    const primaryParas = preferLocal ? localParas : remoteParas;
    const secondaryParas = preferLocal ? remoteParas : localParas;
    const mergedParas: Record<string, unknown> = {};
    for (const [idx, val] of Object.entries(secondaryParas)) {
      if (val !== null && typeof val === 'object' && !Array.isArray(val)) mergedParas[idx] = val;
    }
    for (const [idx, val] of Object.entries(primaryParas)) {
      if (val !== null && typeof val === 'object' && !Array.isArray(val)) mergedParas[idx] = val;
    }
    const maxUpdated = Math.max(
      typeof remote.updatedAt === 'number' && Number.isFinite(remote.updatedAt) ? remote.updatedAt : 0,
      typeof local.updatedAt === 'number' && Number.isFinite(local.updatedAt) ? local.updatedAt : 0,
    );
    return JSON.stringify({
      ...primary,
      ...(maxUpdated > 0 ? { updatedAt: maxUpdated } : {}),
      paragraphs: mergedParas,
    });
  } catch {
    return null;
  }
}

export function mergeBookGlossaryJson(
  remoteRaw: string,
  localRaw: string,
  preferLocal: boolean,
): string | null {
  try {
    const remote = JSON.parse(remoteRaw) as Record<string, unknown>;
    const local = JSON.parse(localRaw) as Record<string, unknown>;
    if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return null;
    if (!local || typeof local !== 'object' || Array.isArray(local)) return null;
    const cleanEntries = (raw: unknown): Array<{ source: string; target: string }> => {
      if (!Array.isArray(raw)) return [];
      const seen = new Set<string>();
      const out: Array<{ source: string; target: string }> = [];
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as { source?: unknown; target?: unknown };
        if (typeof obj.source !== 'string' || typeof obj.target !== 'string') continue;
        const source = obj.source.trim();
        const target = obj.target.trim();
        if (!source || !target) continue;
        const key = source.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ source, target });
      }
      return out;
    };
    const remoteEntries = cleanEntries(remote.entries);
    const localEntries = cleanEntries(local.entries);
    if (remoteEntries.length === 0 || localEntries.length === 0) return null;
    const primary = preferLocal ? localEntries : remoteEntries;
    const secondary = preferLocal ? remoteEntries : localEntries;
    const seen = new Set<string>();
    const merged: Array<{ source: string; target: string }> = [];
    for (const entry of primary) {
      const key = entry.source.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
      if (merged.length >= 60) break;
    }
    if (merged.length < 60) {
      for (const entry of secondary) {
        const key = entry.source.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(entry);
        if (merged.length >= 60) break;
      }
    }
    const maxUpdated = Math.max(
      typeof remote.updatedAt === 'number' && Number.isFinite(remote.updatedAt) ? remote.updatedAt : 0,
      typeof local.updatedAt === 'number' && Number.isFinite(local.updatedAt) ? local.updatedAt : 0,
    );
    return JSON.stringify({
      ...(maxUpdated > 0 ? { updatedAt: maxUpdated } : {}),
      entries: merged,
    });
  } catch {
    return null;
  }
}

function normalizeBookStateForCompare(state: BookState): BookState {
  return {
    version: 1,
    entries: state.entries,
    translations: state.translations,
    translation_shards: state.translation_shards ?? {},
    ...(state.study && Object.keys(state.study).length ? { study: state.study } : {}),
    ...(state.study_shards && Object.keys(state.study_shards).length ? { study_shards: state.study_shards } : {}),
    ...(state.glossary !== undefined ? { glossary: state.glossary } : {}),
  };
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
  const mergedStudy: Record<string, BookScopedEntryWire> = { ...(remoteState.study ?? {}) };
  let mergedGlossary: BookScopedEntryWire | undefined =
    remoteState.glossary ? { ...remoteState.glossary } : undefined;
  const merged: BookState = {
    version: 1,
    entries: { ...remoteState.entries },
    translations: { ...remoteState.translations },
    translation_shards: { ...remoteState.translation_shards },
    ...(remoteState.study_shards && Object.keys(remoteState.study_shards).length
      ? { study_shards: { ...remoteState.study_shards } }
      : {}),
  };

  // Collect book records, translations, study annotations, and glossary.
  const localMain = new Map<string, BookEntry>();
  const localTranslations = new Map<string, BookScopedEntryWire>();
  const localStudy = new Map<string, BookScopedEntryWire>();
  let localGlossary: { key: string; entry: BookScopedEntryWire } | null = null;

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
    } else if (record.kind === 'study') {
      if (!localPrivateBooks.has(record.bookId) && localEntries.has('b:' + record.bookId)) {
        const value = JSON.stringify(record.value);
        localStudy.set(record.key, {
          book: record.bookId,
          revision: jsonRevisionHint(value),
          value,
        });
      }
    } else if (record.kind === 'glossary') {
      if (!localPrivateBooks.has(record.bookId) && localEntries.has('b:' + record.bookId)) {
        const value = JSON.stringify(record.value);
        localGlossary = {
          key: record.key,
          entry: {
            book: record.bookId,
            revision: jsonRevisionHint(value),
            value,
          },
        };
      }
    }
  }

  // Unstored cloud books (such as comic archives) never land in the local web
  // database. Track their IDs so neither the book nor its child annotations,
  // bookmarks, or translations enter the baseline or get falsely tombstoned.
  const unstoredBooks = new Set<string>();
  for (const [key, entry] of Object.entries(merged.entries)) {
    if (
      key.startsWith('b:')
      && !localMain.has(key)
      && !localPrivateBooks.has(entry.book)
      && isUnstoredCloudBook(entry.data)
    ) {
      unstoredBooks.add(entry.book);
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
      baseRecords[key]
      && remoteEntry
      && remoteEntry.data !== null
      && !isUnstoredCloudBook(remoteEntry.data)
      && !unstoredBooks.has(remoteEntry.book)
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
    // A comic archive never lands in the web library. Recording it or its child
    // bookmarks/annotations in the baseline would look like a local deletion on
    // the next sync and tombstone them.
    if (isUnstoredCloudBook(entry.data) || unstoredBooks.has(entry.book)) continue;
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
    if (unstoredBooks.has(bookId)) continue;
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
        if (remoteFp !== localFp) {
          const skipPacksUnion = Boolean(baseFp && baseFp === remoteFp && transKey.endsWith(':packs'));
          const combined = skipPacksUnion
            ? null
            : mergeChapterTranslationJson(transKey, remoteEntry.value, localEntry.value, localWins);
          if (combined !== null) {
            const combinedFp = await sha256Hex(combined);
            if (combinedFp !== remoteFp) {
              merged.translations[transKey] = {
                ...localEntry,
                revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now),
                value: combined,
              };
              sent[syncKey] = combinedFp;
            }
          } else if (localWins) {
            merged.translations[transKey] = {
              ...localEntry,
              revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now),
            };
            sent[syncKey] = localFp;
          }
        }
      }
    } else if (remoteEntry && remoteEntry.value !== null && baseRecords[syncKey]) {
      // Locally deleted translation that existed at baseline: tombstone when unchanged remotely.
      const remoteFp = await sha256Hex(remoteEntry.value);
      if (remoteFp === baseRecords[syncKey]) {
        merged.translations[transKey] = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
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

  // 3. Book-scoped study preferences & chapter study annotations
  const studyKeys = new Set<string>([
    ...Object.keys(mergedStudy),
    ...localStudy.keys(),
  ]);
  for (const studyKey of studyKeys) {
    const syncKey = 's:' + studyKey;
    const remoteEntry = mergedStudy[studyKey];
    const localEntry = localStudy.get(studyKey);
    const bookId = localEntry?.book ?? remoteEntry?.book ?? parseStudyBookId(studyKey) ?? '';
    if (!bookId || localPrivateBooks.has(bookId) || deletedBooks.has(bookId)) {
      if (remoteEntry && deletedBooks.has(bookId) && remoteEntry.value !== null) {
        mergedStudy[studyKey] = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
      }
      continue;
    }
    if (unstoredBooks.has(bookId)) continue;
    if (localEntry?.value != null) {
      const localFp = await sha256Hex(localEntry.value);
      const baseFp = baseRecords[syncKey];
      const localChanged = baseFp !== localFp;
      if (!remoteEntry || remoteEntry.value === null) {
        if (!remoteEntry || !baseFp || localChanged) {
          mergedStudy[studyKey] = { ...localEntry, revision: Math.max(localEntry.revision, now) };
          sent[syncKey] = localFp;
        }
      } else if (localChanged) {
        const remoteFp = await sha256Hex(remoteEntry.value);
        const localWins = !baseFp
          ? localEntry.revision >= remoteEntry.revision
          : baseFp === remoteFp || localEntry.revision >= remoteEntry.revision;
        if (remoteFp !== localFp) {
          const combined = mergeChapterStudyJson(studyKey, remoteEntry.value, localEntry.value, localWins);
          if (combined !== null) {
            const combinedFp = await sha256Hex(combined);
            if (combinedFp !== remoteFp) {
              mergedStudy[studyKey] = {
                ...localEntry,
                revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now),
                value: combined,
              };
              sent[syncKey] = combinedFp;
            }
          } else if (localWins) {
            mergedStudy[studyKey] = {
              ...localEntry,
              revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now),
            };
            sent[syncKey] = localFp;
          }
        }
      }
    } else if (remoteEntry && remoteEntry.value !== null && baseRecords[syncKey]) {
      const remoteFp = await sha256Hex(remoteEntry.value);
      if (remoteFp === baseRecords[syncKey]) {
        mergedStudy[studyKey] = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
      }
    }
    const finalEntry = mergedStudy[studyKey];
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
            kind: 'study',
            bookId: finalEntry.book,
            key: studyKey,
            value: JSON.parse(finalEntry.value),
          });
        } catch {
          // ignore invalid json
        }
      }
    }
  }

  // 4. Book-scoped glossary
  if (localGlossary || mergedGlossary) {
    const remoteEntry = mergedGlossary;
    const localEntry = localGlossary?.entry;
    const bookId = localEntry?.book ?? remoteEntry?.book ?? (localGlossary ? parseGlossaryBookId(localGlossary.key) : null) ?? '';
    const glossaryKey = localGlossary?.key ?? (bookId ? `book_glossary_v1:${Array.from(bookId).length}:${bookId}` : '');
    if (bookId && glossaryKey) {
      const syncKey = 'g:' + glossaryKey;
      if (localPrivateBooks.has(bookId) || deletedBooks.has(bookId)) {
        if (remoteEntry && deletedBooks.has(bookId) && remoteEntry.value !== null) {
          mergedGlossary = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
        }
      } else if (!unstoredBooks.has(bookId)) {
        if (localEntry?.value != null) {
          const localFp = await sha256Hex(localEntry.value);
          const baseFp = baseRecords[syncKey];
          const localChanged = baseFp !== localFp;
          if (!remoteEntry || remoteEntry.value === null) {
            if (!remoteEntry || !baseFp || localChanged) {
              mergedGlossary = { ...localEntry, revision: Math.max(localEntry.revision, now) };
              sent[syncKey] = localFp;
            }
          } else if (localChanged) {
            const remoteFp = await sha256Hex(remoteEntry.value);
            const localWins = !baseFp
              ? localEntry.revision >= remoteEntry.revision
              : baseFp === remoteFp || localEntry.revision >= remoteEntry.revision;
            if (remoteFp !== localFp) {
              const combined = mergeBookGlossaryJson(remoteEntry.value, localEntry.value, localWins);
              if (combined !== null) {
                const combinedFp = await sha256Hex(combined);
                if (combinedFp !== remoteFp) {
                  mergedGlossary = {
                    ...localEntry,
                    revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now),
                    value: combined,
                  };
                  sent[syncKey] = combinedFp;
                }
              } else if (localWins) {
                mergedGlossary = {
                  ...localEntry,
                  revision: Math.max(localEntry.revision, remoteEntry.revision + 1, now),
                };
                sent[syncKey] = localFp;
              }
            }
          }
        } else if (remoteEntry && remoteEntry.value !== null && baseRecords[syncKey]) {
          const remoteFp = await sha256Hex(remoteEntry.value);
          if (remoteFp === baseRecords[syncKey]) {
            mergedGlossary = { ...remoteEntry, revision: Math.max(remoteEntry.revision + 1, now), value: null };
          }
        }
        if (mergedGlossary) {
          if (mergedGlossary.value === null) {
            if (localEntries.has(syncKey)) apply.set(syncKey, null);
          } else {
            const fp = await sha256Hex(mergedGlossary.value);
            nextRecords[syncKey] = fp;
            const localFp = localEntry?.value != null ? await sha256Hex(localEntry.value) : null;
            if (localFp !== fp) {
              try {
                apply.set(syncKey, {
                  kind: 'glossary',
                  bookId: mergedGlossary.book,
                  key: glossaryKey,
                  value: JSON.parse(mergedGlossary.value),
                });
              } catch {
                // ignore invalid json
              }
            }
          }
        }
      }
    }
  }

  if (Object.keys(mergedStudy).length) merged.study = mergedStudy;
  if (mergedGlossary !== undefined) merged.glossary = mergedGlossary;

  const changedRemote =
    JSON.stringify(normalizeBookStateForCompare(merged)) !==
    JSON.stringify(normalizeBookStateForCompare(remoteState));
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
