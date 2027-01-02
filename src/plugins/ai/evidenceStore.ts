import type { AgentWebSource, RagSearchResult } from '../../types/book';
import { computeEvidenceContentHash, verifyQuoteInPassage } from './ragEvidence';

export const EVIDENCE_SNAPSHOT_VERSION = 1 as const;

export interface BookEvidenceRecord {
  id: string;
  kind: 'book';
  refIndex: number;
  bookId: string;
  bookTitle: string;
  chapterIndex: number;
  chapterTitle: string;
  blockStart: number;
  blockEnd: number;
  quote?: string;
  startOffset?: number;
  blockIndex?: number;
  contentHash: string;
  matchMode: string;
  score: number;
  snippet: string;
  hit: RagSearchResult;
}

export interface WebEvidenceRecord {
  id: string;
  kind: 'web';
  refIndex: number;
  url: string;
  normalizedUrl: string;
  title: string;
  snippet: string;
  siteName?: string;
  publishedAt?: string;
  engine?: string;
  fetched: boolean;
  source: AgentWebSource;
}

export interface KnowledgeEvidenceRecord {
  id: string;
  kind: 'knowledge';
  idKey: string;
  providerId: string;
  title: string;
  content: string;
  bookId?: string;
}

export interface KnowledgeSnippetInput {
  idKey: string;
  providerId: string;
  title: string;
  content: string;
  bookId?: string;
}

export type EvidenceRecord =
  | BookEvidenceRecord
  | WebEvidenceRecord
  | KnowledgeEvidenceRecord;

export interface BookRefVerificationResult {
  valid: boolean;
  reason?: string;
}

export interface CompactBookEvidenceEntry {
  id: string;
  kind: 'book';
  refIndex: number;
  bookId: string;
  chapterIndex: number;
  blockStart: number;
  blockEnd: number;
  contentHash: string;
  title: string;
}

export interface CompactWebEvidenceEntry {
  id: string;
  kind: 'web';
  refIndex: number;
  url: string;
  contentHash: string;
  title: string;
}

export interface CompactKnowledgeEvidenceEntry {
  id: string;
  kind: 'knowledge';
  idKey: string;
  providerId: string;
  bookId?: string;
  contentHash: string;
  title: string;
}

export type CompactEvidenceEntry =
  | CompactBookEvidenceEntry
  | CompactWebEvidenceEntry
  | CompactKnowledgeEvidenceEntry;

export interface CompactEvidenceSnapshot {
  version: typeof EVIDENCE_SNAPSHOT_VERSION;
  revision: number;
  bookCount: number;
  webCount: number;
  knowledgeCount: number;
  entries: CompactEvidenceEntry[];
}

export function normalizeEvidenceUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

function readOptionalContentHash(hit: RagSearchResult): string {
  const candidate = (hit as RagSearchResult & { contentHash?: unknown }).contentHash;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }
  return computeEvidenceContentHash(hit.content || hit.snippet || '');
}

function buildBookAnchorKey(hit: RagSearchResult): string | null {
  if (!hit.source) return null;
  return `${hit.bookId}\0${hit.chapterIndex}\0${hit.source.blockIndex}\0${hit.source.startOffset}`;
}

function mergeUniqueTerms(a: ReadonlyArray<string>, b: ReadonlyArray<string>): string[] {
  if (b.length === 0) return a.slice();
  const out = a.slice();
  const seen = new Set(a);
  for (const term of b) {
    if (!term || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

function clampTitle(title: string, maxLen = 140): string {
  const clean = title.trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Versioned, platform-agnostic evidence store for verifiable book citations `[N]`,
 * web sources `[WN]`, and plugin/knowledge snippets collected during an agent turn.
 */
export class EvidenceStore {
  private readonly bookRecords: BookEvidenceRecord[] = [];
  private readonly webRecords: WebEvidenceRecord[] = [];
  private readonly knowledgeRecords: KnowledgeEvidenceRecord[] = [];

  private readonly recordsById = new Map<string, EvidenceRecord>();
  private readonly bookRefByChunkId = new Map<string, number>();
  private readonly bookRefByAnchor = new Map<string, number>();
  private readonly webRefByUrl = new Map<string, number>();
  private readonly knowledgeIndexByKey = new Map<string, number>();

  private revision = 0;

  getRevision(): number {
    return this.revision;
  }

  getBookCount(): number {
    return this.bookRecords.length;
  }

  getWebCount(): number {
    return this.webRecords.length;
  }

  getKnowledgeCount(): number {
    return this.knowledgeRecords.length;
  }

  getBookHits(): RagSearchResult[] {
    return this.bookRecords.map((record) => record.hit);
  }

  getBookRecords(): BookEvidenceRecord[] {
    return this.bookRecords.slice();
  }

  getWebSources(): AgentWebSource[] {
    return this.webRecords.map((record) => record.source);
  }

  getWebRecords(): WebEvidenceRecord[] {
    return this.webRecords.slice();
  }

  getKnowledgeSnippets(): KnowledgeEvidenceRecord[] {
    return this.knowledgeRecords.slice();
  }

  addBookHit(hit: RagSearchResult): number {
    const chunkKey = hit.chunkId;
    const anchorKey = buildBookAnchorKey(hit);

    let existingRef = chunkKey ? this.bookRefByChunkId.get(chunkKey) : undefined;
    if (existingRef === undefined && anchorKey) {
      existingRef = this.bookRefByAnchor.get(anchorKey);
    }

    if (existingRef !== undefined) {
      const existing = this.bookRecords[existingRef - 1]!;
      const mergedTerms = mergeUniqueTerms(existing.hit.matchedTerms ?? [], hit.matchedTerms ?? []);
      const preferIncomingAnchor = Boolean(hit.source?.quote) && !existing.quote;
      const bestScore = Math.max(existing.score, hit.score);
      const updatedHit: RagSearchResult = {
        ...existing.hit,
        ...(preferIncomingAnchor ? { source: hit.source, snippet: hit.source?.quote ?? hit.snippet } : {}),
        score: bestScore,
        matchedTerms: mergedTerms,
      };
      const updatedRecord: BookEvidenceRecord = {
        ...existing,
        quote: preferIncomingAnchor ? hit.source?.quote : existing.quote,
        startOffset: preferIncomingAnchor ? hit.source?.startOffset : existing.startOffset,
        blockIndex: preferIncomingAnchor ? hit.source?.blockIndex : existing.blockIndex,
        snippet: updatedHit.snippet,
        score: bestScore,
        hit: updatedHit,
      };

      const changed =
        preferIncomingAnchor
        || bestScore !== existing.score
        || mergedTerms.length !== (existing.hit.matchedTerms?.length ?? 0);

      if (changed) {
        this.bookRecords[existingRef - 1] = updatedRecord;
        this.recordsById.set(updatedRecord.id, updatedRecord);
        this.revision += 1;
      }

      if (chunkKey) this.bookRefByChunkId.set(chunkKey, existingRef);
      if (anchorKey) this.bookRefByAnchor.set(anchorKey, existingRef);
      return existingRef;
    }

    const refIndex = this.bookRecords.length + 1;
    const id = `book:${refIndex}`;
    const contentHash = readOptionalContentHash(hit);
    const storedHit: RagSearchResult = {
      ...hit,
      matchedTerms: (hit.matchedTerms ?? []).slice(),
    };
    const record: BookEvidenceRecord = {
      id,
      kind: 'book',
      refIndex,
      bookId: storedHit.bookId,
      bookTitle: storedHit.bookTitle,
      chapterIndex: storedHit.chapterIndex,
      chapterTitle: storedHit.chapterTitle,
      blockStart: storedHit.blockStart,
      blockEnd: storedHit.blockEnd,
      quote: storedHit.source?.quote,
      startOffset: storedHit.source?.startOffset,
      blockIndex: storedHit.source?.blockIndex,
      contentHash,
      matchMode: storedHit.matchMode,
      score: storedHit.score,
      snippet: storedHit.snippet,
      hit: storedHit,
    };

    this.bookRecords.push(record);
    this.recordsById.set(id, record);
    if (chunkKey) this.bookRefByChunkId.set(chunkKey, refIndex);
    if (anchorKey) this.bookRefByAnchor.set(anchorKey, refIndex);
    this.revision += 1;
    return refIndex;
  }

  addWebSource(source: AgentWebSource): number {
    const normalizedUrl = normalizeEvidenceUrl(source.url);
    const existingRef = this.webRefByUrl.get(normalizedUrl);

    if (existingRef !== undefined) {
      const prev = this.webRecords[existingRef - 1]!;
      const mergedTitle = source.title && source.title.trim().length > prev.title.trim().length
        ? source.title
        : prev.title || source.title;
      const mergedSnippet = source.snippet && source.snippet.length > prev.snippet.length
        ? source.snippet
        : prev.snippet;
      const mergedSiteName = source.siteName || prev.siteName;
      const mergedPublishedAt = source.publishedAt || prev.publishedAt;
      const mergedEngine = source.engine || prev.engine;
      const mergedFetched = Boolean(prev.fetched || source.fetched);

      const mergedSource: AgentWebSource = {
        ...prev.source,
        title: mergedTitle,
        snippet: mergedSnippet,
        siteName: mergedSiteName,
        publishedAt: mergedPublishedAt,
        engine: mergedEngine,
        fetched: mergedFetched,
      };
      const updatedRecord: WebEvidenceRecord = {
        ...prev,
        title: mergedTitle,
        snippet: mergedSnippet,
        siteName: mergedSiteName,
        publishedAt: mergedPublishedAt,
        engine: mergedEngine,
        fetched: mergedFetched,
        source: mergedSource,
      };

      const changed =
        mergedTitle !== prev.title
        || mergedSnippet !== prev.snippet
        || mergedSiteName !== prev.siteName
        || mergedPublishedAt !== prev.publishedAt
        || mergedEngine !== prev.engine
        || mergedFetched !== prev.fetched;

      if (changed) {
        this.webRecords[existingRef - 1] = updatedRecord;
        this.recordsById.set(updatedRecord.id, updatedRecord);
        this.revision += 1;
      }
      return existingRef;
    }

    const refIndex = this.webRecords.length + 1;
    const id = `web:${refIndex}`;
    const fetched = Boolean(source.fetched);
    const storedSource: AgentWebSource = { ...source, fetched };
    const record: WebEvidenceRecord = {
      id,
      kind: 'web',
      refIndex,
      url: storedSource.url,
      normalizedUrl,
      title: storedSource.title,
      snippet: storedSource.snippet,
      siteName: storedSource.siteName,
      publishedAt: storedSource.publishedAt,
      engine: storedSource.engine,
      fetched,
      source: storedSource,
    };

    this.webRecords.push(record);
    this.recordsById.set(id, record);
    this.webRefByUrl.set(normalizedUrl, refIndex);
    this.revision += 1;
    return refIndex;
  }

  addKnowledgeSnippet(input: KnowledgeSnippetInput): KnowledgeEvidenceRecord {
    const existingIdx = this.knowledgeIndexByKey.get(input.idKey);
    if (existingIdx !== undefined) {
      const prev = this.knowledgeRecords[existingIdx]!;
      const mergedContent = input.content.length > prev.content.length ? input.content : prev.content;
      const mergedTitle = input.title.trim() ? input.title : prev.title;
      const mergedBookId = input.bookId ?? prev.bookId;
      const updated: KnowledgeEvidenceRecord = {
        ...prev,
        title: mergedTitle,
        content: mergedContent,
        bookId: mergedBookId,
      };
      if (
        mergedContent !== prev.content
        || mergedTitle !== prev.title
        || mergedBookId !== prev.bookId
      ) {
        this.knowledgeRecords[existingIdx] = updated;
        this.recordsById.set(updated.id, updated);
        this.revision += 1;
      }
      return updated;
    }

    const idx = this.knowledgeRecords.length;
    const id = `knowledge:${idx + 1}`;
    const record: KnowledgeEvidenceRecord = {
      id,
      kind: 'knowledge',
      idKey: input.idKey,
      providerId: input.providerId,
      title: input.title,
      content: input.content,
      bookId: input.bookId,
    };

    this.knowledgeRecords.push(record);
    this.knowledgeIndexByKey.set(input.idKey, idx);
    this.recordsById.set(id, record);
    this.revision += 1;
    return record;
  }

  getByRef(kind: 'book', refIndex: number): BookEvidenceRecord | undefined;
  getByRef(kind: 'web', refIndex: number): WebEvidenceRecord | undefined;
  getByRef(kind: 'book' | 'web', refIndex: number): BookEvidenceRecord | WebEvidenceRecord | undefined;
  getByRef(kind: 'book' | 'web', refIndex: number): BookEvidenceRecord | WebEvidenceRecord | undefined {
    if (!Number.isInteger(refIndex) || refIndex < 1) return undefined;
    return kind === 'book' ? this.bookRecords[refIndex - 1] : this.webRecords[refIndex - 1];
  }

  getById(id: string): EvidenceRecord | undefined {
    return this.recordsById.get(id);
  }

  verifyBookRef(refIndex: number, allowedBookIds?: ReadonlySet<string>): BookRefVerificationResult {
    const record = this.getByRef('book', refIndex);
    if (!record) {
      return { valid: false, reason: 'ref_not_found' };
    }
    if (allowedBookIds && !allowedBookIds.has(record.bookId)) {
      return { valid: false, reason: 'book_out_of_scope' };
    }
    if (
      !Number.isInteger(record.chapterIndex)
      || record.chapterIndex < 0
      || !Number.isInteger(record.blockStart)
      || record.blockStart < 0
      || !Number.isInteger(record.blockEnd)
      || record.blockEnd < record.blockStart
    ) {
      return { valid: false, reason: 'invalid_block_range' };
    }
    if (
      record.blockIndex !== undefined
      && (!Number.isInteger(record.blockIndex)
        || record.blockIndex < record.blockStart
        || record.blockIndex > record.blockEnd)
    ) {
      return { valid: false, reason: 'anchor_out_of_range' };
    }
    if (
      record.startOffset !== undefined
      && (!Number.isInteger(record.startOffset) || record.startOffset < 0)
    ) {
      return { valid: false, reason: 'invalid_start_offset' };
    }
    if (record.quote) {
      const passage = record.hit.content || record.snippet;
      if (passage && !verifyQuoteInPassage(passage, record.quote)) {
        return { valid: false, reason: 'anchor_quote_mismatch' };
      }
    }
    return { valid: true };
  }

  verifyDirectQuoteForRef(refIndex: number, quote: string): boolean {
    const record = this.getByRef('book', refIndex);
    if (!record) return false;
    if (verifyQuoteInPassage(record.hit.content, quote)) return true;
    if (record.snippet && verifyQuoteInPassage(record.snippet, quote)) return true;
    if (record.quote && verifyQuoteInPassage(record.quote, quote)) return true;
    return false;
  }

  toCompactSnapshot(options?: { privateBookIds?: ReadonlySet<string> }): CompactEvidenceSnapshot {
    const privateIds = options?.privateBookIds;
    const entries: CompactEvidenceEntry[] = [];

    for (const rec of this.bookRecords) {
      const isPrivate = Boolean(privateIds?.has(rec.bookId));
      entries.push({
        id: rec.id,
        kind: 'book',
        refIndex: rec.refIndex,
        bookId: rec.bookId,
        chapterIndex: rec.chapterIndex,
        blockStart: rec.blockStart,
        blockEnd: rec.blockEnd,
        contentHash: rec.contentHash,
        title: isPrivate ? '[private]' : clampTitle(rec.bookTitle),
      });
    }

    for (const rec of this.webRecords) {
      entries.push({
        id: rec.id,
        kind: 'web',
        refIndex: rec.refIndex,
        url: rec.normalizedUrl,
        contentHash: computeEvidenceContentHash(`${rec.normalizedUrl}\n${rec.title}`),
        title: clampTitle(rec.title),
      });
    }

    for (const rec of this.knowledgeRecords) {
      const isPrivate = Boolean(rec.bookId && privateIds?.has(rec.bookId));
      entries.push({
        id: rec.id,
        kind: 'knowledge',
        idKey: rec.idKey,
        providerId: rec.providerId,
        ...(rec.bookId ? { bookId: rec.bookId } : {}),
        contentHash: computeEvidenceContentHash(rec.content),
        title: isPrivate ? '[private]' : clampTitle(rec.title),
      });
    }

    return {
      version: EVIDENCE_SNAPSHOT_VERSION,
      revision: this.revision,
      bookCount: this.bookRecords.length,
      webCount: this.webRecords.length,
      knowledgeCount: this.knowledgeRecords.length,
      entries,
    };
  }
}
