import { z } from 'zod';
import type {
  AgentPluginToolHost,
  AgentToolContribution,
  KnowledgeProviderContribution,
  KnowledgeQuery,
  KnowledgeSnippet,
  KnowledgeSnippetKind,
  PlipPluginContext,
} from '../../core/plugins/hostSdk';

export const READING_MEMORY_STORAGE_KEY = 'plip.ai.readingMemory.v1';
export const READING_MEMORY_PROVIDER_ID = 'ai.reading-memory';
export const READING_MEMORY_TOOL_PROVIDER_ID = 'ai.reading-memory-tools';
export const READING_MEMORY_PLUGIN_ID = 'plip.ai';
export const DEFAULT_MAX_MEMORY_ENTRIES = 200;

const MAX_TITLE_LENGTH = 120;
const MAX_CONTENT_LENGTH = 600;
const MAX_KEY_LENGTH = 96;
const MAX_BOOK_TITLE_LENGTH = 120;
const MAX_TAG_LENGTH = 32;
const MAX_TAGS = 8;
const DEFAULT_CONFIDENCE = 0.75;
const MIN_CONFIDENCE = 0.1;
const MAX_CONFIDENCE = 1.0;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const READING_MEMORY_KINDS = [
  'fact',
  'terminology',
  'theme',
  'preference',
  'summary',
] as const;

export type ReadingMemoryKind = (typeof READING_MEMORY_KINDS)[number];

export interface ReadingMemoryEntry {
  readonly id: string;
  readonly kind: ReadingMemoryKind;
  readonly key: string;
  readonly title: string;
  readonly content: string;
  readonly bookId?: string;
  readonly bookTitle?: string;
  readonly tags: ReadonlyArray<string>;
  readonly confidence: number;
  readonly mentions: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt?: number;
  readonly embedding?: ReadonlyArray<number>;
}

export interface MemoryStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ReadingMemoryStoreOptions {
  readonly storage?: MemoryStorageAdapter;
  readonly storageKey?: string;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly isPrivateBookId?: (bookId: string) => boolean;
}

export interface RetainMemoryInput {
  readonly kind: ReadingMemoryKind;
  readonly key?: string;
  readonly title: string;
  readonly content: string;
  readonly bookId?: string;
  readonly bookTitle?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly confidence?: number;
  readonly isPrivate?: boolean;
  readonly expiresAt?: number;
  readonly embedding?: ReadonlyArray<number>;
}

export interface UpdateMemoryByIdPatch {
  readonly title?: string;
  readonly content?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly confidence?: number;
  readonly expiresAt?: number | null;
  readonly embedding?: ReadonlyArray<number> | null;
  readonly isPrivate?: boolean;
}

export interface UpdateMemoryByIdResult {
  readonly updated: boolean;
  readonly reason?: 'not_found' | 'private_context_rejected' | 'invalid_input';
  readonly entry?: ReadingMemoryEntry;
}

export type RetainRejectReason = 'private_context_rejected' | 'invalid_input';

export interface RetainMemoryResult {
  readonly stored: boolean;
  readonly action: 'created' | 'updated' | 'rejected';
  readonly reason?: RetainRejectReason;
  readonly entry?: ReadingMemoryEntry;
  readonly evictedIds?: ReadonlyArray<string>;
}

export interface RecallMemoryOptions {
  readonly bookIds?: ReadonlyArray<string>;
  readonly kinds?: ReadonlyArray<ReadingMemoryKind>;
  readonly limit?: number;
  readonly includeGlobalPreferences?: boolean;
  readonly now?: number;
  readonly embedding?: ReadonlyArray<number>;
  readonly semanticScoreProvider?: (entry: ReadingMemoryEntry, query: string) => number;
  readonly semanticWeight?: number;
  readonly minSemanticScore?: number;
}

export interface RecallMemoryMatch {
  readonly entry: ReadingMemoryEntry;
  readonly score: number;
  readonly matchedTerms: ReadonlyArray<string>;
}

export interface ReflectMemoryOptions {
  readonly now?: number;
  readonly maxEntries?: number;
  readonly similarityThreshold?: number;
}

export interface ReflectMemoryResult {
  readonly mergedCount: number;
  readonly prunedCount: number;
  readonly totalEntries: number;
  readonly digest: string;
}

export interface ListMemoryOptions {
  readonly bookId?: string;
  readonly kind?: ReadingMemoryKind;
  readonly limit?: number;
  readonly now?: number;
  readonly includeExpired?: boolean;
}

export interface ReadingMemoryToolProvider {
  readonly id: string;
  readonly pluginId: string;
  readonly load: Parameters<PlipPluginContext['registerAgentTools']>[0];
}

interface PersistedMemoryEnvelope {
  readonly version: 1;
  readonly entries: ReadonlyArray<ReadingMemoryEntry>;
}

const VALID_KINDS = new Set<string>(READING_MEMORY_KINDS);

const ENGLISH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with',
]);

const JAPANESE_PARTICLES = new Set([
  'の', 'は', 'が', 'を', 'に', 'で', 'と', 'も', 'へ', 'や', 'か', 'ね', 'よ',
]);

let memoryIdCounter = 0;

function generateMemoryId(now: number): string {
  memoryIdCounter += 1;
  const rand = Math.random().toString(36).slice(2, 7);
  return `mem_${now.toString(36)}_${memoryIdCounter.toString(36)}_${rand}`;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clampConfidence(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CONFIDENCE;
  }
  return round3(Math.min(MAX_CONFIDENCE, Math.max(MIN_CONFIDENCE, value)));
}

function normalizeTitle(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH);
}

function normalizeContent(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_CONTENT_LENGTH);
}

export function normalizeMemoryKey(raw: string, fallbackTitle = ''): string {
  const source = (raw.trim() || fallbackTitle.trim()).normalize('NFKC').toLowerCase();
  if (!source) return '';
  const cleaned = source
    .replace(/[^\p{L}\p{N}:_./-]+/gu, '-')
    .replace(/-*([:/])-*/g, '$1')
    .replace(/-{2,}/g, '-')
    .replace(/^[-./:]+|[-./:]+$/g, '')
    .slice(0, MAX_KEY_LENGTH);
  return cleaned;
}

function normalizeTags(tags?: ReadonlyArray<string>): string[] {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const tag = raw.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, MAX_TAG_LENGTH);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function isValidKind(kind: unknown): kind is ReadingMemoryKind {
  return typeof kind === 'string' && VALID_KINDS.has(kind);
}

function normalizeExpiresAt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function normalizeEmbedding(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return undefined;
    out.push(item);
  }
  return out;
}

function isEntryExpired(entry: ReadingMemoryEntry, now: number): boolean {
  return entry.expiresAt !== undefined && entry.expiresAt <= now;
}

/**
 * Compute cosine similarity between two equal-length embedding vectors.
 * Returns 0 on dimension mismatch, empty inputs, or zero-norm vectors.
 */
export function cosineSimilarity(
  a: ReadonlyArray<number>,
  b: ReadonlyArray<number>,
): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function freezeEntry(entry: ReadingMemoryEntry): ReadingMemoryEntry {
  return Object.freeze({
    ...entry,
    tags: Object.freeze([...entry.tags]),
    ...(entry.embedding ? { embedding: Object.freeze([...entry.embedding]) } : {}),
  });
}

function sanitizePersistedEntry(raw: unknown): ReadingMemoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return null;
  if (!isValidKind(candidate.kind)) return null;
  if (typeof candidate.title !== 'string' || typeof candidate.content !== 'string') return null;

  const title = normalizeTitle(candidate.title);
  const content = normalizeContent(candidate.content);
  if (!title || !content) return null;

  const key = normalizeMemoryKey(
    typeof candidate.key === 'string' ? candidate.key : '',
    title,
  );
  if (!key) return null;

  const bookId =
    typeof candidate.bookId === 'string' && candidate.bookId.trim()
      ? candidate.bookId.trim()
      : undefined;
  const bookTitle =
    typeof candidate.bookTitle === 'string' && candidate.bookTitle.trim()
      ? candidate.bookTitle.trim().slice(0, MAX_BOOK_TITLE_LENGTH)
      : undefined;
  const tags = normalizeTags(
    Array.isArray(candidate.tags)
      ? candidate.tags.filter((t): t is string => typeof t === 'string')
      : undefined,
  );
  const confidence = clampConfidence(
    typeof candidate.confidence === 'number' ? candidate.confidence : undefined,
  );
  const mentions =
    typeof candidate.mentions === 'number' && Number.isFinite(candidate.mentions)
      ? Math.max(1, Math.floor(candidate.mentions))
      : 1;
  const createdAt =
    typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
      ? candidate.createdAt
      : Date.now();
  const updatedAt =
    typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
      ? Math.max(createdAt, candidate.updatedAt)
      : createdAt;
  const expiresAt = normalizeExpiresAt(candidate.expiresAt);
  const embedding = normalizeEmbedding(candidate.embedding);

  return freezeEntry({
    id: candidate.id.trim(),
    kind: candidate.kind,
    key,
    title,
    content,
    ...(bookId ? { bookId } : {}),
    ...(bookTitle ? { bookTitle } : {}),
    tags,
    confidence,
    mentions,
    createdAt,
    updatedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(embedding ? { embedding } : {}),
  });
}

/**
 * Tokenize mixed Chinese (2-grams + 3-grams), Japanese kana (2-grams),
 * Hangul (2-grams), and English/alphanumeric words for lexical recall & Jaccard merging.
 */
export function tokenizeMemoryText(raw: string): { normalized: string; tokens: string[] } {
  const normalized = raw.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return { normalized: '', tokens: [] };

  const primaryTokens = new Set<string>();
  const fallbackTokens = new Set<string>();

  // English / Latin & numeric words
  for (const word of normalized.match(/[a-z0-9]{2,}/g) ?? []) {
    if (ENGLISH_STOPWORDS.has(word)) {
      fallbackTokens.add(word);
    } else {
      primaryTokens.add(word);
    }
  }

  // Han characters (Chinese / Japanese Kanji): 2-grams + 3-grams
  for (const run of normalized.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (run.length === 1) {
      primaryTokens.add(run);
    } else {
      for (let i = 0; i <= run.length - 2; i += 1) {
        primaryTokens.add(run.slice(i, i + 2));
      }
      for (let i = 0; i <= run.length - 3; i += 1) {
        primaryTokens.add(run.slice(i, i + 3));
      }
    }
  }

  // Japanese Kana (Hiragana & Katakana + prolonged sound mark): 2-grams
  for (const run of normalized.match(/[\u3040-\u30ff\u30fc]+/g) ?? []) {
    if (run.length === 1) {
      if (JAPANESE_PARTICLES.has(run)) {
        fallbackTokens.add(run);
      } else {
        primaryTokens.add(run);
      }
    } else {
      for (let i = 0; i <= run.length - 2; i += 1) {
        primaryTokens.add(run.slice(i, i + 2));
      }
    }
  }

  // Korean Hangul: 2-grams
  for (const run of normalized.match(/[\uac00-\ud7af]+/g) ?? []) {
    if (run.length === 1) {
      primaryTokens.add(run);
    } else {
      for (let i = 0; i <= run.length - 2; i += 1) {
        primaryTokens.add(run.slice(i, i + 2));
      }
    }
  }

  if (primaryTokens.size > 0) {
    return { normalized, tokens: [...primaryTokens] };
  }
  if (fallbackTokens.size > 0) {
    return { normalized, tokens: [...fallbackTokens] };
  }
  const parts = normalized.split(/\s+/).filter(Boolean);
  return { normalized, tokens: [...new Set(parts)] };
}

function tokenJaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function computeEntryUtility(entry: ReadingMemoryEntry, now: number): number {
  const ageDays = Math.max(0, (now - entry.updatedAt) / MS_PER_DAY);
  const recencyFactor = 1 / (1 + ageDays / 30);
  return entry.confidence * Math.log(1 + entry.mentions) * recencyFactor;
}

export function createInMemoryStorageAdapter(): MemoryStorageAdapter {
  const data = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      data.set(key, value);
    },
    removeItem(key: string): void {
      data.delete(key);
    },
  };
}

function createSafeBrowserStorageAdapter(): MemoryStorageAdapter {
  const fallback = createInMemoryStorageAdapter();
  const resolveLocalStorage = (): Storage | null => {
    try {
      if (typeof window === 'undefined' || !window.localStorage) {
        return null;
      }
      return window.localStorage;
    } catch {
      return null;
    }
  };

  return {
    getItem(key: string): string | null {
      const ls = resolveLocalStorage();
      if (ls) {
        try {
          return ls.getItem(key);
        } catch {
          // Fall back to in-memory storage when browser storage is blocked.
        }
      }
      return fallback.getItem(key);
    },
    setItem(key: string, value: string): void {
      const ls = resolveLocalStorage();
      if (ls) {
        try {
          ls.setItem(key, value);
          return;
        } catch {
          // Fall back to in-memory storage on quota / sandbox failures.
        }
      }
      fallback.setItem(key, value);
    },
    removeItem(key: string): void {
      const ls = resolveLocalStorage();
      if (ls) {
        try {
          ls.removeItem(key);
          return;
        } catch {
          // Fall back to in-memory storage.
        }
      }
      fallback.removeItem?.(key);
    },
  };
}

function mapMemoryKindToSnippetKind(kind: ReadingMemoryKind): KnowledgeSnippetKind {
  switch (kind) {
    case 'terminology':
      return 'glossary';
    case 'summary':
      return 'note';
    case 'preference':
      return 'custom';
    case 'fact':
    case 'theme':
    default:
      return 'study';
  }
}

/**
 * Local privacy-safe `Retain / Recall / Reflect` Reading Memory engine.
 * Strictly `public-only`: private contexts and private books are rejected on retain
 * and excluded on load, recall, reflect, and list.
 */
export class ReadingMemoryStore {
  private readonly storage: MemoryStorageAdapter;
  private readonly storageKey: string;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly isPrivateBookId?: (bookId: string) => boolean;
  private entries: ReadingMemoryEntry[] = [];

  constructor(options?: ReadingMemoryStoreOptions) {
    this.storage = options?.storage ?? createSafeBrowserStorageAdapter();
    this.storageKey = options?.storageKey ?? READING_MEMORY_STORAGE_KEY;
    const rawMax = options?.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES;
    this.maxEntries = Number.isFinite(rawMax)
      ? Math.max(1, Math.floor(rawMax))
      : DEFAULT_MAX_MEMORY_ENTRIES;
    this.now = options?.now ?? (() => Date.now());
    this.isPrivateBookId = options?.isPrivateBookId;
    this.hydrate();
  }

  isPrivateBook(bookId?: string): boolean {
    if (!bookId || !this.isPrivateBookId) return false;
    try {
      return this.isPrivateBookId(bookId) === true;
    } catch {
      return true;
    }
  }

  private hydrate(): void {
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      raw = null;
    }
    if (!raw) {
      this.entries = [];
      return;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as PersistedMemoryEnvelope).entries)
          ? (parsed as PersistedMemoryEnvelope).entries
          : [];
      const sanitized: ReadingMemoryEntry[] = [];
      for (const item of list) {
        const entry = sanitizePersistedEntry(item);
        if (!entry) continue;
        if (entry.bookId && this.isPrivateBook(entry.bookId)) continue;
        sanitized.push(entry);
      }
      this.entries = sanitized;
    } catch {
      this.entries = [];
    }
  }

  private persist(): void {
    const envelope: PersistedMemoryEnvelope = {
      version: 1,
      entries: this.entries,
    };
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(envelope));
    } catch {
      // Never crash callers on storage quota or disabled storage errors.
    }
  }

  /**
   * Retain (store or reinforce) a distilled public reading observation.
   */
  retain(input: RetainMemoryInput): RetainMemoryResult {
    if (input.isPrivate === true) {
      return {
        stored: false,
        action: 'rejected',
        reason: 'private_context_rejected',
      };
    }

    const bookId = input.bookId?.trim() || undefined;
    if (bookId && this.isPrivateBook(bookId)) {
      return {
        stored: false,
        action: 'rejected',
        reason: 'private_context_rejected',
      };
    }

    if (!isValidKind(input.kind)) {
      return { stored: false, action: 'rejected', reason: 'invalid_input' };
    }

    const title = normalizeTitle(typeof input.title === 'string' ? input.title : '');
    const content = normalizeContent(typeof input.content === 'string' ? input.content : '');
    if (!title || !content) {
      return { stored: false, action: 'rejected', reason: 'invalid_input' };
    }

    const key = normalizeMemoryKey(typeof input.key === 'string' ? input.key : '', title);
    if (!key) {
      return { stored: false, action: 'rejected', reason: 'invalid_input' };
    }

    const bookTitle = input.bookTitle?.trim().slice(0, MAX_BOOK_TITLE_LENGTH) || undefined;
    const tags = normalizeTags(input.tags);
    const confidence = clampConfidence(input.confidence);
    const incomingExpiresAt = normalizeExpiresAt(input.expiresAt);
    const incomingEmbedding = normalizeEmbedding(input.embedding);
    const now = this.now();

    const existingIdx = this.entries.findIndex(
      (entry) =>
        entry.kind === input.kind
        && entry.key === key
        && (entry.bookId === bookId || !bookId || !entry.bookId),
    );

    if (existingIdx >= 0) {
      const existing = this.entries[existingIdx];
      const mergedBookId = bookId ?? existing.bookId;
      const mergedBookTitle = bookTitle ?? existing.bookTitle;
      const mergedTags = normalizeTags([...existing.tags, ...tags]);
      const reinforcedConfidence = clampConfidence(Math.max(existing.confidence, confidence) + 0.05);
      const mergedExpiresAt =
        incomingExpiresAt !== undefined
          ? incomingExpiresAt
          : existing.expiresAt !== undefined && existing.expiresAt > now
            ? existing.expiresAt
            : undefined;
      const mergedEmbedding = incomingEmbedding ?? existing.embedding;
      const updated = freezeEntry({
        id: existing.id,
        kind: existing.kind,
        key: existing.key,
        title,
        content,
        ...(mergedBookId ? { bookId: mergedBookId } : {}),
        ...(mergedBookTitle ? { bookTitle: mergedBookTitle } : {}),
        tags: mergedTags,
        confidence: reinforcedConfidence,
        mentions: existing.mentions + 1,
        createdAt: existing.createdAt,
        updatedAt: Math.max(existing.updatedAt, now),
        ...(mergedExpiresAt !== undefined ? { expiresAt: mergedExpiresAt } : {}),
        ...(mergedEmbedding ? { embedding: mergedEmbedding } : {}),
      });
      this.entries[existingIdx] = updated;
      this.persist();
      return {
        stored: true,
        action: 'updated',
        entry: updated,
      };
    }

    const created = freezeEntry({
      id: generateMemoryId(now),
      kind: input.kind,
      key,
      title,
      content,
      ...(bookId ? { bookId } : {}),
      ...(bookTitle ? { bookTitle } : {}),
      tags,
      confidence,
      mentions: 1,
      createdAt: now,
      updatedAt: now,
      ...(incomingExpiresAt !== undefined ? { expiresAt: incomingExpiresAt } : {}),
      ...(incomingEmbedding ? { embedding: incomingEmbedding } : {}),
    });

    this.entries.push(created);

    const evictedIds: string[] = [];
    if (this.entries.length > this.maxEntries) {
      const overflow = this.entries.length - this.maxEntries;
      const candidates = this.entries
        .filter((entry) => entry.id !== created.id)
        .map((entry) => ({ entry, utility: computeEntryUtility(entry, now) }))
        .sort((a, b) => {
          if (a.utility !== b.utility) return a.utility - b.utility;
          if (a.entry.updatedAt !== b.entry.updatedAt) return a.entry.updatedAt - b.entry.updatedAt;
          return a.entry.id.localeCompare(b.entry.id);
        });
      const toEvict = new Set(candidates.slice(0, overflow).map((item) => item.entry.id));
      for (const id of toEvict) evictedIds.push(id);
      this.entries = this.entries.filter((entry) => !toEvict.has(entry.id));
    }

    this.persist();
    return {
      stored: true,
      action: 'created',
      entry: created,
      ...(evictedIds.length > 0 ? { evictedIds } : {}),
    };
  }

  /**
   * Recall relevant public memories using multilingual lexical matching,
   * strict book-scope filtering, and mild recency/reinforcement tie-breaking.
   */
  recall(query: string, options?: RecallMemoryOptions): ReadonlyArray<RecallMemoryMatch> {
    const rawLimit = options?.limit ?? 6;
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 6;
    if (limit === 0) return [];

    let allowedBookIds: Set<string> | null = null;
    if (options?.bookIds !== undefined) {
      if (options.bookIds.length === 0) return [];
      allowedBookIds = new Set(
        options.bookIds
          .map((id) => id.trim())
          .filter((id) => Boolean(id) && !this.isPrivateBook(id)),
      );
      if (allowedBookIds.size === 0) return [];
    }

    let allowedKinds: Set<ReadingMemoryKind> | null = null;
    if (options?.kinds !== undefined) {
      if (options.kinds.length === 0) return [];
      allowedKinds = new Set(options.kinds);
    }

    const { normalized, tokens } = tokenizeMemoryText(query ?? '');
    const queryEmbedding = normalizeEmbedding(options?.embedding);
    const semanticScoreProvider = options?.semanticScoreProvider;
    const hasSemanticHook = Boolean(semanticScoreProvider || queryEmbedding);

    if ((!normalized || tokens.length === 0) && !queryEmbedding) {
      if (!semanticScoreProvider || !(query ?? '').trim()) {
        return [];
      }
    }

    const rawSemanticWeight = options?.semanticWeight;
    const semanticWeight =
      typeof rawSemanticWeight === 'number' && Number.isFinite(rawSemanticWeight)
        ? Math.min(1, Math.max(0, rawSemanticWeight))
        : 0.4;
    const rawMinSemantic = options?.minSemanticScore;
    const minSemanticScore =
      typeof rawMinSemantic === 'number' && Number.isFinite(rawMinSemantic)
        ? Math.min(1, Math.max(0, rawMinSemantic))
        : 0.15;

    const includeGlobal = options?.includeGlobalPreferences !== false;
    const now = options?.now ?? this.now();
    const matches: RecallMemoryMatch[] = [];

    for (const entry of this.entries) {
      if (entry.bookId && this.isPrivateBook(entry.bookId)) continue;
      if (isEntryExpired(entry, now)) continue;
      if (allowedKinds && !allowedKinds.has(entry.kind)) continue;

      let inRequestedBookScope = false;
      if (allowedBookIds) {
        if (entry.bookId) {
          if (!allowedBookIds.has(entry.bookId)) continue;
          inRequestedBookScope = true;
        } else if (!includeGlobal) {
          continue;
        }
      }

      const titleLower = entry.title.normalize('NFKC').toLowerCase();
      const keyLower = entry.key.normalize('NFKC').toLowerCase();
      const tagsLower = entry.tags.map((t) => t.normalize('NFKC').toLowerCase());
      const contentLower = entry.content.normalize('NFKC').toLowerCase();

      let lexicalRaw = 0;
      const matchedTerms: string[] = [];

      for (const token of tokens) {
        const tokenWeight = token.length >= 3 ? 1.35 : 1.0;
        let hit = false;
        if (titleLower.includes(token)) {
          lexicalRaw += 3.0 * tokenWeight;
          hit = true;
        }
        if (keyLower.includes(token)) {
          lexicalRaw += 2.4 * tokenWeight;
          hit = true;
        }
        if (tagsLower.some((tag) => tag.includes(token))) {
          lexicalRaw += 2.2 * tokenWeight;
          hit = true;
        }
        if (contentLower.includes(token)) {
          lexicalRaw += 1.2 * tokenWeight;
          hit = true;
        }
        if (hit) {
          matchedTerms.push(token);
        }
      }

      let phraseBonus = 0;
      if (normalized.length >= 2) {
        if (titleLower.includes(normalized)) phraseBonus += 3.5;
        if (keyLower.includes(normalized)) phraseBonus += 2.5;
        if (tagsLower.some((tag) => tag === normalized || tag.includes(normalized))) phraseBonus += 2.2;
        if (contentLower.includes(normalized)) phraseBonus += 1.5;
      }

      const totalLexical = lexicalRaw + phraseBonus;

      let semanticScore = 0;
      if (hasSemanticHook) {
        if (semanticScoreProvider) {
          try {
            const raw = semanticScoreProvider(entry, query ?? '');
            if (typeof raw === 'number' && Number.isFinite(raw)) {
              semanticScore = Math.min(1, Math.max(0, raw));
            }
          } catch {
            semanticScore = 0;
          }
        } else if (queryEmbedding && entry.embedding) {
          const sim = cosineSimilarity(queryEmbedding, entry.embedding);
          if (Number.isFinite(sim)) {
            semanticScore = Math.min(1, Math.max(0, sim));
          }
        }
      }

      if (totalLexical <= 0 && (!hasSemanticHook || semanticScore < minSemanticScore)) {
        continue;
      }

      const coverage = tokens.length > 0 ? matchedTerms.length / tokens.length : 0;
      const lexicalScore =
        totalLexical > 0
          ? (totalLexical / (totalLexical + 4.5))
            * (0.55 + 0.45 * Math.max(coverage, phraseBonus > 0 ? 0.5 : 0))
            * 0.85
          : 0;

      const baseScore = hasSemanticHook
        ? (1 - semanticWeight) * lexicalScore + semanticWeight * (semanticScore * 0.85)
        : lexicalScore;

      const bookBonus = inRequestedBookScope ? 0.06 : 0;
      const ageDays = Math.max(0, (now - entry.updatedAt) / MS_PER_DAY);
      const recencyBoost = 0.03 * (1 / (1 + ageDays / 45));
      const reinforcementBoost = 0.03 * Math.min(1, Math.log(1 + entry.mentions) / Math.log(10));
      const confidenceBoost = 0.02 * entry.confidence;

      const score = round3(
        Math.min(
          0.99,
          Math.max(0.01, baseScore + bookBonus + recencyBoost + reinforcementBoost + confidenceBoost),
        ),
      );

      matches.push({
        entry,
        score,
        matchedTerms,
      });
    }

    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.entry.updatedAt !== a.entry.updatedAt) return b.entry.updatedAt - a.entry.updatedAt;
      return a.entry.id.localeCompare(b.entry.id);
    });

    return matches.slice(0, limit);
  }

  /**
   * Reflect: consolidate duplicate/near-duplicate memories, slightly decay stale
   * low-mention memories, prune to capacity, persist, and return a compact digest.
   */
  reflect(options?: ReflectMemoryOptions): ReflectMemoryResult {
    const now = options?.now ?? this.now();
    const rawCap = options?.maxEntries ?? this.maxEntries;
    const cap = Number.isFinite(rawCap) ? Math.max(1, Math.floor(rawCap)) : this.maxEntries;
    const threshold =
      typeof options?.similarityThreshold === 'number' && Number.isFinite(options.similarityThreshold)
        ? Math.min(1, Math.max(0.1, options.similarityThreshold))
        : 0.8;

    let mergedCount = 0;
    let prunedCount = 0;

    // 1. Purge any entries whose book became private or whose TTL expired.
    const publicOnly: ReadingMemoryEntry[] = [];
    for (const entry of this.entries) {
      if ((entry.bookId && this.isPrivateBook(entry.bookId)) || isEntryExpired(entry, now)) {
        prunedCount += 1;
        continue;
      }
      publicOnly.push(entry);
    }

    // 2. Sort canonical priority so higher-mention / newer entries absorb redundant ones.
    const sorted = [...publicOnly].sort((a, b) => {
      if (b.mentions !== a.mentions) return b.mentions - a.mentions;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return a.id.localeCompare(b.id);
    });

    // 3. Consolidate exact (kind, key) duplicates and >= threshold Jaccard near-duplicates within same (kind, bookId).
    const consolidated: Array<{ entry: ReadingMemoryEntry; tokens: Set<string> }> = [];
    for (const entry of sorted) {
      const entryTokens = new Set(tokenizeMemoryText(`${entry.title} ${entry.content}`).tokens);
      const matchIdx = consolidated.findIndex(({ entry: target, tokens: targetTokens }) => {
        if (target.kind !== entry.kind) return false;
        if ((target.bookId ?? '') !== (entry.bookId ?? '')) return false;
        if (target.key === entry.key) return true;
        return tokenJaccardSimilarity(targetTokens, entryTokens) >= threshold;
      });

      if (matchIdx >= 0) {
        const target = consolidated[matchIdx].entry;
        const useIncomingText =
          entry.updatedAt > target.updatedAt
          && entry.content.length >= Math.floor(target.content.length * 0.7);
        const mergedTitle = useIncomingText ? entry.title : target.title;
        const mergedContent = useIncomingText
          ? entry.content
          : entry.content.length > target.content.length && target.content.length < 40
            ? entry.content
            : target.content;
        const mergedExpiresAt =
          target.expiresAt !== undefined && entry.expiresAt !== undefined
            ? Math.max(target.expiresAt, entry.expiresAt)
            : undefined;
        const mergedEmbedding = useIncomingText
          ? (entry.embedding ?? target.embedding)
          : (target.embedding ?? entry.embedding);
        const merged = freezeEntry({
          id: target.id,
          kind: target.kind,
          key: target.key,
          title: mergedTitle,
          content: mergedContent,
          ...(target.bookId ? { bookId: target.bookId } : {}),
          ...(target.bookTitle ?? entry.bookTitle ? { bookTitle: target.bookTitle ?? entry.bookTitle } : {}),
          tags: normalizeTags([...target.tags, ...entry.tags]),
          confidence: clampConfidence(Math.max(target.confidence, entry.confidence) + 0.03),
          mentions: target.mentions + entry.mentions,
          createdAt: Math.min(target.createdAt, entry.createdAt),
          updatedAt: Math.max(target.updatedAt, entry.updatedAt),
          ...(mergedExpiresAt !== undefined ? { expiresAt: mergedExpiresAt } : {}),
          ...(mergedEmbedding ? { embedding: mergedEmbedding } : {}),
        });
        consolidated[matchIdx] = {
          entry: merged,
          tokens: new Set(tokenizeMemoryText(`${merged.title} ${merged.content}`).tokens),
        };
        mergedCount += 1;
      } else {
        consolidated.push({ entry, tokens: entryTokens });
      }
    }

    // 4. Gently decay very old low-mention memories (> 45 days old, mentions === 1).
    let processed = consolidated.map(({ entry }) => {
      const ageDays = Math.max(0, (now - entry.updatedAt) / MS_PER_DAY);
      if (ageDays > 45 && entry.mentions <= 1) {
        const decay = Math.min(0.25, ((ageDays - 45) / 90) * 0.15);
        const nextConfidence = clampConfidence(entry.confidence - decay);
        if (nextConfidence !== entry.confidence) {
          return freezeEntry({
            ...entry,
            confidence: nextConfidence,
          });
        }
      }
      return entry;
    });

    // 5. Prune down to capacity by lowest utility.
    if (processed.length > cap) {
      const ranked = processed
        .map((entry) => ({ entry, utility: computeEntryUtility(entry, now) }))
        .sort((a, b) => {
          if (b.utility !== a.utility) return b.utility - a.utility;
          if (b.entry.updatedAt !== a.entry.updatedAt) return b.entry.updatedAt - a.entry.updatedAt;
          return a.entry.id.localeCompare(b.entry.id);
        });
      prunedCount += processed.length - cap;
      processed = ranked.slice(0, cap).map((item) => item.entry);
    }

    this.entries = processed;
    this.persist();

    // 6. Build compact human-readable digest.
    const digest = buildMemoryDigest(this.entries, now);
    return {
      mergedCount,
      prunedCount,
      totalEntries: this.entries.length,
      digest,
    };
  }

  /**
   * Update an existing public memory by exact `id` (used for index-addressed memory extraction).
   * Strictly enforces the private-book guard.
   */
  updateById(id: string, patch: UpdateMemoryByIdPatch): UpdateMemoryByIdResult {
    if (patch.isPrivate === true) {
      return { updated: false, reason: 'private_context_rejected' };
    }

    const trimmedId = typeof id === 'string' ? id.trim() : '';
    if (!trimmedId) {
      return { updated: false, reason: 'invalid_input' };
    }

    const idx = this.entries.findIndex((entry) => entry.id === trimmedId);
    if (idx < 0) {
      return { updated: false, reason: 'not_found' };
    }

    const existing = this.entries[idx];
    if (existing.bookId && this.isPrivateBook(existing.bookId)) {
      return { updated: false, reason: 'private_context_rejected' };
    }

    let nextTitle = existing.title;
    if (patch.title !== undefined) {
      const normalizedTitle = normalizeTitle(typeof patch.title === 'string' ? patch.title : '');
      if (!normalizedTitle) {
        return { updated: false, reason: 'invalid_input' };
      }
      nextTitle = normalizedTitle;
    }

    let nextContent = existing.content;
    if (patch.content !== undefined) {
      const normalizedContent = normalizeContent(typeof patch.content === 'string' ? patch.content : '');
      if (!normalizedContent) {
        return { updated: false, reason: 'invalid_input' };
      }
      nextContent = normalizedContent;
    }

    const nextTags =
      patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags;

    const nextConfidence =
      patch.confidence !== undefined
        ? clampConfidence(patch.confidence)
        : existing.confidence;

    let nextExpiresAt = existing.expiresAt;
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt === null) {
        nextExpiresAt = undefined;
      } else {
        const parsed = normalizeExpiresAt(patch.expiresAt);
        if (parsed === undefined) {
          return { updated: false, reason: 'invalid_input' };
        }
        nextExpiresAt = parsed;
      }
    }

    let nextEmbedding = existing.embedding;
    if (patch.embedding !== undefined) {
      if (patch.embedding === null) {
        nextEmbedding = undefined;
      } else {
        const parsed = normalizeEmbedding(patch.embedding);
        if (!parsed) {
          return { updated: false, reason: 'invalid_input' };
        }
        nextEmbedding = parsed;
      }
    }

    const now = this.now();
    const updatedEntry = freezeEntry({
      id: existing.id,
      kind: existing.kind,
      key: existing.key,
      title: nextTitle,
      content: nextContent,
      ...(existing.bookId ? { bookId: existing.bookId } : {}),
      ...(existing.bookTitle ? { bookTitle: existing.bookTitle } : {}),
      tags: nextTags,
      confidence: nextConfidence,
      mentions: existing.mentions + 1,
      createdAt: existing.createdAt,
      updatedAt: Math.max(existing.updatedAt, now),
      ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
      ...(nextEmbedding ? { embedding: nextEmbedding } : {}),
    });

    this.entries[idx] = updatedEntry;
    this.persist();
    return { updated: true, entry: updatedEntry };
  }

  /**
   * Delete an existing public memory by exact `id` (enforcing private-book guard).
   */
  deleteById(id: string, options?: { readonly isPrivate?: boolean }): boolean {
    if (options?.isPrivate === true) return false;
    const trimmedId = typeof id === 'string' ? id.trim() : '';
    if (!trimmedId) return false;

    const idx = this.entries.findIndex((entry) => entry.id === trimmedId);
    if (idx < 0) return false;

    const target = this.entries[idx];
    if (target.bookId && this.isPrivateBook(target.bookId)) {
      return false;
    }

    this.entries.splice(idx, 1);
    this.persist();
    return true;
  }

  /**
   * Look up a single public memory entry by exact `id`.
   */
  getById(
    id: string,
    options?: { readonly now?: number; readonly includeExpired?: boolean },
  ): ReadingMemoryEntry | undefined {
    const trimmedId = typeof id === 'string' ? id.trim() : '';
    if (!trimmedId) return undefined;
    const entry = this.entries.find((item) => item.id === trimmedId);
    if (!entry) return undefined;
    if (entry.bookId && this.isPrivateBook(entry.bookId)) return undefined;
    const now = options?.now ?? this.now();
    if (options?.includeExpired !== true && isEntryExpired(entry, now)) {
      return undefined;
    }
    return entry;
  }

  /**
   * Forget a reading memory by exact `id` or normalized `key`.
   */
  forget(idOrKey: string): boolean {
    const raw = typeof idOrKey === 'string' ? idOrKey.trim() : '';
    if (!raw) return false;

    const before = this.entries.length;
    const byId = this.entries.filter((entry) => entry.id !== raw);
    if (byId.length !== before) {
      this.entries = byId;
      this.persist();
      return true;
    }

    const normalizedKey = normalizeMemoryKey(raw);
    const lowerRaw = raw.toLowerCase();
    const byKey = this.entries.filter(
      (entry) => entry.key !== normalizedKey && entry.key !== lowerRaw,
    );
    if (byKey.length !== before) {
      this.entries = byKey;
      this.persist();
      return true;
    }
    return false;
  }

  list(options?: ListMemoryOptions): ReadonlyArray<ReadingMemoryEntry> {
    const bookId = options?.bookId?.trim();
    const kind = options?.kind;
    const rawLimit = options?.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(0, Math.floor(rawLimit))
        : undefined;

    if (limit === 0) return [];
    if (bookId && this.isPrivateBook(bookId)) return [];

    const now = options?.now ?? this.now();
    const includeExpired = options?.includeExpired === true;

    const filtered = this.entries
      .filter((entry) => {
        if (entry.bookId && this.isPrivateBook(entry.bookId)) return false;
        if (!includeExpired && isEntryExpired(entry, now)) return false;
        if (bookId && entry.bookId !== bookId) return false;
        if (kind && entry.kind !== kind) return false;
        return true;
      })
      .sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        return a.id.localeCompare(b.id);
      });

    return limit !== undefined ? filtered.slice(0, limit) : filtered;
  }

  clear(): void {
    this.entries = [];
    try {
      if (this.storage.removeItem) {
        this.storage.removeItem(this.storageKey);
      } else {
        this.storage.setItem(this.storageKey, JSON.stringify({ version: 1, entries: [] }));
      }
    } catch {
      // Ignore storage cleanup errors.
    }
  }
}

function buildMemoryDigest(entries: ReadonlyArray<ReadingMemoryEntry>, now: number): string {
  if (entries.length === 0) {
    return 'Reading memory is empty.';
  }
  const counts = new Map<ReadingMemoryKind, number>();
  for (const entry of entries) {
    counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  }
  const kindSummary = READING_MEMORY_KINDS
    .filter((k) => (counts.get(k) ?? 0) > 0)
    .map((k) => `${k}: ${counts.get(k)}`)
    .join(', ');

  const topEntries = [...entries]
    .sort((a, b) => {
      const diff = computeEntryUtility(b, now) - computeEntryUtility(a, now);
      if (diff !== 0) return diff;
      return b.updatedAt - a.updatedAt;
    })
    .slice(0, 5)
    .map((entry) => `[${entry.kind}] ${entry.title}${entry.bookTitle ? ` (${entry.bookTitle})` : ''}`);

  return `Reading memory: ${entries.length} entries (${kindSummary}). Highlights: ${topEntries.join('; ')}.`;
}

export const defaultReadingMemoryStore = new ReadingMemoryStore();

/**
 * Microkernel `knowledge.provider` contribution for Plip's local Reading Memory.
 * Strictly `public-only` so private books never read from or leak into cross-session memory.
 */
export function createReadingMemoryKnowledgeProvider(
  store: ReadingMemoryStore = defaultReadingMemoryStore,
): KnowledgeProviderContribution {
  return {
    id: READING_MEMORY_PROVIDER_ID,
    pluginId: READING_MEMORY_PLUGIN_ID,
    label: '阅读记忆',
    order: 15,
    privacy: 'public-only',
    search(query: KnowledgeQuery): ReadonlyArray<KnowledgeSnippet> {
      if (query.isPrivateContext === true || query.signal?.aborted) {
        return [];
      }
      const rawLimit = query.limit ?? 6;
      const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 6;
      if (limit === 0) return [];

      const matches = store.recall(query.query ?? '', {
        bookIds: query.bookIds,
        limit,
      });

      return matches.map(({ entry, score, matchedTerms }): KnowledgeSnippet => ({
        id: entry.id,
        providerId: READING_MEMORY_PROVIDER_ID,
        kind: mapMemoryKindToSnippetKind(entry.kind),
        title: entry.title,
        content: entry.content,
        ...(entry.bookId ? { bookId: entry.bookId } : {}),
        ...(entry.bookTitle ? { bookTitle: entry.bookTitle } : {}),
        score,
        metadata: {
          memoryKind: entry.kind,
          key: entry.key,
          confidence: entry.confidence,
          mentions: entry.mentions,
          updatedAt: entry.updatedAt,
          ...(entry.tags.length > 0 ? { tags: entry.tags.join(',') } : {}),
          ...(matchedTerms.length > 0 ? { matchedTerms: matchedTerms.join(',') } : {}),
        },
      }));
    },
  };
}

interface ExtendedToolHostHints {
  readonly isPrivateContext?: boolean;
  readonly book?: { readonly id?: string; readonly title?: string; readonly isPrivate?: boolean };
  readonly books?: ReadonlyArray<{ readonly id: string; readonly title?: string; readonly isPrivate?: boolean }>;
}

function isHostActiveContextPrivate<TTool>(host: AgentPluginToolHost<TTool>): boolean {
  const ext = host as AgentPluginToolHost<TTool> & ExtendedToolHostHints;
  if (ext.isPrivateContext === true || ext.book?.isPrivate === true) {
    return true;
  }
  if (host.visibleBooks.length > 0 && host.visibleBooks.every((book) => book.isPrivate === true)) {
    return true;
  }
  const activeBook = host.resolveBook(undefined);
  if (activeBook?.isPrivate === true) {
    return true;
  }
  return false;
}

function resolvePublicBookForMemoryTool<TTool>(
  host: AgentPluginToolHost<TTool>,
  store: ReadingMemoryStore,
  requestedBookId?: string,
):
  | { readonly ok: true; readonly bookId?: string; readonly bookTitle?: string }
  | { readonly ok: false; readonly reason: 'private_book_excluded' | 'book_not_visible' } {
  if (isHostActiveContextPrivate(host)) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  const trimmedBook = requestedBookId?.trim();
  if (!trimmedBook) {
    return { ok: true };
  }

  if (store.isPrivateBook(trimmedBook)) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  const lowerQuery = trimmedBook.toLowerCase();
  const ext = host as AgentPluginToolHost<TTool> & ExtendedToolHostHints;

  if (Array.isArray(ext.books)) {
    const matchedInAll = ext.books.find(
      (b) => b.id === trimmedBook || (b.title && b.title.toLowerCase() === lowerQuery),
    );
    if (matchedInAll?.isPrivate === true) {
      return { ok: false, reason: 'private_book_excluded' };
    }
  }

  const matchedVisible = host.visibleBooks.find(
    (b) => b.id === trimmedBook || b.title.toLowerCase() === lowerQuery,
  );
  if (matchedVisible?.isPrivate === true) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  const resolved = host.resolveBook(trimmedBook);
  if (resolved?.isPrivate === true) {
    return { ok: false, reason: 'private_book_excluded' };
  }
  if (!resolved) {
    return { ok: false, reason: 'book_not_visible' };
  }
  if (store.isPrivateBook(resolved.id)) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  return {
    ok: true,
    bookId: resolved.id,
    bookTitle: resolved.title,
  };
}

/**
 * Build the `agent.tools` contributions for Reading Memory (`remember_reading_insight`
 * and `forget_reading_insight`), strictly `public-only` and low-risk (`write-reversible`,
 * `requiresApproval: false`).
 */
export function createReadingMemoryAgentToolContributions<TTool>(
  store: ReadingMemoryStore = defaultReadingMemoryStore,
): ReadonlyArray<AgentToolContribution<AgentPluginToolHost<TTool>, TTool>> {
  return [
    {
      name: 'remember_reading_insight',
      label: '记录阅读记忆',
      privacy: 'public-only',
      riskLevel: 'write-reversible',
      requiresApproval: false,
      category: 'memory',
      pluginId: READING_MEMORY_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({ kind, key, title, content, book_id, tags, confidence }) => {
            const scope = resolvePublicBookForMemoryTool(host, store, book_id);
            if (!scope.ok) {
              const summary =
                scope.reason === 'private_book_excluded'
                  ? '私密书籍内容不写入阅读记忆'
                  : '未找到对应的可见公开书籍，未写入阅读记忆';
              return JSON.stringify({
                _summary: summary,
                stored: false,
                reason: scope.reason,
                message:
                  scope.reason === 'private_book_excluded'
                    ? 'Private books are excluded from persistent reading memory.'
                    : 'Requested book is not available in the visible public scope.',
              });
            }

            const result = store.retain({
              kind,
              key,
              title,
              content,
              bookId: scope.bookId,
              bookTitle: scope.bookTitle,
              tags,
              confidence,
              isPrivate: false,
            });

            if (!result.stored || !result.entry) {
              return JSON.stringify({
                _summary: '未能保存阅读记忆',
                stored: false,
                reason: result.reason ?? 'invalid_input',
              });
            }

            const summary = `已记录阅读记忆：${result.entry.title}`;
            host.recordAction(summary);
            return JSON.stringify({
              _summary: summary,
              stored: true,
              action: result.action,
              entry: {
                id: result.entry.id,
                kind: result.entry.kind,
                key: result.entry.key,
                title: result.entry.title,
                ...(result.entry.bookId ? { book_id: result.entry.bookId } : {}),
                ...(result.entry.bookTitle ? { book_title: result.entry.bookTitle } : {}),
                tags: result.entry.tags,
                confidence: result.entry.confidence,
                mentions: result.entry.mentions,
              },
            });
          },
          {
            name: 'remember_reading_insight',
            description:
              'Save or reinforce a concise public reading insight, terminology note, theme, summary, or user reading preference in local cross-session reading memory. Never stores private-book content.',
            schema: z.object({
              kind: z
                .enum(READING_MEMORY_KINDS)
                .describe('Memory category: fact, terminology, theme, preference, or summary'),
              key: z
                .string()
                .min(1)
                .max(MAX_KEY_LENGTH)
                .optional()
                .describe('Optional short normalized topic key, e.g. "stoicism:dichotomy-of-control" or "user:translation-style"'),
              title: z
                .string()
                .min(1)
                .max(MAX_TITLE_LENGTH)
                .describe('Concise human-readable title (max 120 chars)'),
              content: z
                .string()
                .min(1)
                .max(MAX_CONTENT_LENGTH)
                .describe('Concise distilled observation or preference (max 600 chars)'),
              book_id: z
                .string()
                .optional()
                .describe('Optional public book ID or title when scoped to a specific book'),
              tags: z
                .array(z.string().min(1).max(MAX_TAG_LENGTH))
                .max(MAX_TAGS)
                .optional()
                .describe('Optional short tags (up to 8)'),
              confidence: z
                .number()
                .min(MIN_CONFIDENCE)
                .max(MAX_CONFIDENCE)
                .optional()
                .describe('Optional confidence score from 0.1 to 1.0 (default 0.75)'),
            }),
          },
        ),
    },
    {
      name: 'forget_reading_insight',
      label: '忘记阅读记忆',
      privacy: 'public-only',
      riskLevel: 'write-reversible',
      requiresApproval: false,
      category: 'memory',
      pluginId: READING_MEMORY_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({ id_or_key }) => {
            if (isHostActiveContextPrivate(host)) {
              return JSON.stringify({
                _summary: '私密书籍上下文不允许操作阅读记忆',
                forgotten: false,
                reason: 'private_book_excluded',
              });
            }
            const forgotten = store.forget(id_or_key);
            if (forgotten) {
              host.recordAction(`已遗忘阅读记忆：${id_or_key}`);
            }
            return JSON.stringify({
              _summary: forgotten
                ? `已删除阅读记忆：${id_or_key}`
                : `未找到匹配的阅读记忆：${id_or_key}`,
              forgotten,
              id_or_key,
            });
          },
          {
            name: 'forget_reading_insight',
            description:
              'Delete a saved public reading memory entry by its entry id or normalized key.',
            schema: z.object({
              id_or_key: z
                .string()
                .min(1)
                .max(MAX_TITLE_LENGTH)
                .describe('Memory entry id or normalized key to forget'),
            }),
          },
        ),
    },
  ];
}

/**
 * Microkernel `agent.tools` provider wrapper for Plip's local Reading Memory.
 */
export function createReadingMemoryToolProvider(
  store: ReadingMemoryStore = defaultReadingMemoryStore,
): ReadingMemoryToolProvider {
  return {
    id: READING_MEMORY_TOOL_PROVIDER_ID,
    pluginId: READING_MEMORY_PLUGIN_ID,
    load: <TTool>() => createReadingMemoryAgentToolContributions<TTool>(store),
  };
}
