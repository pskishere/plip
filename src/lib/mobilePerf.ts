import type { ChapterData } from '../types/book';

const MOBILE_CHAPTER_CACHE_WINDOW_BEFORE = 2;
const MOBILE_CHAPTER_CACHE_WINDOW_AFTER = 3;
const MOBILE_CHAPTER_CACHE_MAX_LOADED = 7;
export const MOBILE_TRANSLATION_CACHE_LIMIT = 6;

/**
 * Returns true on mobile platforms (iOS/Android user-agent or coarse-pointer touch screens)
 * where WebView JS heap and GPU texture budgets are tightly constrained.
 */
/** Phone and tablet. On-device translation models stay off here for now. */
export function isHandheldDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

export function isMobilePerfProfile(): boolean {
  if (typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(pointer: coarse)').matches && window.innerWidth <= 1024;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Computes which loaded chapter indices can be safely evicted back to lightweight stubs
 * on mobile devices without evicting the current reading window or active narration chapter.
 */
export function selectChaptersToEvict(
  loadedIndices: Iterable<number>,
  currentChapterIndex: number,
  options?: {
    keepBefore?: number;
    keepAfter?: number;
    maxLoaded?: number;
    pinnedIndices?: Iterable<number>;
  },
): number[] {
  const keepBefore = options?.keepBefore ?? MOBILE_CHAPTER_CACHE_WINDOW_BEFORE;
  const keepAfter = options?.keepAfter ?? MOBILE_CHAPTER_CACHE_WINDOW_AFTER;
  const maxLoaded = options?.maxLoaded ?? MOBILE_CHAPTER_CACHE_MAX_LOADED;
  const loaded = Array.from(loadedIndices);
  if (loaded.length <= maxLoaded) return [];

  const pinned = new Set<number>(options?.pinnedIndices ?? []);
  pinned.add(currentChapterIndex);

  const minKeep = currentChapterIndex - keepBefore;
  const maxKeep = currentChapterIndex + keepAfter;

  const evictable = loaded.filter((idx) => {
    if (pinned.has(idx)) return false;
    return idx < minKeep || idx > maxKeep;
  });

  // Sort furthest-first so if we ever only need partial eviction, the most distant chapters go first.
  evictable.sort((a, b) => Math.abs(b - currentChapterIndex) - Math.abs(a - currentChapterIndex));
  return evictable;
}

/**
 * Converts a full ChapterData into a lightweight metadata-only stub so its blocks can be GC'd
 * and re-read from SQLite/IndexedDB on demand if the user navigates back.
 */
export function toChapterStub(chapter: ChapterData): ChapterData {
  if (chapter.blocks.length === 0) return chapter;
  return {
    ...chapter,
    blocks: [],
  };
}

/**
 * Inserts/updates a key in an immutable record and trims oldest keys when exceeding `limit`,
 * always keeping `pinnedKey` (if provided) and the newly written `key`.
 */
export function upsertWithLruLimit<T>(
  record: Record<string, T>,
  key: string,
  value: T,
  limit: number,
  pinnedKey?: string,
): Record<string, T> {
  // Re-insert key at the end so Object.keys() tracks recency.
  const next: Record<string, T> = {};
  for (const existingKey of Object.keys(record)) {
    if (existingKey !== key) {
      next[existingKey] = record[existingKey];
    }
  }
  next[key] = value;

  const keys = Object.keys(next);
  if (limit <= 0 || keys.length <= limit) return next;

  let toRemove = keys.length - limit;
  for (const candidate of keys) {
    if (toRemove <= 0) break;
    if (candidate === key || (pinnedKey && candidate === pinnedKey)) continue;
    delete next[candidate];
    toRemove -= 1;
  }
  return next;
}

/**
 * Caps PDF rasterization DPR to avoid oversized 3x mobile canvases that spike GPU RAM.
 */
export function resolvePdfPixelDensity(devicePixelRatio: number, isMobile: boolean): number {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.min(dpr, isMobile ? 1.75 : 2);
}
