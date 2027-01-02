import {
  DEFAULT_MAX_REVISIONS_PER_PAGE,
  DEFAULT_MAX_WIKI_PAGES,
  WIKI_BOOST_FACTOR,
  WIKI_ISSUE_KINDS,
  WIKI_PAGE_KINDS,
  WIKI_STORAGE_KEY,
  type FlagWikiIssueInput,
  type FlagWikiIssueResult,
  type LibraryWikiStoreOptions,
  type ObsidianMarkdownFile,
  type ReplaceWikiTextOptions,
  type ReplaceWikiTextResult,
  type ResolveWikiIssueResult,
  type RollbackWikiPageOptions,
  type RollbackWikiPageResult,
  type UpsertWikiPageInput,
  type UpsertWikiPageResult,
  type WikiIndexEntry,
  type WikiIssue,
  type WikiIssueKind,
  type WikiLinkRef,
  type WikiListIndexOptions,
  type WikiPage,
  type WikiPageKind,
  type WikiRevision,
  type WikiSearchMatch,
  type WikiSearchOptions,
  type WikiSourceRef,
  type WikiStorageAdapter,
} from './types';

const VALID_PAGE_KINDS = new Set<string>(WIKI_PAGE_KINDS);
const VALID_ISSUE_KINDS = new Set<string>(WIKI_ISSUE_KINDS);

const MAX_SLUG_STEM_LENGTH = 96;
const MAX_TITLE_LENGTH = 160;
const MAX_SUMMARY_LENGTH = 600;
const MAX_CONTENT_LENGTH = 24_000;
const MAX_ALIAS_LENGTH = 96;
const MAX_ALIASES = 24;
const MAX_CATEGORY_DEPTH = 3;
const MAX_CATEGORY_SEGMENT_LENGTH = 64;
const MAX_SOURCE_REFS = 64;
const MAX_QUOTE_LENGTH = 280;
const MAX_ISSUE_DESCRIPTION_LENGTH = 600;
const MAX_BOOK_TITLE_LENGTH = 160;

const ENGLISH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with',
]);

const JAPANESE_PARTICLES = new Set([
  'の', 'は', 'が', 'を', 'に', 'で', 'と', 'も', 'へ', 'や', 'か', 'ね', 'よ',
]);

interface PersistedWikiEnvelope {
  readonly version: 1;
  readonly pages: ReadonlyArray<WikiPage>;
}

let issueIdCounter = 0;

function generateIssueId(now: number): string {
  issueIdCounter += 1;
  const rand = Math.random().toString(36).slice(2, 7);
  return `wissue_${now.toString(36)}_${issueIdCounter.toString(36)}_${rand}`;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isValidPageKind(kind: unknown): kind is WikiPageKind {
  return typeof kind === 'string' && VALID_PAGE_KINDS.has(kind);
}

function isValidIssueKind(kind: unknown): kind is WikiIssueKind {
  return typeof kind === 'string' && VALID_ISSUE_KINDS.has(kind);
}

function normalizeTitle(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH);
}

function normalizeSummary(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_LENGTH);
}

function normalizeContent(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
    .slice(0, MAX_CONTENT_LENGTH);
}

function deriveSummaryFromContent(content: string): string {
  const plain = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/[#>*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.slice(0, 220);
}

function normalizeAliasKey(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

function stripSlugPrefix(slug: string): string {
  const idx = slug.indexOf('/');
  return idx >= 0 ? slug.slice(idx + 1) : slug;
}

/**
 * Normalize a wiki page slug into canonical `<kind>/<slug>` form
 * (`summary/`, `entity/`, `concept/`, `theme/`) with Unicode/CJK-safe hyphenation.
 */
export function normalizeWikiSlug(raw: string, kind?: WikiPageKind): string {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.normalize('NFKC').replace(/\\/g, '/').trim();
  if (!cleaned) return '';

  // Strip optional markdown anchor fragments (`entity/marcus#bio`).
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx >= 0) {
    cleaned = cleaned.slice(0, hashIdx).trim();
  }
  cleaned = cleaned.replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';

  let resolvedKind: WikiPageKind = kind && isValidPageKind(kind) ? kind : 'concept';
  let stemSource = cleaned;

  const prefixMatch = cleaned.match(/^(summary|entity|concept|theme)\s*\/\s*(.+)$/i);
  if (prefixMatch) {
    const matchedKind = prefixMatch[1].toLowerCase() as WikiPageKind;
    resolvedKind = kind && isValidPageKind(kind) ? kind : matchedKind;
    stemSource = prefixMatch[2];
  }

  const stem = stemSource
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_STEM_LENGTH)
    .replace(/-+$/g, '');

  if (!stem) return '';
  return `${resolvedKind}/${stem}`;
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] ?? '';
        // CommonMark: backtick fence info strings cannot contain backticks.
        if (marker[0] !== '`' || !info.includes('`')) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          continue;
        }
      }
      out.push(line);
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen
        && trimmed[0] === fenceChar
        && [...trimmed].every((ch) => ch === fenceChar)
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }

  return out.join('\n');
}

function stripInlineCodeSpans(text: string): string {
  let out = '';
  let i = 0;
  const len = text.length;

  while (i < len) {
    if (text[i] !== '`') {
      out += text[i];
      i += 1;
      continue;
    }

    let tickCount = 0;
    while (i + tickCount < len && text[i + tickCount] === '`') {
      tickCount += 1;
    }

    let searchPos = i + tickCount;
    let foundClose = -1;
    while (searchPos < len) {
      const nextTick = text.indexOf('`', searchPos);
      if (nextTick === -1) break;
      let runLen = 0;
      while (nextTick + runLen < len && text[nextTick + runLen] === '`') {
        runLen += 1;
      }
      if (runLen === tickCount) {
        foundClose = nextTick + runLen;
        break;
      }
      searchPos = nextTick + runLen;
    }

    if (foundClose >= 0) {
      out += ' ';
      i = foundClose;
    } else {
      out += text.slice(i, i + tickCount);
      i += tickCount;
    }
  }

  return out;
}

/**
 * Parse `[[slug|label]]` and `[[slug]]` wikilinks from Markdown while ignoring
 * fenced code blocks (``` / ~~~) and inline code spans (`...`).
 */
export function extractWikiLinks(markdown: string): WikiLinkRef[] {
  if (typeof markdown !== 'string' || !markdown.includes('[[')) {
    return [];
  }

  const withoutCode = stripInlineCodeSpans(stripFencedCodeBlocks(markdown));
  const linkRe = /\[\[([^\[\]\n]+)\]\]/g;
  const results: WikiLinkRef[] = [];
  const indexBySlug = new Map<string, number>();

  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(withoutCode)) !== null) {
    const inner = match[1].trim();
    if (!inner) continue;
    const pipeIdx = inner.indexOf('|');
    const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
    const rawLabel = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';
    const slug = normalizeWikiSlug(rawTarget);
    if (!slug) continue;

    const existingIdx = indexBySlug.get(slug);
    if (existingIdx !== undefined) {
      if (!results[existingIdx].label && rawLabel) {
        results[existingIdx] = { slug, label: rawLabel };
      }
      continue;
    }

    indexBySlug.set(slug, results.length);
    results.push(rawLabel ? { slug, label: rawLabel } : { slug });
  }

  return results;
}

/**
 * Multilingual lexical tokenizer for CJK Han (2/3-grams), Japanese Kana (2-grams),
 * Korean Hangul (2-grams), and English/alphanumeric terms.
 */
export function tokenizeWikiText(raw: string): { normalized: string; tokens: string[] } {
  const normalized = raw.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return { normalized: '', tokens: [] };

  const primaryTokens = new Set<string>();
  const fallbackTokens = new Set<string>();

  for (const word of normalized.match(/[a-z0-9]{2,}/g) ?? []) {
    if (ENGLISH_STOPWORDS.has(word)) {
      fallbackTokens.add(word);
    } else {
      primaryTokens.add(word);
    }
  }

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

function normalizeAliases(aliases?: ReadonlyArray<string>): string[] {
  if (!Array.isArray(aliases) || aliases.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of aliases) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_ALIAS_LENGTH);
    if (!cleaned) continue;
    const dedupeKey = cleaned.normalize('NFKC').toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(cleaned);
    if (out.length >= MAX_ALIASES) break;
  }
  return out;
}

function normalizeCategoryPath(categoryPath?: ReadonlyArray<string>): string[] {
  if (!Array.isArray(categoryPath) || categoryPath.length === 0) return [];
  const out: string[] = [];
  for (const raw of categoryPath) {
    if (typeof raw !== 'string') continue;
    const segment = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_CATEGORY_SEGMENT_LENGTH);
    if (!segment) continue;
    out.push(segment);
    if (out.length >= MAX_CATEGORY_DEPTH) break;
  }
  return out;
}

function sanitizeSourceRef(raw: unknown): WikiSourceRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.bookId !== 'string' || !candidate.bookId.trim()) return null;

  const bookId = candidate.bookId.trim();
  const chapterIndex =
    typeof candidate.chapterIndex === 'number' && Number.isFinite(candidate.chapterIndex)
      ? Math.max(0, Math.floor(candidate.chapterIndex))
      : 0;
  const blockStart =
    typeof candidate.blockStart === 'number' && Number.isFinite(candidate.blockStart)
      ? Math.max(0, Math.floor(candidate.blockStart))
      : 0;
  const rawBlockEnd =
    typeof candidate.blockEnd === 'number' && Number.isFinite(candidate.blockEnd)
      ? Math.max(0, Math.floor(candidate.blockEnd))
      : blockStart;
  const blockEnd = Math.max(blockStart, rawBlockEnd);

  const bookTitle =
    typeof candidate.bookTitle === 'string' && candidate.bookTitle.trim()
      ? candidate.bookTitle.replace(/\s+/g, ' ').trim().slice(0, MAX_BOOK_TITLE_LENGTH)
      : undefined;
  const chunkId =
    typeof candidate.chunkId === 'string' && candidate.chunkId.trim()
      ? candidate.chunkId.trim()
      : undefined;
  const quote =
    typeof candidate.quote === 'string' && candidate.quote.trim()
      ? candidate.quote.replace(/\s+/g, ' ').trim().slice(0, MAX_QUOTE_LENGTH)
      : undefined;

  return Object.freeze({
    bookId,
    ...(bookTitle ? { bookTitle } : {}),
    chapterIndex,
    blockStart,
    blockEnd,
    ...(chunkId ? { chunkId } : {}),
    ...(quote ? { quote } : {}),
  });
}

function sourceRefKey(ref: WikiSourceRef): string {
  return `${ref.bookId}|${ref.chapterIndex}|${ref.blockStart}|${ref.blockEnd}|${ref.chunkId ?? ''}`;
}

function mergeSourceRefs(
  existing: ReadonlyArray<WikiSourceRef>,
  incoming?: ReadonlyArray<WikiSourceRef>,
): WikiSourceRef[] {
  const byKey = new Map<string, WikiSourceRef>();

  const ingest = (list?: ReadonlyArray<WikiSourceRef>) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const ref = sanitizeSourceRef(raw);
      if (!ref) continue;
      const key = sourceRefKey(ref);
      const prev = byKey.get(key);
      if (!prev) {
        if (byKey.size >= MAX_SOURCE_REFS) continue;
        byKey.set(key, ref);
      } else {
        byKey.set(
          key,
          Object.freeze({
            bookId: prev.bookId,
            ...(ref.bookTitle ?? prev.bookTitle ? { bookTitle: ref.bookTitle ?? prev.bookTitle } : {}),
            chapterIndex: prev.chapterIndex,
            blockStart: prev.blockStart,
            blockEnd: prev.blockEnd,
            ...(ref.chunkId ?? prev.chunkId ? { chunkId: ref.chunkId ?? prev.chunkId } : {}),
            ...(ref.quote ?? prev.quote ? { quote: ref.quote ?? prev.quote } : {}),
          }),
        );
      }
    }
  };

  ingest(existing);
  ingest(incoming);
  return [...byKey.values()];
}

function freezeRevision(rev: WikiRevision): WikiRevision {
  return Object.freeze({
    ...rev,
    categoryPath: Object.freeze([...rev.categoryPath]),
    aliases: Object.freeze([...rev.aliases]),
    sourceRefs: Object.freeze([...rev.sourceRefs]),
  });
}

function freezeIssue(issue: WikiIssue): WikiIssue {
  return Object.freeze({
    ...issue,
    relatedSlugs: Object.freeze([...issue.relatedSlugs]),
  });
}

function freezePage(page: WikiPage): WikiPage {
  return Object.freeze({
    ...page,
    aliases: Object.freeze([...page.aliases]),
    categoryPath: Object.freeze([...page.categoryPath]),
    outgoingLinks: Object.freeze([...page.outgoingLinks]),
    sourceRefs: Object.freeze([...page.sourceRefs]),
    issues: Object.freeze(page.issues.map(freezeIssue)),
    revisions: Object.freeze(page.revisions.map(freezeRevision)),
  });
}

function sanitizePersistedRevision(raw: unknown): WikiRevision | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const revision =
    typeof candidate.revision === 'number' && Number.isFinite(candidate.revision)
      ? Math.max(1, Math.floor(candidate.revision))
      : null;
  if (revision === null) return null;
  if (typeof candidate.title !== 'string' || typeof candidate.content !== 'string') return null;

  const title = normalizeTitle(candidate.title);
  const content = normalizeContent(candidate.content);
  if (!title || !content) return null;

  const summary =
    typeof candidate.summary === 'string' && candidate.summary.trim()
      ? normalizeSummary(candidate.summary)
      : deriveSummaryFromContent(content);
  const categoryPath = normalizeCategoryPath(
    Array.isArray(candidate.categoryPath)
      ? candidate.categoryPath.filter((s): s is string => typeof s === 'string')
      : undefined,
  );
  const aliases = normalizeAliases(
    Array.isArray(candidate.aliases)
      ? candidate.aliases.filter((s): s is string => typeof s === 'string')
      : undefined,
  );
  const sourceRefs = mergeSourceRefs(
    [],
    Array.isArray(candidate.sourceRefs) ? (candidate.sourceRefs as WikiSourceRef[]) : undefined,
  );
  const reason =
    typeof candidate.reason === 'string' && candidate.reason.trim()
      ? candidate.reason.trim().slice(0, 160)
      : undefined;
  const savedAt =
    typeof candidate.savedAt === 'number' && Number.isFinite(candidate.savedAt)
      ? candidate.savedAt
      : Date.now();

  return freezeRevision({
    revision,
    title,
    summary,
    content,
    categoryPath,
    aliases,
    sourceRefs,
    ...(reason ? { reason } : {}),
    savedAt,
  });
}

function sanitizePersistedIssue(raw: unknown): WikiIssue | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return null;
  if (!isValidIssueKind(candidate.kind)) return null;
  if (typeof candidate.description !== 'string' || !candidate.description.trim()) return null;

  const status = candidate.status === 'resolved' ? 'resolved' : 'open';
  const relatedSlugs: string[] = [];
  if (Array.isArray(candidate.relatedSlugs)) {
    const seen = new Set<string>();
    for (const item of candidate.relatedSlugs) {
      if (typeof item !== 'string') continue;
      const slug = normalizeWikiSlug(item);
      if (slug && !seen.has(slug)) {
        seen.add(slug);
        relatedSlugs.push(slug);
      }
    }
  }
  const createdAt =
    typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
      ? candidate.createdAt
      : Date.now();
  const resolvedAt =
    status === 'resolved'
    && typeof candidate.resolvedAt === 'number'
    && Number.isFinite(candidate.resolvedAt)
      ? candidate.resolvedAt
      : undefined;

  return freezeIssue({
    id: candidate.id.trim(),
    kind: candidate.kind,
    description: candidate.description.replace(/\s+/g, ' ').trim().slice(0, MAX_ISSUE_DESCRIPTION_LENGTH),
    relatedSlugs,
    status,
    createdAt,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
  });
}

function sanitizePersistedPage(raw: unknown, maxRevisions: number): WikiPage | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (!isValidPageKind(candidate.kind)) return null;
  if (typeof candidate.title !== 'string' || typeof candidate.content !== 'string') return null;

  const title = normalizeTitle(candidate.title);
  const content = normalizeContent(candidate.content);
  if (!title || !content) return null;

  const slug = normalizeWikiSlug(
    typeof candidate.slug === 'string' && candidate.slug.trim() ? candidate.slug : title,
    candidate.kind,
  );
  if (!slug) return null;

  const summary =
    typeof candidate.summary === 'string' && candidate.summary.trim()
      ? normalizeSummary(candidate.summary)
      : deriveSummaryFromContent(content);
  const aliases = normalizeAliases(
    Array.isArray(candidate.aliases)
      ? candidate.aliases.filter((s): s is string => typeof s === 'string')
      : undefined,
  );
  const categoryPath = normalizeCategoryPath(
    Array.isArray(candidate.categoryPath)
      ? candidate.categoryPath.filter((s): s is string => typeof s === 'string')
      : undefined,
  );
  const outgoingLinks = extractWikiLinks(content)
    .map((link) => link.slug)
    .filter((target) => target !== slug);
  const sourceRefs = mergeSourceRefs(
    [],
    Array.isArray(candidate.sourceRefs) ? (candidate.sourceRefs as WikiSourceRef[]) : undefined,
  );
  const issues: WikiIssue[] = [];
  if (Array.isArray(candidate.issues)) {
    for (const item of candidate.issues) {
      const sanitized = sanitizePersistedIssue(item);
      if (sanitized) issues.push(sanitized);
    }
  }
  const revisions: WikiRevision[] = [];
  if (Array.isArray(candidate.revisions)) {
    for (const item of candidate.revisions) {
      const sanitized = sanitizePersistedRevision(item);
      if (sanitized) revisions.push(sanitized);
    }
  }
  const trimmedRevisions = revisions.slice(-maxRevisions);
  const revision =
    typeof candidate.revision === 'number' && Number.isFinite(candidate.revision)
      ? Math.max(1, Math.floor(candidate.revision))
      : trimmedRevisions.length + 1;
  const createdAt =
    typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
      ? candidate.createdAt
      : Date.now();
  const updatedAt =
    typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
      ? Math.max(createdAt, candidate.updatedAt)
      : createdAt;

  return freezePage({
    slug,
    kind: candidate.kind,
    title,
    summary,
    content,
    aliases,
    categoryPath,
    outgoingLinks,
    sourceRefs,
    issues,
    revision,
    revisions: trimmedRevisions,
    createdAt,
    updatedAt,
  });
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function formatYamlStringList(key: string, items: ReadonlyArray<string>): string {
  if (items.length === 0) {
    return `${key}: []`;
  }
  const lines = items.map((item) => `  - ${yamlScalar(item)}`);
  return `${key}:\n${lines.join('\n')}`;
}

export function createInMemoryWikiStorageAdapter(): WikiStorageAdapter {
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

function createSafeBrowserWikiStorageAdapter(): WikiStorageAdapter {
  const fallback = createInMemoryWikiStorageAdapter();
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

/**
 * Self-Maintaining Personal Library Wiki store.
 *
 * Strictly `public-only`: Private Shelf books (`isPrivate: true` or matching
 * `isPrivateBookId`) are rejected on all write paths and excluded on all read,
 * search, link-graph, and Obsidian export paths.
 */
export class LibraryWikiStore {
  private readonly storage: WikiStorageAdapter;
  private readonly storageKey: string;
  private readonly maxPages: number;
  private readonly maxRevisionsPerPage: number;
  private readonly now: () => number;
  private readonly isPrivateBookId?: (bookId: string) => boolean;
  private pages: Map<string, WikiPage> = new Map();

  constructor(options?: LibraryWikiStoreOptions) {
    this.storage = options?.storage ?? createSafeBrowserWikiStorageAdapter();
    this.storageKey = options?.storageKey ?? WIKI_STORAGE_KEY;
    const rawMaxPages = options?.maxPages ?? DEFAULT_MAX_WIKI_PAGES;
    this.maxPages = Number.isFinite(rawMaxPages)
      ? Math.max(1, Math.floor(rawMaxPages))
      : DEFAULT_MAX_WIKI_PAGES;
    const rawMaxRevs = options?.maxRevisionsPerPage ?? DEFAULT_MAX_REVISIONS_PER_PAGE;
    this.maxRevisionsPerPage = Number.isFinite(rawMaxRevs)
      ? Math.max(1, Math.floor(rawMaxRevs))
      : DEFAULT_MAX_REVISIONS_PER_PAGE;
    this.now = options?.now ?? (() => Date.now());
    this.isPrivateBookId = options?.isPrivateBookId;
    this.load();
  }

  isPrivateBook(bookId?: string): boolean {
    if (!bookId || !this.isPrivateBookId) return false;
    try {
      return this.isPrivateBookId(bookId) === true;
    } catch {
      // Fail closed if privacy predicate throws.
      return true;
    }
  }

  private hasPrivateSourceRef(sourceRefs?: ReadonlyArray<WikiSourceRef>): boolean {
    if (!Array.isArray(sourceRefs) || sourceRefs.length === 0) return false;
    for (const ref of sourceRefs) {
      if (ref && typeof ref.bookId === 'string' && this.isPrivateBook(ref.bookId.trim())) {
        return true;
      }
    }
    return false;
  }

  private hasPrivateBookInPage(page: WikiPage): boolean {
    if (this.hasPrivateSourceRef(page.sourceRefs)) return true;
    for (const rev of page.revisions) {
      if (this.hasPrivateSourceRef(rev.sourceRefs)) return true;
    }
    return false;
  }

  /**
   * Load/reload pages from backing storage, strictly filtering out any page
   * referencing a private book.
   */
  load(): void {
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      raw = null;
    }
    const nextPages = new Map<string, WikiPage>();
    if (!raw) {
      this.pages = nextPages;
      return;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as PersistedWikiEnvelope).pages)
          ? (parsed as PersistedWikiEnvelope).pages
          : [];
      for (const item of list) {
        const page = sanitizePersistedPage(item, this.maxRevisionsPerPage);
        if (!page) continue;
        if (this.hasPrivateBookInPage(page)) continue;
        nextPages.set(page.slug, page);
      }
    } catch {
      // Ignore corrupt persisted data.
    }
    this.pages = nextPages;
  }

  private persist(): void {
    const publicPages: WikiPage[] = [];
    for (const page of this.pages.values()) {
      if (this.hasPrivateBookInPage(page)) continue;
      publicPages.push(page);
    }
    const envelope: PersistedWikiEnvelope = {
      version: 1,
      pages: publicPages,
    };
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(envelope));
    } catch {
      // Never crash callers on storage quota or disabled storage errors.
    }
  }

  private resolvePageRecord(rawSlug: string): WikiPage | undefined {
    const trimmed = typeof rawSlug === 'string' ? rawSlug.trim() : '';
    if (!trimmed) return undefined;
    const direct = this.pages.get(trimmed);
    if (direct) return direct;
    const normalized = normalizeWikiSlug(trimmed);
    if (normalized) {
      const byNorm = this.pages.get(normalized);
      if (byNorm) return byNorm;
    }
    return undefined;
  }

  /**
   * Resolve existing page slug via Slug Continuity: exact slug match, explicit
   * alias-to-slug match, or same-kind title/alias/stem match.
   */
  private findExistingForContinuity(
    input: UpsertWikiPageInput,
    canonicalSlug: string,
  ): WikiPage | undefined {
    const exact = this.pages.get(canonicalSlug);
    if (exact) return exact;

    if (typeof input.slug === 'string' && input.slug.trim()) {
      const rawPrefixSlug = normalizeWikiSlug(input.slug);
      if (rawPrefixSlug && this.pages.has(rawPrefixSlug)) {
        return this.pages.get(rawPrefixSlug);
      }
    }

    const incomingAliases = normalizeAliases(input.aliases);
    for (const alias of incomingAliases) {
      const aliasAsSlug = normalizeWikiSlug(alias);
      if (aliasAsSlug && this.pages.has(aliasAsSlug)) {
        return this.pages.get(aliasAsSlug);
      }
      const aliasWithKind = normalizeWikiSlug(alias, input.kind);
      if (aliasWithKind && this.pages.has(aliasWithKind)) {
        return this.pages.get(aliasWithKind);
      }
    }

    const inputKeys = new Set<string>();
    const titleKey = normalizeAliasKey(input.title);
    if (titleKey) inputKeys.add(titleKey);
    const stemKey = normalizeAliasKey(stripSlugPrefix(canonicalSlug));
    if (stemKey) inputKeys.add(stemKey);
    for (const alias of incomingAliases) {
      const key = normalizeAliasKey(alias);
      if (key) inputKeys.add(key);
    }

    if (inputKeys.size === 0) return undefined;

    for (const page of this.pages.values()) {
      if (page.kind !== input.kind) continue;
      if (inputKeys.has(normalizeAliasKey(page.title))) return page;
      if (inputKeys.has(normalizeAliasKey(stripSlugPrefix(page.slug)))) return page;
      for (const existingAlias of page.aliases) {
        if (inputKeys.has(normalizeAliasKey(existingAlias))) {
          return page;
        }
      }
    }

    return undefined;
  }

  /**
   * Create or update a wiki page with Slug Continuity, automatic revision
   * snapshotting before overwrite, wikilink extraction, and sourceRef/alias deduping.
   */
  upsertPage(input: UpsertWikiPageInput): UpsertWikiPageResult {
    if (input.isPrivate === true || this.hasPrivateSourceRef(input.sourceRefs)) {
      return {
        stored: false,
        action: 'rejected',
        reason: 'private_book_rejected',
      };
    }

    if (!isValidPageKind(input.kind)) {
      return { stored: false, action: 'rejected', reason: 'invalid_input' };
    }

    const title = normalizeTitle(typeof input.title === 'string' ? input.title : '');
    const content = normalizeContent(typeof input.content === 'string' ? input.content : '');
    if (!title || !content) {
      return { stored: false, action: 'rejected', reason: 'invalid_input' };
    }

    const canonicalSlug = normalizeWikiSlug(
      typeof input.slug === 'string' && input.slug.trim() ? input.slug : title,
      input.kind,
    );
    if (!canonicalSlug) {
      return { stored: false, action: 'rejected', reason: 'invalid_input' };
    }

    const summary =
      typeof input.summary === 'string' && input.summary.trim()
        ? normalizeSummary(input.summary)
        : deriveSummaryFromContent(content);
    const incomingAliases = normalizeAliases(input.aliases);
    const incomingCategory = normalizeCategoryPath(input.categoryPath);
    const incomingRefs = mergeSourceRefs([], input.sourceRefs);
    const reason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim().slice(0, 160)
        : undefined;
    const now = this.now();

    const existing = this.findExistingForContinuity(input, canonicalSlug);
    if (existing) {
      if (this.hasPrivateBookInPage(existing)) {
        return {
          stored: false,
          action: 'rejected',
          reason: 'private_book_rejected',
        };
      }

      const snapshot = freezeRevision({
        revision: existing.revision,
        title: existing.title,
        summary: existing.summary,
        content: existing.content,
        categoryPath: existing.categoryPath,
        aliases: existing.aliases,
        sourceRefs: existing.sourceRefs,
        ...(reason ? { reason } : {}),
        savedAt: now,
      });

      const nextRevisions = [...existing.revisions, snapshot].slice(-this.maxRevisionsPerPage);
      const renamedAlias =
        existing.title.normalize('NFKC').toLowerCase() !== title.normalize('NFKC').toLowerCase()
          ? [existing.title]
          : [];
      const mergedAliases = normalizeAliases([
        ...existing.aliases,
        ...renamedAlias,
        ...incomingAliases,
      ]);
      const mergedCategoryPath =
        incomingCategory.length > 0 ? incomingCategory : [...existing.categoryPath];
      const mergedRefs = mergeSourceRefs(existing.sourceRefs, incomingRefs);
      const outgoingLinks = extractWikiLinks(content)
        .map((link) => link.slug)
        .filter((target) => target !== existing.slug);

      const updated = freezePage({
        slug: existing.slug,
        kind: existing.kind,
        title,
        summary,
        content,
        aliases: mergedAliases,
        categoryPath: mergedCategoryPath,
        outgoingLinks,
        sourceRefs: mergedRefs,
        issues: existing.issues,
        revision: existing.revision + 1,
        revisions: nextRevisions,
        createdAt: existing.createdAt,
        updatedAt: Math.max(existing.updatedAt, now),
      });

      this.pages.set(updated.slug, updated);
      this.persist();
      return {
        stored: true,
        action: 'updated',
        page: updated,
      };
    }

    const outgoingLinks = extractWikiLinks(content)
      .map((link) => link.slug)
      .filter((target) => target !== canonicalSlug);

    const created = freezePage({
      slug: canonicalSlug,
      kind: input.kind,
      title,
      summary,
      content,
      aliases: incomingAliases,
      categoryPath: incomingCategory,
      outgoingLinks,
      sourceRefs: incomingRefs,
      issues: [],
      revision: 1,
      revisions: [],
      createdAt: now,
      updatedAt: now,
    });

    this.pages.set(created.slug, created);

    const evictedSlugs: string[] = [];
    if (this.pages.size > this.maxPages) {
      const overflow = this.pages.size - this.maxPages;
      const candidates = [...this.pages.values()]
        .filter((page) => page.slug !== created.slug)
        .sort((a, b) => {
          if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
          return a.slug.localeCompare(b.slug);
        });
      for (const victim of candidates.slice(0, overflow)) {
        this.pages.delete(victim.slug);
        evictedSlugs.push(victim.slug);
      }
    }

    this.persist();
    return {
      stored: true,
      action: 'created',
      page: created,
      ...(evictedSlugs.length > 0 ? { evictedSlugs } : {}),
    };
  }

  /**
   * Exact substring replacement inside a page's markdown content, saving a
   * revision snapshot prior to mutation (inspired by WeKnora `wiki_replace_text.go`).
   */
  replaceTextInPage(
    slug: string,
    find: string,
    replace: string,
    reason?: string,
    options?: ReplaceWikiTextOptions,
  ): ReplaceWikiTextResult {
    if (options?.isPrivate === true) {
      return { updated: false, reason: 'private_book_rejected' };
    }
    if (typeof find !== 'string' || !find || typeof replace !== 'string') {
      return { updated: false, reason: 'invalid_input' };
    }

    const existing = this.resolvePageRecord(slug);
    if (!existing) {
      return { updated: false, reason: 'page_not_found' };
    }
    if (this.hasPrivateBookInPage(existing)) {
      return { updated: false, reason: 'private_book_rejected' };
    }

    const matchIdx = existing.content.indexOf(find);
    if (matchIdx === -1) {
      return { updated: false, reason: 'text_not_found' };
    }

    const rawNextContent = options?.replaceAll
      ? existing.content.split(find).join(replace)
      : existing.content.slice(0, matchIdx) + replace + existing.content.slice(matchIdx + find.length);
    const nextContent = normalizeContent(rawNextContent);
    if (!nextContent) {
      return { updated: false, reason: 'invalid_input' };
    }

    const now = this.now();
    const cleanReason =
      typeof reason === 'string' && reason.trim()
        ? reason.trim().slice(0, 160)
        : 'replace_text';

    const snapshot = freezeRevision({
      revision: existing.revision,
      title: existing.title,
      summary: existing.summary,
      content: existing.content,
      categoryPath: existing.categoryPath,
      aliases: existing.aliases,
      sourceRefs: existing.sourceRefs,
      reason: cleanReason,
      savedAt: now,
    });
    const nextRevisions = [...existing.revisions, snapshot].slice(-this.maxRevisionsPerPage);
    const outgoingLinks = extractWikiLinks(nextContent)
      .map((link) => link.slug)
      .filter((target) => target !== existing.slug);

    const updated = freezePage({
      ...existing,
      content: nextContent,
      outgoingLinks,
      revision: existing.revision + 1,
      revisions: nextRevisions,
      updatedAt: Math.max(existing.updatedAt, now),
    });

    this.pages.set(updated.slug, updated);
    this.persist();
    return { updated: true, page: updated };
  }

  /**
   * Alias for `replaceTextInPage` for callers using the `updatePageText` verb.
   */
  updatePageText(
    slug: string,
    find: string,
    replace: string,
    reason?: string,
    options?: ReplaceWikiTextOptions,
  ): ReplaceWikiTextResult {
    return this.replaceTextInPage(slug, find, replace, reason, options);
  }

  /**
   * Restore a wiki page to a previous saved `WikiRevision`, saving a snapshot
   * of the current state before rolling back.
   */
  rollbackPage(
    slug: string,
    targetRevision: number,
    options?: RollbackWikiPageOptions,
  ): RollbackWikiPageResult {
    if (options?.isPrivate === true) {
      return { rolledBack: false, reason: 'private_book_rejected' };
    }
    const existing = this.resolvePageRecord(slug);
    if (!existing) {
      return { rolledBack: false, reason: 'page_not_found' };
    }
    if (this.hasPrivateBookInPage(existing)) {
      return { rolledBack: false, reason: 'private_book_rejected' };
    }

    const target = existing.revisions.find((rev) => rev.revision === targetRevision);
    if (!target) {
      return { rolledBack: false, reason: 'revision_not_found' };
    }
    if (this.hasPrivateSourceRef(target.sourceRefs)) {
      return { rolledBack: false, reason: 'private_book_rejected' };
    }

    const now = this.now();
    const preRollbackSnapshot = freezeRevision({
      revision: existing.revision,
      title: existing.title,
      summary: existing.summary,
      content: existing.content,
      categoryPath: existing.categoryPath,
      aliases: existing.aliases,
      sourceRefs: existing.sourceRefs,
      reason: `rollback_to_r${targetRevision}`,
      savedAt: now,
    });

    const nextRevisions = [...existing.revisions, preRollbackSnapshot].slice(
      -this.maxRevisionsPerPage,
    );
    const outgoingLinks = extractWikiLinks(target.content)
      .map((link) => link.slug)
      .filter((linkSlug) => linkSlug !== existing.slug);

    const restored = freezePage({
      ...existing,
      title: target.title,
      summary: target.summary,
      content: target.content,
      categoryPath: target.categoryPath,
      aliases: target.aliases,
      sourceRefs: target.sourceRefs,
      outgoingLinks,
      revision: existing.revision + 1,
      revisions: nextRevisions,
      updatedAt: Math.max(existing.updatedAt, now),
    });

    this.pages.set(restored.slug, restored);
    this.persist();
    return { rolledBack: true, page: restored };
  }

  deletePage(slug: string): boolean {
    const existing = this.resolvePageRecord(slug);
    if (!existing || this.hasPrivateBookInPage(existing)) {
      return false;
    }
    this.pages.delete(existing.slug);
    this.persist();
    return true;
  }

  getPage(slug: string): WikiPage | undefined {
    const page = this.resolvePageRecord(slug);
    if (!page || this.hasPrivateBookInPage(page)) {
      return undefined;
    }
    return page;
  }

  /**
   * Return all public pages that link to `slug` via `[[slug]]` / `[[slug|label]]`.
   */
  getBacklinks(slug: string): ReadonlyArray<WikiPage> {
    const resolved = this.resolvePageRecord(slug);
    if (resolved && this.hasPrivateBookInPage(resolved)) {
      return [];
    }
    const targetSlug = resolved ? resolved.slug : normalizeWikiSlug(slug);
    if (!targetSlug) return [];

    const backlinks: WikiPage[] = [];
    for (const page of this.pages.values()) {
      if (page.slug === targetSlug) continue;
      if (this.hasPrivateBookInPage(page)) continue;
      if (page.outgoingLinks.includes(targetSlug)) {
        backlinks.push(page);
      }
    }

    backlinks.sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.slug.localeCompare(b.slug);
    });
    return backlinks;
  }

  listPages(options?: WikiListIndexOptions): ReadonlyArray<WikiPage> {
    const rawLimit = options?.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(0, Math.floor(rawLimit))
        : undefined;
    if (limit === 0) return [];

    const bookId = options?.bookId?.trim();
    if (bookId && this.isPrivateBook(bookId)) {
      return [];
    }

    const kind = options?.kind;
    const categoryQuery = options?.category?.normalize('NFKC').trim().toLowerCase();

    const filtered: WikiPage[] = [];
    for (const page of this.pages.values()) {
      if (this.hasPrivateBookInPage(page)) continue;
      if (kind && page.kind !== kind) continue;
      if (bookId && !page.sourceRefs.some((ref) => ref.bookId === bookId)) continue;
      if (categoryQuery) {
        const joined = page.categoryPath.join('/').normalize('NFKC').toLowerCase();
        const matchesSegment = page.categoryPath.some(
          (seg) => seg.normalize('NFKC').toLowerCase() === categoryQuery,
        );
        if (!matchesSegment && joined !== categoryQuery && !joined.startsWith(`${categoryQuery}/`)) {
          continue;
        }
      }
      filtered.push(page);
    }

    filtered.sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.slug.localeCompare(b.slug);
    });

    return limit !== undefined ? filtered.slice(0, limit) : filtered;
  }

  listIndex(options?: WikiListIndexOptions): ReadonlyArray<WikiIndexEntry> {
    const backlinkCounts = new Map<string, number>();
    for (const page of this.pages.values()) {
      if (this.hasPrivateBookInPage(page)) continue;
      for (const target of page.outgoingLinks) {
        backlinkCounts.set(target, (backlinkCounts.get(target) ?? 0) + 1);
      }
    }

    const pages = this.listPages(options);
    return pages.map((page): WikiIndexEntry => {
      const bookIds = [...new Set(page.sourceRefs.map((ref) => ref.bookId))];
      const openIssueCount = page.issues.filter((issue) => issue.status === 'open').length;
      return Object.freeze({
        slug: page.slug,
        kind: page.kind,
        title: page.title,
        summary: page.summary,
        aliases: page.aliases,
        categoryPath: page.categoryPath,
        bookIds: Object.freeze(bookIds),
        outgoingLinkCount: page.outgoingLinks.length,
        backlinkCount: backlinkCounts.get(page.slug) ?? 0,
        openIssueCount,
        revision: page.revision,
        updatedAt: page.updatedAt,
      });
    });
  }

  flagIssue(slug: string, input: FlagWikiIssueInput): FlagWikiIssueResult {
    if (input.isPrivate === true) {
      return { flagged: false, reason: 'private_book_rejected' };
    }
    if (!isValidIssueKind(input.kind)) {
      return { flagged: false, reason: 'invalid_input' };
    }
    const description =
      typeof input.description === 'string'
        ? input.description.replace(/\s+/g, ' ').trim().slice(0, MAX_ISSUE_DESCRIPTION_LENGTH)
        : '';
    if (!description) {
      return { flagged: false, reason: 'invalid_input' };
    }

    const existing = this.resolvePageRecord(slug);
    if (!existing) {
      return { flagged: false, reason: 'page_not_found' };
    }
    if (this.hasPrivateBookInPage(existing)) {
      return { flagged: false, reason: 'private_book_rejected' };
    }

    const relatedSlugs: string[] = [];
    if (Array.isArray(input.relatedSlugs)) {
      const seen = new Set<string>();
      for (const rawRel of input.relatedSlugs) {
        if (typeof rawRel !== 'string') continue;
        const normalizedRel = normalizeWikiSlug(rawRel);
        if (!normalizedRel || seen.has(normalizedRel)) continue;
        const relPage = this.pages.get(normalizedRel);
        if (relPage && this.hasPrivateBookInPage(relPage)) continue;
        seen.add(normalizedRel);
        relatedSlugs.push(normalizedRel);
      }
    }

    const now = this.now();
    const issue = freezeIssue({
      id: generateIssueId(now),
      kind: input.kind,
      description,
      relatedSlugs,
      status: 'open',
      createdAt: now,
    });

    const updated = freezePage({
      ...existing,
      issues: [...existing.issues, issue],
      updatedAt: Math.max(existing.updatedAt, now),
    });

    this.pages.set(updated.slug, updated);
    this.persist();
    return { flagged: true, issue, page: updated };
  }

  resolveIssue(slug: string, issueId: string): ResolveWikiIssueResult {
    const existing = this.resolvePageRecord(slug);
    if (!existing) {
      return { resolved: false, reason: 'page_not_found' };
    }
    if (this.hasPrivateBookInPage(existing)) {
      return { resolved: false, reason: 'private_book_rejected' };
    }

    const trimmedId = typeof issueId === 'string' ? issueId.trim() : '';
    const idx = existing.issues.findIndex((issue) => issue.id === trimmedId);
    if (idx === -1) {
      return { resolved: false, reason: 'issue_not_found' };
    }

    const now = this.now();
    const targetIssue = existing.issues[idx];
    const resolvedIssue = freezeIssue({
      ...targetIssue,
      status: 'resolved',
      resolvedAt: targetIssue.resolvedAt ?? now,
    });
    const nextIssues = [...existing.issues];
    nextIssues[idx] = resolvedIssue;

    const updated = freezePage({
      ...existing,
      issues: nextIssues,
      updatedAt: Math.max(existing.updatedAt, now),
    });

    this.pages.set(updated.slug, updated);
    this.persist();
    return { resolved: true, issue: resolvedIssue, page: updated };
  }

  /**
   * Multilingual CJK (2/3-gram) + Japanese Kana + Hangul + English lexical
   * scorer across title, aliases, summary, categoryPath, and content, applying
   * `WIKI_BOOST_FACTOR` (capped at 0.99) when `applyWikiBoost !== false`.
   */
  search(query: string, options?: WikiSearchOptions): ReadonlyArray<WikiSearchMatch> {
    const rawLimit = options?.limit ?? 8;
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 8;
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

    let allowedKinds: Set<WikiPageKind> | null = null;
    if (options?.kinds !== undefined) {
      if (options.kinds.length === 0) return [];
      allowedKinds = new Set(options.kinds);
    }

    const { normalized, tokens } = tokenizeWikiText(query ?? '');
    if (!normalized || tokens.length === 0) return [];

    const applyBoost = options?.applyWikiBoost !== false;
    const matches: WikiSearchMatch[] = [];

    for (const page of this.pages.values()) {
      if (this.hasPrivateBookInPage(page)) continue;
      if (allowedKinds && !allowedKinds.has(page.kind)) continue;
      if (allowedBookIds) {
        const matchesBook = page.sourceRefs.some((ref) => allowedBookIds!.has(ref.bookId));
        if (!matchesBook) continue;
      }

      const titleLower = page.title.normalize('NFKC').toLowerCase();
      const slugLower = page.slug.normalize('NFKC').toLowerCase();
      const aliasesLower = page.aliases.map((a) => a.normalize('NFKC').toLowerCase());
      const summaryLower = page.summary.normalize('NFKC').toLowerCase();
      const categoryLower = page.categoryPath.map((c) => c.normalize('NFKC').toLowerCase());
      const contentLower = page.content.normalize('NFKC').toLowerCase();

      let lexicalRaw = 0;
      const matchedTerms: string[] = [];

      for (const token of tokens) {
        const tokenWeight = token.length >= 3 ? 1.35 : 1.0;
        let hit = false;
        if (titleLower.includes(token)) {
          lexicalRaw += 3.4 * tokenWeight;
          hit = true;
        }
        if (aliasesLower.some((alias) => alias.includes(token))) {
          lexicalRaw += 3.0 * tokenWeight;
          hit = true;
        }
        if (slugLower.includes(token)) {
          lexicalRaw += 2.2 * tokenWeight;
          hit = true;
        }
        if (summaryLower.includes(token)) {
          lexicalRaw += 2.2 * tokenWeight;
          hit = true;
        }
        if (categoryLower.some((cat) => cat.includes(token))) {
          lexicalRaw += 2.0 * tokenWeight;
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
        if (titleLower.includes(normalized)) phraseBonus += 4.0;
        if (aliasesLower.some((alias) => alias === normalized || alias.includes(normalized))) {
          phraseBonus += 3.5;
        }
        if (summaryLower.includes(normalized)) phraseBonus += 2.4;
        if (categoryLower.some((cat) => cat === normalized || cat.includes(normalized))) {
          phraseBonus += 2.0;
        }
        if (contentLower.includes(normalized)) phraseBonus += 1.6;
      }

      const totalLexical = lexicalRaw + phraseBonus;
      if (totalLexical <= 0) continue;

      const coverage = matchedTerms.length / tokens.length;
      const rawScore = round3(
        Math.min(
          0.95,
          Math.max(
            0.01,
            (totalLexical / (totalLexical + 5.0))
              * (0.55 + 0.45 * Math.max(coverage, phraseBonus > 0 ? 0.5 : 0))
              * 0.85,
          ),
        ),
      );
      const score = applyBoost
        ? round3(Math.min(0.99, rawScore * WIKI_BOOST_FACTOR))
        : rawScore;

      matches.push({
        page,
        score,
        rawScore,
        boosted: applyBoost,
        matchedTerms,
      });
    }

    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
      if (b.page.updatedAt !== a.page.updatedAt) return b.page.updatedAt - a.page.updatedAt;
      return a.page.slug.localeCompare(b.page.slug);
    });

    return matches.slice(0, limit);
  }

  /**
   * Export all strictly public wiki pages as Obsidian-compatible Markdown files
   * with YAML frontmatter, preserved `[[slug|label]]` wikilinks, and a
   * `## Sources` citation section.
   */
  exportObsidianMarkdown(): ObsidianMarkdownFile[] {
    const publicPages = [...this.pages.values()]
      .filter((page) => !this.hasPrivateBookInPage(page))
      .sort((a, b) => a.slug.localeCompare(b.slug));

    return publicPages.map((page): ObsidianMarkdownFile => {
      const books = [...new Set(page.sourceRefs.map((ref) => ref.bookId))];
      const frontmatterLines = [
        '---',
        `slug: ${yamlScalar(page.slug)}`,
        `kind: ${yamlScalar(page.kind)}`,
        formatYamlStringList('aliases', page.aliases),
        formatYamlStringList('category', page.categoryPath),
        formatYamlStringList('books', books),
        `revision: ${page.revision}`,
        `updatedAt: ${yamlScalar(new Date(page.updatedAt).toISOString())}`,
        '---',
      ];

      const bodyParts: string[] = [
        frontmatterLines.join('\n'),
        `# ${page.title}`,
      ];

      if (page.summary) {
        bodyParts.push(`> ${page.summary}`);
      }

      bodyParts.push(page.content);

      const sourceLines: string[] = ['## Sources'];
      if (page.sourceRefs.length === 0) {
        sourceLines.push('', '_No direct book citations recorded._');
      } else {
        sourceLines.push('');
        for (const ref of page.sourceRefs) {
          const titlePart = ref.bookTitle
            ? `**${ref.bookTitle}** (\`${ref.bookId}\`)`
            : `\`${ref.bookId}\``;
          const locPart = `Chapter ${ref.chapterIndex + 1} (blocks ${ref.blockStart}-${ref.blockEnd})`;
          const chunkPart = ref.chunkId ? ` [${ref.chunkId}]` : '';
          const quotePart = ref.quote ? `: "${ref.quote}"` : '';
          sourceLines.push(`- ${titlePart}, ${locPart}${chunkPart}${quotePart}`);
        }
      }
      bodyParts.push(sourceLines.join('\n'));

      const openIssues = page.issues.filter((issue) => issue.status === 'open');
      if (openIssues.length > 0) {
        const issueLines = ['## Open Issues', ''];
        for (const issue of openIssues) {
          const related =
            issue.relatedSlugs.length > 0
              ? ` (${issue.relatedSlugs.map((s) => `[[${s}]]`).join(', ')})`
              : '';
          issueLines.push(`- **[${issue.kind}]** ${issue.description}${related}`);
        }
        bodyParts.push(issueLines.join('\n'));
      }

      return {
        path: `${page.slug}.md`,
        markdown: `${bodyParts.join('\n\n')}\n`,
      };
    });
  }

  clear(): void {
    this.pages.clear();
    try {
      if (this.storage.removeItem) {
        this.storage.removeItem(this.storageKey);
      } else {
        this.storage.setItem(this.storageKey, JSON.stringify({ version: 1, pages: [] }));
      }
    } catch {
      // Ignore storage cleanup errors.
    }
  }
}

export const defaultLibraryWikiStore = new LibraryWikiStore();
