import { invoke } from '@tauri-apps/api/core';
import { isTauriApp } from '../native/tauriBridge';
import {
  DEFAULT_TRANSLATION_PACK_ID,
  isValidTranslationPackId,
  normalizeTranslationEngine,
  type BookTranslationPreferences,
  type ChapterTranslation,
  type DefaultTranslationPreferences,
  type TranslationGlossaryEntry,
  type TranslationLanguage,
  type TranslationPackMeta,
} from '../ai/translationTypes';
import type { BookStudyPreferences, ChapterStudyAnnotations } from '../ai/studyAnnotations';
import {
  getKV,
  getKvPrefixStats,
  notifyLocalLibraryMutation,
  setKV,
  setKvBatch,
  type KvPrefixEntryStat,
} from './dbCore';

const DEFAULT_TRANSLATION_PREFERENCES_KEY = 'default_translation_preferences_v1';
const DESKTOP_COMPUTE_JOBS_KEY = 'desktop_compute_jobs_v1';

export function getDefaultTranslationPreferences() {
  return getKV<DefaultTranslationPreferences>(DEFAULT_TRANSLATION_PREFERENCES_KEY);
}

export async function saveDefaultTranslationPreferences(preferences: DefaultTranslationPreferences) {
  await setKV(DEFAULT_TRANSLATION_PREFERENCES_KEY, preferences);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('plip:translation-defaults-changed'));
  }
}

export function getDesktopComputeJobsStore() {
  return getKV<unknown>(DESKTOP_COMPUTE_JOBS_KEY);
}

export async function saveDesktopComputeJobsStore(store: unknown) {
  await setKV(DESKTOP_COMPUTE_JOBS_KEY, store);
}

export function bookTranslationPrefix(bookId: string) {
  return `book_translation_v1:${Array.from(bookId).length}:${bookId}:`;
}

export interface BookTranslationLanguageStat {
  language: TranslationLanguage;
  chapters: number;
  bytes: number;
}

export interface BookTranslationPackStat {
  language: TranslationLanguage;
  packId: string;
  chapters: number;
  bytes: number;
  meta?: TranslationPackMeta;
}

function bookTranslationPacksKey(bookId: string): string {
  return `${bookTranslationPrefix(bookId)}packs`;
}

export function chapterTranslationKey(
  bookId: string,
  chapterIndex: number,
  language: TranslationLanguage,
  packId?: string,
): string {
  const prefix = bookTranslationPrefix(bookId);
  if (!packId || packId === DEFAULT_TRANSLATION_PACK_ID) {
    return `${prefix}${language}:${chapterIndex}`;
  }
  if (!isValidTranslationPackId(packId)) {
    throw new Error(`Invalid translation packId: ${packId}`);
  }
  return `${prefix}pack:${packId}:${language}:${chapterIndex}`;
}

function parseBookTranslationEntrySuffix(
  rest: string,
): { packId: string; language: TranslationLanguage; chapterIndex: number } | null {
  if (!rest || rest === 'preferences' || rest === 'packs') return null;
  if (rest.startsWith('pack:')) {
    const afterPack = rest.slice('pack:'.length);
    const firstSep = afterPack.indexOf(':');
    if (firstSep <= 0) return null;
    const packId = afterPack.slice(0, firstSep);
    if (!isValidTranslationPackId(packId) || packId === DEFAULT_TRANSLATION_PACK_ID) return null;
    const langAndCh = afterPack.slice(firstSep + 1);
    const lastSep = langAndCh.lastIndexOf(':');
    if (lastSep <= 0) return null;
    const language = langAndCh.slice(0, lastSep);
    const chPart = langAndCh.slice(lastSep + 1);
    if (!language || language.includes(':') || !/^\d+$/.test(chPart)) return null;
    return { packId, language: language as TranslationLanguage, chapterIndex: Number(chPart) };
  }
  const sep = rest.lastIndexOf(':');
  if (sep <= 0) return null;
  const language = rest.slice(0, sep);
  const chPart = rest.slice(sep + 1);
  if (!language || language.includes(':') || !/^\d+$/.test(chPart)) return null;
  return {
    packId: DEFAULT_TRANSLATION_PACK_ID,
    language: language as TranslationLanguage,
    chapterIndex: Number(chPart),
  };
}

function isEmptyChapterTranslation(entry: ChapterTranslation | undefined): boolean {
  if (!entry || typeof entry !== 'object') return true;
  if (typeof entry.signature !== 'string' || !entry.signature.trim()) return true;
  if (!entry.paragraphs || typeof entry.paragraphs !== 'object') return true;
  return !Object.values(entry.paragraphs).some(
    (text) => typeof text === 'string' && text.trim().length > 0,
  );
}

interface RawTranslationPackGroup {
  language: TranslationLanguage;
  packId: string;
  chapters: number;
  bytes: number;
  sampleKey: string;
}

const CLEARED_CHAPTER_MAX_CHECK_BYTES = 256;

async function collectBookTranslationPackGroups(bookId: string): Promise<RawTranslationPackGroup[]> {
  if (!bookId) return [];
  const prefix = bookTranslationPrefix(bookId);
  const rows = await getKvPrefixStats(prefix);
  if (rows.length === 0) return [];

  type ParsedRow = {
    row: KvPrefixEntryStat;
    packId: string;
    language: TranslationLanguage;
    chapterIndex: number;
  };
  const parsedRows: ParsedRow[] = [];
  for (const row of rows) {
    if (!row.key.startsWith(prefix)) continue;
    const parsed = parseBookTranslationEntrySuffix(row.key.slice(prefix.length));
    if (!parsed) continue;
    parsedRows.push({ row, ...parsed });
  }
  if (parsedRows.length === 0) return [];

  // Deleted chapters are cleared in place with `{ signature: '', paragraphs: {}, updatedAt }`,
  // which serializes to ~58 bytes. Inspect only small rows so full chapters skip KV reads.
  const emptyFlags = await Promise.all(
    parsedRows.map(async ({ row }) => {
      if (row.bytes > CLEARED_CHAPTER_MAX_CHECK_BYTES) return false;
      const entry = await getKV<ChapterTranslation>(row.key).catch(() => undefined);
      return isEmptyChapterTranslation(entry);
    }),
  );

  const groups = new Map<string, RawTranslationPackGroup>();
  for (let i = 0; i < parsedRows.length; i += 1) {
    if (emptyFlags[i]) continue;
    const { row, packId, language } = parsedRows[i];
    const groupKey = `${packId}|${language}`;
    const prev = groups.get(groupKey);
    if (prev) {
      prev.chapters += 1;
      prev.bytes += row.bytes;
    } else {
      groups.set(groupKey, {
        language,
        packId,
        chapters: 1,
        bytes: row.bytes,
        sampleKey: row.key,
      });
    }
  }
  return Array.from(groups.values());
}

const pendingTranslationPacksMutation = new Map<string, Promise<unknown>>();

function serializeTranslationPacksMutation<T>(bookId: string, fn: () => Promise<T>): Promise<T> {
  const prev = pendingTranslationPacksMutation.get(bookId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(() => undefined, () => undefined);
  pendingTranslationPacksMutation.set(bookId, tracked);
  void tracked.finally(() => {
    if (pendingTranslationPacksMutation.get(bookId) === tracked) {
      pendingTranslationPacksMutation.delete(bookId);
    }
  });
  return next;
}

export async function getBookTranslationPacks(
  bookId: string,
): Promise<Record<string, TranslationPackMeta>> {
  if (!bookId) return {};
  const raw = await getKV<Record<string, TranslationPackMeta>>(bookTranslationPacksKey(bookId));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, TranslationPackMeta> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const packId = typeof value.packId === 'string' && value.packId ? value.packId : key;
    if (typeof value.language !== 'string' || typeof value.engine !== 'string') continue;
    out[key] = { ...value, packId };
  }
  return out;
}

export async function saveBookTranslationPackMeta(
  bookId: string,
  meta: TranslationPackMeta,
): Promise<void> {
  if (!bookId || !meta?.packId) return;
  if (meta.packId !== DEFAULT_TRANSLATION_PACK_ID && !isValidTranslationPackId(meta.packId)) {
    throw new Error(`Invalid translation packId: ${meta.packId}`);
  }
  await serializeTranslationPacksMutation(bookId, async () => {
    const existing = await getBookTranslationPacks(bookId);
    const prev = existing[meta.packId];
    const now = Date.now();
    const resolvedModel = meta.model ?? prev?.model;
    const resolvedGlossaryCount =
      meta.glossaryCount !== undefined ? meta.glossaryCount : prev?.glossaryCount;
    const nextEntry: TranslationPackMeta = {
      packId: meta.packId,
      language: meta.language,
      engine: meta.engine,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedGlossaryCount !== undefined ? { glossaryCount: resolvedGlossaryCount } : {}),
      createdAt:
        prev?.createdAt && prev.createdAt > 0
          ? Math.min(prev.createdAt, meta.createdAt || prev.createdAt)
          : (meta.createdAt || now),
      updatedAt: Math.max(prev?.updatedAt ?? 0, meta.updatedAt || now),
    };
    await setKV(bookTranslationPacksKey(bookId), {
      ...existing,
      [meta.packId]: nextEntry,
    });
  });
  notifyLocalLibraryMutation('translation.updated', bookId);
}

/**
 * Clear every chapter translation stored under `(bookId, language, packId)`,
 * remove the pack's registry metadata, and reset `activePackByLanguage` if it
 * pointed at this pack. Chapters are cleared in place via `setKV` with an empty
 * stub (`signature: ''`, `paragraphs: {}`) so deletion works uniformly across
 * native SQLite (`db_set_kv`), Web IndexedDB, and cloud LWW sync.
 */
export async function deleteBookTranslationPack(
  bookId: string,
  language: TranslationLanguage,
  packId: string,
): Promise<void> {
  if (!bookId || !language) return;
  const isDefault = !packId || packId === DEFAULT_TRANSLATION_PACK_ID;
  if (!isDefault && !isValidTranslationPackId(packId)) return;

  const prefix = bookTranslationPrefix(bookId);
  const chapterPrefix = isDefault
    ? `${prefix}${language}:`
    : `${prefix}pack:${packId}:${language}:`;
  const rows = await getKvPrefixStats(chapterPrefix);
  const now = Date.now();
  const clearedStub: ChapterTranslation = {
    signature: '',
    paragraphs: {},
    updatedAt: now,
  };

  const clearedEntries: Array<{ key: string; value: ChapterTranslation }> = [];
  for (const row of rows) {
    if (!row.key.startsWith(chapterPrefix)) continue;
    const chPart = row.key.slice(chapterPrefix.length);
    if (!/^\d+$/.test(chPart)) continue;
    clearedEntries.push({ key: row.key, value: clearedStub });
  }
  await setKvBatch(clearedEntries);

  await serializeTranslationPacksMutation(bookId, async () => {
    const existing = await getBookTranslationPacks(bookId);
    let changed = false;
    const nextMap: Record<string, TranslationPackMeta> = { ...existing };
    if (isDefault) {
      const defaultLangKey = `${DEFAULT_TRANSLATION_PACK_ID}:${language}`;
      if (defaultLangKey in nextMap) {
        delete nextMap[defaultLangKey];
        changed = true;
      }
      if (nextMap[DEFAULT_TRANSLATION_PACK_ID]?.language === language) {
        delete nextMap[DEFAULT_TRANSLATION_PACK_ID];
        changed = true;
      }
    } else if (packId in nextMap) {
      delete nextMap[packId];
      changed = true;
    }
    if (changed) {
      await setKV(bookTranslationPacksKey(bookId), nextMap);
    }
  });

  const prefs = await getBookTranslationPreferences(bookId);
  const targetPackId = isDefault ? DEFAULT_TRANSLATION_PACK_ID : packId;
  if (prefs?.activePackByLanguage?.[language] === targetPackId) {
    const nextActive = { ...prefs.activePackByLanguage };
    delete nextActive[language];
    const nextPrefs: BookTranslationPreferences = { ...prefs };
    if (Object.keys(nextActive).length > 0) {
      nextPrefs.activePackByLanguage = nextActive;
    } else {
      delete nextPrefs.activePackByLanguage;
    }
    await setKV(bookTranslationPrefix(bookId) + 'preferences', nextPrefs);
  }

  notifyLocalLibraryMutation('translation.updated', bookId);
}

export async function getBookTranslationPackStats(
  bookId: string,
): Promise<BookTranslationPackStat[]> {
  const groups = await collectBookTranslationPackGroups(bookId);
  if (groups.length === 0) return [];
  const packs = await getBookTranslationPacks(bookId).catch(
    () => ({}) as Record<string, TranslationPackMeta>,
  );
  const results = await Promise.all(
    groups.map(async (group): Promise<BookTranslationPackStat> => {
      let meta: TranslationPackMeta | undefined =
        group.packId === DEFAULT_TRANSLATION_PACK_ID
          ? (packs[`${DEFAULT_TRANSLATION_PACK_ID}:${group.language}`]
            ?? (packs[DEFAULT_TRANSLATION_PACK_ID]?.language === group.language
              ? packs[DEFAULT_TRANSLATION_PACK_ID]
              : undefined))
          : packs[group.packId];
      if (!meta) {
        const sample = await getKV<ChapterTranslation>(group.sampleKey).catch(() => undefined);
        if (sample && typeof sample === 'object') {
          const ts =
            typeof sample.updatedAt === 'number' && Number.isFinite(sample.updatedAt)
              ? sample.updatedAt
              : 0;
          meta = {
            packId: group.packId,
            language: group.language,
            engine: normalizeTranslationEngine(sample.engine ?? 'local'),
            ...(typeof sample.model === 'string' && sample.model.trim()
              ? { model: sample.model.trim() }
              : {}),
            createdAt: ts,
            updatedAt: ts,
          };
        }
      }
      return {
        language: group.language,
        packId: group.packId,
        chapters: group.chapters,
        bytes: group.bytes,
        ...(meta ? { meta } : {}),
      };
    }),
  );
  return results.sort(
    (a, b) =>
      b.bytes - a.bytes
      || b.chapters - a.chapters
      || a.language.localeCompare(b.language)
      || a.packId.localeCompare(b.packId),
  );
}

export async function getBookTranslationStorageStats(
  bookId: string,
): Promise<BookTranslationLanguageStat[]> {
  const groups = await collectBookTranslationPackGroups(bookId);
  const byLang = new Map<TranslationLanguage, { chapters: number; bytes: number }>();
  for (const group of groups) {
    const prev = byLang.get(group.language);
    if (prev) {
      prev.chapters = Math.max(prev.chapters, group.chapters);
      prev.bytes += group.bytes;
    } else {
      byLang.set(group.language, { chapters: group.chapters, bytes: group.bytes });
    }
  }
  return Array.from(byLang.entries())
    .map(([language, stats]) => ({
      language,
      chapters: stats.chapters,
      bytes: stats.bytes,
    }))
    .sort((a, b) => b.bytes - a.bytes || b.chapters - a.chapters);
}

export async function getLocalMediaFileSize(bookId: string): Promise<number | null> {
  if (!bookId || !isTauriApp()) return null;
  try {
    const size = await invoke<number | null>('media_archive_file_size', { bookId });
    return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : null;
  } catch {
    return null;
  }
}

export function getBookTranslationPreferences(bookId: string) {
  return getKV<BookTranslationPreferences>(bookTranslationPrefix(bookId) + 'preferences');
}

export async function saveBookTranslationPreferences(bookId: string, preferences: BookTranslationPreferences) {
  await setKV(bookTranslationPrefix(bookId) + 'preferences', preferences);
  notifyLocalLibraryMutation('translation.updated', bookId);
}

export function getChapterTranslation(
  bookId: string,
  chapterIndex: number,
  language: TranslationLanguage,
  packId?: string,
) {
  if (packId && packId !== DEFAULT_TRANSLATION_PACK_ID && !isValidTranslationPackId(packId)) {
    return Promise.resolve(undefined);
  }
  return getKV<ChapterTranslation>(chapterTranslationKey(bookId, chapterIndex, language, packId));
}

export async function saveChapterTranslation(
  bookId: string,
  chapterIndex: number,
  language: TranslationLanguage,
  translation: ChapterTranslation,
  options?: { silent?: boolean; packId?: string },
) {
  await setKV(chapterTranslationKey(bookId, chapterIndex, language, options?.packId), translation);
  if (!options?.silent) notifyLocalLibraryMutation('translation.updated', bookId);
}

const DEFAULT_STUDY_PREFERENCES_KEY = 'default_study_preferences_v1';

export function bookStudyPrefix(bookId: string) {
  return `book_study_v1:${Array.from(bookId).length}:${bookId}:`;
}

export function getDefaultStudyPreferences() {
  return getKV<BookStudyPreferences>(DEFAULT_STUDY_PREFERENCES_KEY);
}

export async function saveDefaultStudyPreferences(preferences: BookStudyPreferences) {
  await setKV(DEFAULT_STUDY_PREFERENCES_KEY, preferences);
}

export function getBookStudyPreferences(bookId: string) {
  return getKV<BookStudyPreferences>(bookStudyPrefix(bookId) + 'preferences');
}

export async function saveBookStudyPreferences(
  bookId: string,
  preferences: BookStudyPreferences,
  options?: { silent?: boolean },
) {
  await setKV(bookStudyPrefix(bookId) + 'preferences', preferences);
  if (!options?.silent) notifyLocalLibraryMutation('study.updated', bookId);
}

export function getChapterStudyAnnotations(
  bookId: string,
  chapterIndex: number,
  trackKey: string,
) {
  return getKV<ChapterStudyAnnotations>(bookStudyPrefix(bookId) + trackKey + ':' + chapterIndex);
}

export async function saveChapterStudyAnnotations(
  bookId: string,
  chapterIndex: number,
  trackKey: string,
  annotations: ChapterStudyAnnotations,
  options?: { silent?: boolean },
) {
  await setKV(bookStudyPrefix(bookId) + trackKey + ':' + chapterIndex, annotations);
  if (!options?.silent) notifyLocalLibraryMutation('study.updated', bookId);
}

export interface BookGlossaryKvPayload {
  updatedAt: number;
  entries: TranslationGlossaryEntry[];
}

const BOOK_GLOSSARY_LS_PREFIX = 'plip.translation.glossary.v1:';

function getSafeLocalStorage(): Storage | null {
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

export function mirrorBookGlossaryToLocalStorage(bookId: string, payload: unknown): void {
  const storage = getSafeLocalStorage();
  if (!bookId || !storage) return;
  try {
    const rawEntries =
      payload && typeof payload === 'object' && Array.isArray((payload as { entries?: unknown }).entries)
        ? (payload as { entries: unknown[] }).entries
        : null;
    if (!rawEntries) {
      storage.removeItem(`${BOOK_GLOSSARY_LS_PREFIX}${bookId}`);
      return;
    }
    const seen = new Set<string>();
    const cleaned: TranslationGlossaryEntry[] = [];
    for (const item of rawEntries) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as { source?: unknown; target?: unknown };
      if (typeof obj.source !== 'string' || typeof obj.target !== 'string') continue;
      const source = obj.source.trim();
      const target = obj.target.trim();
      if (!source || !target) continue;
      const key = source.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleaned.push({ source, target });
      if (cleaned.length >= 60) break;
    }
    if (cleaned.length === 0) {
      storage.removeItem(`${BOOK_GLOSSARY_LS_PREFIX}${bookId}`);
    } else {
      storage.setItem(`${BOOK_GLOSSARY_LS_PREFIX}${bookId}`, JSON.stringify(cleaned));
    }
  } catch {
    // Ignore localStorage quota or private-mode errors.
  }
}

export interface BookTocTranslationKvPayload {
  updatedAt: number;
  signature: string;
  titles: Record<number, string>;
  bookTitle?: string;
  enabled?: boolean;
}

export function bookTocTranslationKey(bookId: string, language: string): string {
  return `book_toc_translation_v1:${Array.from(bookId).length}:${bookId}:${language}`;
}

export function getBookTocTranslationKv(bookId: string, language: string) {
  return getKV<BookTocTranslationKvPayload>(bookTocTranslationKey(bookId, language));
}

export async function saveBookTocTranslationKv(
  bookId: string,
  language: string,
  payload: BookTocTranslationKvPayload,
) {
  await setKV(bookTocTranslationKey(bookId, language), payload);
}

export function bookGlossaryKey(bookId: string): string {
  return `book_glossary_v1:${Array.from(bookId).length}:${bookId}`;
}

export function getBookGlossaryKv(bookId: string) {
  return getKV<BookGlossaryKvPayload>(bookGlossaryKey(bookId));
}

export async function saveBookGlossaryKv(
  bookId: string,
  payload: BookGlossaryKvPayload,
  options?: { silent?: boolean },
) {
  await setKV(bookGlossaryKey(bookId), payload);
  if (!options?.silent) notifyLocalLibraryMutation('glossary.updated', bookId);
}
