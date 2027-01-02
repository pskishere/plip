import type { Annotation, Bookmark, BookMeta, ChapterData } from '../../types/book';

export type LibraryRecord =
  | { kind: 'book'; meta: BookMeta; chapters: ChapterData[] }
  | { kind: 'annotation'; value: Annotation }
  | { kind: 'bookmark'; value: Bookmark }
  | { kind: 'translation'; bookId: string; key: string; value: unknown }
  | { kind: 'study'; bookId: string; key: string; value: unknown }
  | { kind: 'glossary'; bookId: string; key: string; value: unknown };

export type LibraryEntries = Map<string, LibraryRecord>;
export type LibraryChanges = Map<string, LibraryRecord | null>;
export type SyncFingerprints = Record<string, string>;
export type SyncBaseline = {
  records: SyncFingerprints;
  privateBooks: string[];
  sidecarRevs?: Record<string, string>;
  sidecarBookIds?: Record<string, string>;
  jobsRev?: string;
  jobsFingerprint?: string;
};

export const bookAssetLimit = 128 * 1024 * 1024;

export function parseTranslationBookId(key: string): string | null {
  if (!key.startsWith('book_translation_v1:')) return null;
  const rest = key.slice('book_translation_v1:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const length = Number(rest.slice(0, sep));
  if (!Number.isSafeInteger(length) || length <= 0) return null;
  const chars = Array.from(rest.slice(sep + 1));
  if (chars.length <= length + 1 || chars[length] !== ':') return null;
  const bookId = chars.slice(0, length).join('');
  return bookId && chars.slice(length + 1).join('') ? bookId : null;
}

export function parseStudyBookId(key: string): string | null {
  if (!key.startsWith('book_study_v1:')) return null;
  const rest = key.slice('book_study_v1:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const length = Number(rest.slice(0, sep));
  if (!Number.isSafeInteger(length) || length <= 0) return null;
  const chars = Array.from(rest.slice(sep + 1));
  if (chars.length <= length + 1 || chars[length] !== ':') return null;
  const bookId = chars.slice(0, length).join('');
  return bookId && chars.slice(length + 1).join('') ? bookId : null;
}

export function parseGlossaryBookId(key: string): string | null {
  if (!key.startsWith('book_glossary_v1:')) return null;
  const rest = key.slice('book_glossary_v1:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const length = Number(rest.slice(0, sep));
  if (!Number.isSafeInteger(length) || length <= 0) return null;
  const chars = Array.from(rest.slice(sep + 1));
  if (chars.length !== length) return null;
  const bookId = chars.join('');
  return bookId || null;
}

export function recordKey(record: LibraryRecord): string {
  switch (record.kind) {
    case 'book': return 'b:' + record.meta.id;
    case 'annotation': return 'a:' + record.value.id;
    case 'bookmark': return 'm:' + record.value.id;
    case 'translation': return 't:' + record.key;
    case 'study': return 's:' + record.key;
    case 'glossary': return 'g:' + record.key;
  }
}
