import {
  WIKI_PAGE_KINDS,
  type WikiCandidateSkeleton,
  type WikiHandledChunk,
  type WikiIngestBookInput,
  type WikiIngestChunk,
  type WikiPageKind,
  type WikiSourceRef,
} from './types';
import {
  LibraryWikiStore,
  normalizeWikiSlug,
  tokenizeWikiText,
} from './wikiStore';

export const DEFAULT_PASS0_MAX_CHARS = 24_000;
export const DEFAULT_CITATION_BATCH_CHAR_LIMIT = 12_000;

const VALID_KINDS = new Set<string>(WIKI_PAGE_KINDS);
const MAX_QUOTE_EXCERPT = 180;

export interface ChunkHandleTable {
  readonly entries: ReadonlyArray<WikiHandledChunk>;
  readonly byHandle: ReadonlyMap<string, WikiHandledChunk>;
  resolveHandle(handle: string): WikiSourceRef | null;
  resolveHandles(handles: ReadonlyArray<string>): ReadonlyArray<WikiSourceRef>;
  formatForPrompt(handles?: ReadonlyArray<string>): string;
}

export interface CandidateSlugPromptInput {
  readonly content: string;
  readonly language?: string;
  readonly previousSlugs?: ReadonlyArray<string>;
  readonly bookTitle?: string;
}

export interface ChunkCitationPromptInput {
  readonly candidates: ReadonlyArray<Pick<WikiCandidateSkeleton, 'slug' | 'kind' | 'title' | 'summary'>>;
  readonly handledChunks: ReadonlyArray<WikiHandledChunk>;
  readonly language?: string;
}

export interface TaxonomyPlanPromptInput {
  readonly existingCategories: ReadonlyArray<ReadonlyArray<string> | string>;
  readonly items: ReadonlyArray<Pick<WikiCandidateSkeleton, 'slug' | 'kind' | 'title' | 'summary'>>;
  readonly language?: string;
}

export interface LongBookSummaryPageRef {
  readonly slug: string;
  readonly title: string;
  readonly kind?: WikiPageKind;
  readonly summary?: string;
}

export interface LongBookSummaryPromptInput {
  readonly segments: ReadonlyArray<string>;
  readonly availablePages: ReadonlyArray<LongBookSummaryPageRef>;
  readonly language?: string;
  readonly bookTitle?: string;
}

export interface LongBookSummaryPrompts {
  readonly sharedPrefix: string;
  readonly mapPrompts: ReadonlyArray<string>;
  readonly reducePrompt: (segmentSummaries: ReadonlyArray<string>) => string;
}

export interface IngestBookIntoWikiOptions {
  readonly book: WikiIngestBookInput;
  readonly chunks: ReadonlyArray<WikiIngestChunk>;
  readonly store: LibraryWikiStore;
  readonly generateJson: (prompt: string) => Promise<string>;
  readonly language?: string;
  readonly maxPass0Chars?: number;
  readonly maxCitationBatchChars?: number;
  readonly signal?: AbortSignal;
}

export interface IngestBookIntoWikiResult {
  readonly stored: boolean;
  readonly reason?: 'private_book_rejected' | 'empty_chunks' | 'no_candidates' | 'aborted';
  readonly bookId: string;
  readonly upsertedSlugs: ReadonlyArray<string>;
  readonly groundedPageCount: number;
  readonly droppedFabricatedHandles: ReadonlyArray<string>;
  readonly citationBatches: number;
  readonly pass1FallbackUsed: boolean;
  readonly taxonomyApplied: boolean;
}

function normalizeLanguageLabel(language?: string): string {
  const trimmed = language?.trim();
  return trimmed || 'zh-CN';
}

function compactQuoteExcerpt(text: string): string | undefined {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_QUOTE_EXCERPT
    ? `${cleaned.slice(0, MAX_QUOTE_EXCERPT - 1)}…`
    : cleaned;
}

function formatHandleId(index: number): string {
  return `c${String(index).padStart(3, '0')}`;
}

function formatHandledChunkLine(entry: WikiHandledChunk, maxTextChars?: number): string {
  const rawText = entry.chunk.text.replace(/\s+/g, ' ').trim();
  const body =
    maxTextChars !== undefined && rawText.length > maxTextChars
      ? `${rawText.slice(0, Math.max(1, maxTextChars - 1))}…`
      : rawText;
  const chapterPart = entry.chunk.chapterTitle
    ? `ch=${entry.chunk.chapterIndex} "${entry.chunk.chapterTitle.replace(/"/g, "'")}"`
    : `ch=${entry.chunk.chapterIndex}`;
  return `[${entry.handle}] (${chapterPart}, blocks=${entry.chunk.blockStart}-${entry.chunk.blockEnd}) ${body}`;
}

/**
 * Assign deterministic short handles (`c000`, `c001`, ...) to book chunks and
 * provide strict reverse resolution back to real `WikiSourceRef` objects,
 * rejecting any fabricated or unknown handles.
 */
export function createChunkHandleTable(
  chunks: ReadonlyArray<WikiIngestChunk>,
  book?: { readonly id: string; readonly title?: string },
): ChunkHandleTable {
  const entries: WikiHandledChunk[] = [];
  const byHandle = new Map<string, WikiHandledChunk>();

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const handle = formatHandleId(i);
    const bookId = (book?.id ?? chunk.bookId ?? '').trim();
    const bookTitle = (book?.title ?? chunk.bookTitle ?? '').trim() || undefined;
    const chapterIndex = Number.isFinite(chunk.chapterIndex)
      ? Math.max(0, Math.floor(chunk.chapterIndex))
      : 0;
    const blockStart = Number.isFinite(chunk.blockStart)
      ? Math.max(0, Math.floor(chunk.blockStart))
      : 0;
    const blockEnd = Number.isFinite(chunk.blockEnd)
      ? Math.max(blockStart, Math.floor(chunk.blockEnd))
      : blockStart;
    const quote = compactQuoteExcerpt(chunk.text);

    const sourceRef: WikiSourceRef = Object.freeze({
      bookId,
      ...(bookTitle ? { bookTitle } : {}),
      chapterIndex,
      blockStart,
      blockEnd,
      ...(chunk.chunkId?.trim() ? { chunkId: chunk.chunkId.trim() } : {}),
      ...(quote ? { quote } : {}),
    });

    const entry: WikiHandledChunk = Object.freeze({
      handle,
      chunk,
      sourceRef,
    });
    entries.push(entry);
    byHandle.set(handle, entry);
  }

  return {
    entries: Object.freeze(entries),
    byHandle,
    resolveHandle(handle: string): WikiSourceRef | null {
      if (typeof handle !== 'string') return null;
      const key = handle.trim().toLowerCase();
      const found = byHandle.get(key);
      return found ? found.sourceRef : null;
    },
    resolveHandles(handles: ReadonlyArray<string>): ReadonlyArray<WikiSourceRef> {
      if (!Array.isArray(handles)) return [];
      const seen = new Set<string>();
      const resolved: WikiSourceRef[] = [];
      for (const raw of handles) {
        if (typeof raw !== 'string') continue;
        const key = raw.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        const found = byHandle.get(key);
        if (!found) continue;
        seen.add(key);
        resolved.push(found.sourceRef);
      }
      return resolved;
    },
    formatForPrompt(handles?: ReadonlyArray<string>): string {
      const targetEntries = handles
        ? handles
            .map((h) => byHandle.get(h.trim().toLowerCase()))
            .filter((item): item is WikiHandledChunk => Boolean(item))
        : entries;
      return targetEntries.map((entry) => formatHandledChunkLine(entry)).join('\n');
    },
  };
}

/**
 * Partition handled chunks into prompt batches strictly bounded by `maxBatchChars`
 * (default 12,000 chars per batch).
 */
export function partitionHandledChunksForCitation(
  entries: ReadonlyArray<WikiHandledChunk>,
  maxBatchChars = DEFAULT_CITATION_BATCH_CHAR_LIMIT,
): ReadonlyArray<ReadonlyArray<WikiHandledChunk>> {
  const cap = Number.isFinite(maxBatchChars)
    ? Math.max(512, Math.floor(maxBatchChars))
    : DEFAULT_CITATION_BATCH_CHAR_LIMIT;
  if (entries.length === 0) return [];

  const batches: WikiHandledChunk[][] = [];
  let current: WikiHandledChunk[] = [];
  let currentLen = 0;

  for (const entry of entries) {
    const rawLine = formatHandledChunkLine(entry);
    const boundedLine =
      rawLine.length > cap ? formatHandledChunkLine(entry, Math.max(120, cap - 120)) : rawLine;
    const addition = current.length === 0 ? boundedLine.length : boundedLine.length + 1;

    if (current.length > 0 && currentLen + addition > cap) {
      batches.push(current);
      current = [entry];
      currentLen = boundedLine.length;
    } else {
      current.push(entry);
      currentLen += addition;
    }
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

/**
 * Pass 0 KV-cache-friendly prompt: extract candidate wiki page skeletons
 * (summary, entity, concept, theme) with strict Slug Continuity rules.
 */
export function buildCandidateSlugPrompt(input: CandidateSlugPromptInput): string {
  const lang = normalizeLanguageLabel(input.language);
  const sortedSlugs = [...new Set((input.previousSlugs ?? []).map((s) => s.trim()).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b),
  );

  const staticInstructions = [
    'You are maintaining a personal reading library wiki.',
    'Extract high-value, durable wiki page skeletons from the book content below.',
    '',
    'RULES:',
    '1. Allowed page kinds: "summary", "entity", "concept", "theme".',
    '2. Canonical slug format MUST be "<kind>/<hyphenated-slug>" (e.g. "entity/marcus-aurelius", "concept/dichotomy-of-control", "theme/stoic-ethics", "summary/meditations").',
    '3. SLUG CONTINUITY (CRITICAL): If an entity, concept, theme, or summary refers to an existing topic in <existing_slugs>, you MUST reuse that EXACT slug rather than inventing a new synonym slug.',
    '4. Write concise, factual Markdown in "content" and cross-link related pages using [[slug|label]] syntax.',
    `5. Output language for titles, summaries, and content: ${lang}.`,
    '6. Return STRICT JSON only (no commentary outside JSON) matching this schema:',
    '{"pages":[{"slug":"entity/example","kind":"entity","title":"Example","summary":"1-2 sentence overview","content":"Markdown body with [[concept/related|Related]] links","aliases":["Alias 1"]}]}',
  ].join('\n');

  const existingBlock =
    sortedSlugs.length > 0
      ? `<existing_slugs>\n${sortedSlugs.join('\n')}\n</existing_slugs>`
      : '<existing_slugs>\n(none)\n</existing_slugs>';

  const bookHeader = input.bookTitle?.trim() ? `Book: ${input.bookTitle.trim()}\n` : '';
  return `${staticInstructions}\n\n${existingBlock}\n\n<source_content>\n${bookHeader}${input.content.trim()}\n</source_content>`;
}

/**
 * Pass 1 KV-cache-friendly prompt: ground each candidate wiki slug strictly
 * to real short chunk handles (`c000`, `c001`, ...), forbidding fabrication.
 */
export function buildChunkCitationPrompt(input: ChunkCitationPromptInput): string {
  const lang = normalizeLanguageLabel(input.language);
  const sortedCandidates = [...input.candidates].sort((a, b) => a.slug.localeCompare(b.slug));

  const staticInstructions = [
    'You are grounding wiki pages strictly to verbatim source chunks.',
    '',
    'CITATION RULES (CRITICAL):',
    '1. ONLY cite chunk handles that explicitly appear inside <chunks> (e.g. "c000", "c001").',
    '2. NEVER fabricate, guess, or extrapolate chunk handles not present in <chunks>.',
    '3. If a candidate page is not supported by any chunk in this batch, return an empty "handles": [] array for it.',
    `4. Language hint for optional short quotes: ${lang}.`,
    '5. Return STRICT JSON only matching this schema:',
    '{"citations":[{"slug":"concept/example","handles":["c000","c002"],"quote":"optional brief supporting excerpt"}]}',
  ].join('\n');

  const candidateLines = sortedCandidates.map(
    (c) => `- ${c.slug} [${c.kind}] "${c.title}": ${c.summary}`,
  );
  const candidatesBlock = `<candidates>\n${candidateLines.join('\n')}\n</candidates>`;

  const chunkLines = input.handledChunks.map((entry) =>
    formatHandledChunkLine(entry, DEFAULT_CITATION_BATCH_CHAR_LIMIT - 256),
  );
  const chunksBlock = `<chunks>\n${chunkLines.join('\n')}\n</chunks>`;

  return `${staticInstructions}\n\n${candidatesBlock}\n\n${chunksBlock}`;
}

/**
 * Single-call global taxonomy planner: assigns each wiki page a clean category
 * path of at most 2 levels while reusing existing categories where appropriate.
 */
export function buildTaxonomyPlanPrompt(input: TaxonomyPlanPromptInput): string {
  const lang = normalizeLanguageLabel(input.language);
  const normalizedExisting = [
    ...new Set(
      input.existingCategories
        .map((cat) =>
          typeof cat === 'string'
            ? cat.trim()
            : cat.map((s) => s.trim()).filter(Boolean).slice(0, 2).join(' / '),
        )
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b));

  const sortedItems = [...input.items].sort((a, b) => a.slug.localeCompare(b.slug));

  const staticInstructions = [
    'You are organizing a personal library wiki taxonomy.',
    '',
    'TAXONOMY RULES:',
    '1. Assign every wiki item a categoryPath with 1 to 2 levels MAXIMUM (max depth = 2, e.g. ["Philosophy", "Stoicism"] or ["History"]).',
    '2. Prefer reusing categories from <existing_categories> to keep the tree compact and coherent.',
    `3. Use consistent category labels in language: ${lang}.`,
    '4. Return STRICT JSON only matching this schema:',
    '{"assignments":[{"slug":"concept/example","categoryPath":["TopLevel","SubLevel"]}]}',
  ].join('\n');

  const existingBlock =
    normalizedExisting.length > 0
      ? `<existing_categories>\n${normalizedExisting.join('\n')}\n</existing_categories>`
      : '<existing_categories>\n(none)\n</existing_categories>';

  const itemLines = sortedItems.map(
    (item) => `- ${item.slug} [${item.kind}] "${item.title}": ${item.summary}`,
  );
  const itemsBlock = `<wiki_items>\n${itemLines.join('\n')}\n</wiki_items>`;

  return `${staticInstructions}\n\n${existingBlock}\n\n${itemsBlock}`;
}

/**
 * KV-cache-friendly Map-Reduce prompts for long book summarization.
 *
 * Static instructions and sorted `<available_pages>` are placed strictly BEFORE
 * `<document_segment>` so every map call shares an identical prefix for LLM
 * prompt/KV-cache hits.
 */
export function buildLongBookSummaryPrompts(
  input: LongBookSummaryPromptInput,
): LongBookSummaryPrompts {
  const lang = normalizeLanguageLabel(input.language);
  const sortedPages = [...input.availablePages].sort((a, b) => a.slug.localeCompare(b.slug));

  const pageLines =
    sortedPages.length > 0
      ? sortedPages.map((p) => {
          const kindPart = p.kind ? ` [${p.kind}]` : '';
          const summaryPart = p.summary ? ` — ${p.summary}` : '';
          return `- ${p.slug}${kindPart}: ${p.title}${summaryPart}`;
        })
      : ['(none)'];

  const bookLine = input.bookTitle?.trim()
    ? `Book Title: ${input.bookTitle.trim()}\n`
    : '';

  const sharedPrefix = [
    'You are distilling a long book into a structured, cross-linked Personal Library Wiki summary.',
    '',
    'MAP-REDUCE SUMMARY RULES:',
    '1. Summarize the core arguments, narrative/structural developments, and key evidence in the segment.',
    '2. Cross-link concepts, entities, and themes using [[slug|label]] ONLY from <available_pages>.',
    '3. Do not invent facts or wiki links outside the provided segment and <available_pages>.',
    `4. Write clearly in language: ${lang}.`,
    '',
    `${bookLine}<available_pages>`,
    ...pageLines,
    '</available_pages>',
  ].join('\n');

  const total = input.segments.length;
  const mapPrompts = input.segments.map(
    (segment, index) =>
      `${sharedPrefix}\n\n<document_segment index="${index + 1}" total="${total}">\n${segment.trim()}\n</document_segment>`,
  );

  const reducePrompt = (segmentSummaries: ReadonlyArray<string>): string => {
    const mergedSegments = segmentSummaries
      .map((summary, idx) => `<segment_summary index="${idx + 1}">\n${summary.trim()}\n</segment_summary>`)
      .join('\n\n');
    return [
      sharedPrefix,
      '',
      'MERGE TASK:',
      'Synthesize all <segment_summaries> below into one cohesive book summary wiki page.',
      'Preserve accurate [[slug|label]] links from <available_pages> and return STRICT JSON:',
      '{"title":"...","summary":"2-3 sentence overview","content":"Structured Markdown summary"}',
      '',
      '<segment_summaries>',
      mergedSegments,
      '</segment_summaries>',
    ].join('\n');
  };

  return {
    sharedPrefix,
    mapPrompts,
    reducePrompt,
  };
}

function extractBalancedJsonSubstring(text: string): string | null {
  const startIdx = text.search(/[{[]/);
  if (startIdx === -1) return null;

  const opener = text[startIdx];
  const closer = opener === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === opener) {
      depth += 1;
    } else if (ch === closer) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * Safely parse JSON from LLM output, stripping markdown code fences and
 * recovering embedded JSON objects/arrays without throwing.
 */
export function parseWikiJsonResponse(raw: string): unknown | null {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;

  // Strip surrounding ```json ... ``` or ``` ... ``` fences.
  const fenceMatch = trimmed.match(/^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (fenceMatch) {
    trimmed = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Fall through to balanced JSON extraction.
  }

  const extracted = extractBalancedJsonSubstring(trimmed);
  if (!extracted) return null;
  try {
    return JSON.parse(extracted) as unknown;
  } catch {
    return null;
  }
}

function buildPass0Digest(
  chunks: ReadonlyArray<WikiIngestChunk>,
  maxChars: number,
): string {
  const cap = Number.isFinite(maxChars) ? Math.max(1000, Math.floor(maxChars)) : DEFAULT_PASS0_MAX_CHARS;
  const formatted = chunks.map((chunk) => {
    const header = chunk.chapterTitle
      ? `[Ch.${chunk.chapterIndex + 1} ${chunk.chapterTitle}]`
      : `[Ch.${chunk.chapterIndex + 1}]`;
    return `${header} ${chunk.text.replace(/\s+/g, ' ').trim()}`;
  });

  const joined = formatted.join('\n\n');
  if (joined.length <= cap) return joined;

  // Evenly sample chunks across the book so beginning, middle, and end are represented.
  const avgLen = Math.max(120, Math.floor(joined.length / formatted.length));
  const targetCount = Math.max(1, Math.floor(cap / avgLen));
  const step = Math.max(1, formatted.length / targetCount);
  const picked: string[] = [];
  let total = 0;

  for (let i = 0; i < formatted.length && total < cap; i = Math.floor(i + step)) {
    const piece = formatted[i];
    const remaining = cap - total;
    if (remaining <= 0) break;
    picked.push(piece.length > remaining ? piece.slice(0, remaining) : piece);
    total += piece.length + 2;
    if (step <= 1) break;
  }

  if (picked.length === 0) {
    return joined.slice(0, cap);
  }
  return picked.join('\n\n').slice(0, cap);
}

function parseCandidateSkeletons(parsed: unknown): WikiCandidateSkeleton[] {
  if (!parsed || typeof parsed !== 'object') return [];
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown>).pages)
      ? ((parsed as Record<string, unknown>).pages as unknown[])
      : Array.isArray((parsed as Record<string, unknown>).candidates)
        ? ((parsed as Record<string, unknown>).candidates as unknown[])
        : [];

  const bySlug = new Map<string, WikiCandidateSkeleton>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawKind = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : '';
    const kind: WikiPageKind = VALID_KINDS.has(rawKind) ? (rawKind as WikiPageKind) : 'concept';
    const title = typeof obj.title === 'string' ? obj.title.replace(/\s+/g, ' ').trim() : '';
    const content = typeof obj.content === 'string' ? obj.content.trim() : '';
    const summary = typeof obj.summary === 'string' ? obj.summary.replace(/\s+/g, ' ').trim() : '';
    if (!title || (!content && !summary)) continue;

    const rawSlug = typeof obj.slug === 'string' && obj.slug.trim() ? obj.slug : title;
    const slug = normalizeWikiSlug(rawSlug, kind);
    if (!slug || bySlug.has(slug)) continue;

    const aliases = Array.isArray(obj.aliases)
      ? obj.aliases.filter((a): a is string => typeof a === 'string' && Boolean(a.trim())).map((a) => a.trim())
      : [];
    const categoryPath = Array.isArray(obj.categoryPath)
      ? obj.categoryPath
          .filter((c): c is string => typeof c === 'string' && Boolean(c.trim()))
          .map((c) => c.trim())
          .slice(0, 2)
      : undefined;

    bySlug.set(slug, {
      slug,
      kind,
      title,
      summary: summary || content.slice(0, 200),
      content: content || summary,
      aliases,
      ...(categoryPath && categoryPath.length > 0 ? { categoryPath } : {}),
    });
  }
  return [...bySlug.values()];
}

interface ParsedCitationEntry {
  readonly slug: string;
  readonly handles: ReadonlyArray<string>;
  readonly quote?: string;
}

function parseCitationBatchResponse(parsed: unknown): ParsedCitationEntry[] | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown>).citations)
      ? ((parsed as Record<string, unknown>).citations as unknown[])
      : Array.isArray((parsed as Record<string, unknown>).items)
        ? ((parsed as Record<string, unknown>).items as unknown[])
        : null;
  if (!rawList) return null;

  const out: ParsedCitationEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.slug !== 'string' || !obj.slug.trim()) continue;
    const handles = Array.isArray(obj.handles)
      ? obj.handles.filter((h): h is string => typeof h === 'string' && Boolean(h.trim()))
      : [];
    const quote =
      typeof obj.quote === 'string' && obj.quote.trim() ? obj.quote.trim() : undefined;
    out.push({
      slug: normalizeWikiSlug(obj.slug),
      handles,
      ...(quote ? { quote } : {}),
    });
  }
  return out;
}

function parseTaxonomyResponse(parsed: unknown): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (!parsed || typeof parsed !== 'object') return result;
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown>).assignments)
      ? ((parsed as Record<string, unknown>).assignments as unknown[])
      : [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.slug !== 'string' || !obj.slug.trim()) continue;
    if (!Array.isArray(obj.categoryPath)) continue;
    const path = obj.categoryPath
      .filter((seg): seg is string => typeof seg === 'string' && Boolean(seg.trim()))
      .map((seg) => seg.replace(/\s+/g, ' ').trim())
      .slice(0, 2);
    const slug = normalizeWikiSlug(obj.slug);
    if (slug && path.length > 0) {
      result.set(slug, path);
    }
  }
  return result;
}

function fallbackGroundCandidateToChunks(
  candidate: WikiCandidateSkeleton,
  table: ChunkHandleTable,
): WikiSourceRef[] {
  if (table.entries.length === 0) return [];
  const queryText = [candidate.title, ...candidate.aliases, candidate.summary].join(' ');
  const { tokens } = tokenizeWikiText(queryText);

  if (tokens.length === 0) {
    return [table.entries[0].sourceRef];
  }

  const scored: Array<{ ref: WikiSourceRef; score: number }> = [];
  for (const entry of table.entries) {
    const lower = entry.chunk.text.normalize('NFKC').toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (lower.includes(token)) {
        score += token.length >= 3 ? 2 : 1;
      }
    }
    if (score > 0) {
      scored.push({ ref: entry.sourceRef, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 0) {
    return [table.entries[0].sourceRef];
  }
  return scored.slice(0, 2).map((item) => item.ref);
}

/**
 * Two-pass chunk-cited book ingestion orchestrator:
 * - Hard privacy gate (rejects private books before any LLM call)
 * - Pass 0: Candidate wiki skeletons with Slug Continuity
 * - Pass 1: Chunk-handle citation batches (<= 12,000 chars per batch), dropping fabricated handles
 * - Taxonomy pass: Global single-call category tree assignment (max 2 levels)
 * - Upsert verified pages into `LibraryWikiStore`
 */
export async function ingestBookIntoWiki(
  options: IngestBookIntoWikiOptions,
): Promise<IngestBookIntoWikiResult> {
  const { book, chunks, store, generateJson, signal } = options;

  // HARD PRIVACY INVARIANT: never send private books to LLM or store.
  if (book.isPrivate === true || store.isPrivateBook(book.id)) {
    return {
      stored: false,
      reason: 'private_book_rejected',
      bookId: book.id,
      upsertedSlugs: [],
      groundedPageCount: 0,
      droppedFabricatedHandles: [],
      citationBatches: 0,
      pass1FallbackUsed: false,
      taxonomyApplied: false,
    };
  }

  if (signal?.aborted) {
    return {
      stored: false,
      reason: 'aborted',
      bookId: book.id,
      upsertedSlugs: [],
      groundedPageCount: 0,
      droppedFabricatedHandles: [],
      citationBatches: 0,
      pass1FallbackUsed: false,
      taxonomyApplied: false,
    };
  }

  if (!Array.isArray(chunks) || chunks.length === 0) {
    return {
      stored: false,
      reason: 'empty_chunks',
      bookId: book.id,
      upsertedSlugs: [],
      groundedPageCount: 0,
      droppedFabricatedHandles: [],
      citationBatches: 0,
      pass1FallbackUsed: false,
      taxonomyApplied: false,
    };
  }

  const language = normalizeLanguageLabel(options.language ?? book.language);
  const handleTable = createChunkHandleTable(chunks, { id: book.id, title: book.title });
  const existingIndex = store.listIndex();
  const previousSlugs = existingIndex.map((entry) => entry.slug);

  // Pass 0: Extract candidate skeletons with Slug Continuity.
  const digestContent = buildPass0Digest(chunks, options.maxPass0Chars ?? DEFAULT_PASS0_MAX_CHARS);
  const pass0Prompt = buildCandidateSlugPrompt({
    content: digestContent,
    language,
    previousSlugs,
    bookTitle: book.title,
  });

  let pass0Parsed: unknown = null;
  try {
    const rawPass0 = await generateJson(pass0Prompt);
    pass0Parsed = parseWikiJsonResponse(rawPass0);
  } catch {
    pass0Parsed = null;
  }

  if (signal?.aborted) {
    return {
      stored: false,
      reason: 'aborted',
      bookId: book.id,
      upsertedSlugs: [],
      groundedPageCount: 0,
      droppedFabricatedHandles: [],
      citationBatches: 0,
      pass1FallbackUsed: false,
      taxonomyApplied: false,
    };
  }

  const candidates = parseCandidateSkeletons(pass0Parsed);
  if (candidates.length === 0) {
    return {
      stored: false,
      reason: 'no_candidates',
      bookId: book.id,
      upsertedSlugs: [],
      groundedPageCount: 0,
      droppedFabricatedHandles: [],
      citationBatches: 0,
      pass1FallbackUsed: false,
      taxonomyApplied: false,
    };
  }

  // Pass 1: Chunk-handle citation grounding in <= 12,000-char batches.
  const batches = partitionHandledChunksForCitation(
    handleTable.entries,
    options.maxCitationBatchChars ?? DEFAULT_CITATION_BATCH_CHAR_LIMIT,
  );

  const refsBySlug = new Map<string, WikiSourceRef[]>();
  const seenHandleBySlug = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    refsBySlug.set(candidate.slug, []);
    seenHandleBySlug.set(candidate.slug, new Set());
  }

  const droppedFabricatedSet = new Set<string>();
  let pass1FallbackUsed = false;

  for (const batch of batches) {
    if (signal?.aborted) {
      return {
        stored: false,
        reason: 'aborted',
        bookId: book.id,
        upsertedSlugs: [],
        groundedPageCount: 0,
        droppedFabricatedHandles: [...droppedFabricatedSet],
        citationBatches: batches.length,
        pass1FallbackUsed,
        taxonomyApplied: false,
      };
    }

    const batchHandleSet = new Set(batch.map((entry) => entry.handle));
    const citationPrompt = buildChunkCitationPrompt({
      candidates,
      handledChunks: batch,
      language,
    });

    let batchEntries: ParsedCitationEntry[] | null = null;
    try {
      const rawBatch = await generateJson(citationPrompt);
      batchEntries = parseCitationBatchResponse(parseWikiJsonResponse(rawBatch));
    } catch {
      batchEntries = null;
    }

    if (batchEntries === null) {
      pass1FallbackUsed = true;
      continue;
    }

    for (const item of batchEntries) {
      const targetList = refsBySlug.get(item.slug);
      const seenHandles = seenHandleBySlug.get(item.slug);
      if (!targetList || !seenHandles) continue;

      for (const rawHandle of item.handles) {
        const normHandle = rawHandle.trim().toLowerCase();
        if (!normHandle) continue;
        if (!batchHandleSet.has(normHandle)) {
          droppedFabricatedSet.add(rawHandle.trim());
          continue;
        }
        const resolvedRef = handleTable.resolveHandle(normHandle);
        if (!resolvedRef) {
          droppedFabricatedSet.add(rawHandle.trim());
          continue;
        }
        if (seenHandles.has(normHandle)) continue;
        seenHandles.add(normHandle);
        const enrichedRef: WikiSourceRef =
          item.quote && !resolvedRef.quote
            ? Object.freeze({ ...resolvedRef, quote: item.quote })
            : resolvedRef;
        targetList.push(enrichedRef);
      }
    }
  }

  // Resilient fallback if Pass 1 failed or returned unparseable output.
  if (pass1FallbackUsed) {
    for (const candidate of candidates) {
      const existingRefs = refsBySlug.get(candidate.slug) ?? [];
      if (existingRefs.length === 0) {
        refsBySlug.set(
          candidate.slug,
          fallbackGroundCandidateToChunks(candidate, handleTable),
        );
      }
    }
  }

  // Pass 2: Global single-call taxonomy assignment (max 2 levels).
  const existingCategories = existingIndex
    .map((entry) => entry.categoryPath)
    .filter((path) => path.length > 0);
  const taxonomyPrompt = buildTaxonomyPlanPrompt({
    existingCategories,
    items: candidates,
    language,
  });

  let taxonomyMap = new Map<string, string[]>();
  let taxonomyApplied = false;
  try {
    const rawTax = await generateJson(taxonomyPrompt);
    taxonomyMap = parseTaxonomyResponse(parseWikiJsonResponse(rawTax));
    taxonomyApplied = taxonomyMap.size > 0;
  } catch {
    taxonomyApplied = false;
  }

  // Upsert pages into LibraryWikiStore with verified sourceRefs.
  const upsertedSlugs: string[] = [];
  let groundedPageCount = 0;

  for (const candidate of candidates) {
    const verifiedRefs = refsBySlug.get(candidate.slug) ?? [];
    if (verifiedRefs.length > 0) {
      groundedPageCount += 1;
    }
    const categoryPath = taxonomyMap.get(candidate.slug) ?? candidate.categoryPath;
    const upsertResult = store.upsertPage({
      slug: candidate.slug,
      kind: candidate.kind,
      title: candidate.title,
      summary: candidate.summary,
      content: candidate.content,
      aliases: candidate.aliases,
      categoryPath,
      sourceRefs: verifiedRefs,
      reason: `ingest:${book.id}`,
      isPrivate: false,
    });
    if (upsertResult.stored && upsertResult.page) {
      upsertedSlugs.push(upsertResult.page.slug);
    }
  }

  return {
    stored: upsertedSlugs.length > 0,
    bookId: book.id,
    upsertedSlugs,
    groundedPageCount,
    droppedFabricatedHandles: [...droppedFabricatedSet],
    citationBatches: batches.length,
    pass1FallbackUsed,
    taxonomyApplied,
  };
}
