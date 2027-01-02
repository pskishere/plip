import {
  READING_MEMORY_KINDS,
  ReadingMemoryStore,
  normalizeMemoryKey,
  type ReadingMemoryEntry,
  type ReadingMemoryKind,
  type UpdateMemoryByIdPatch,
} from './readingMemory';

/** 1-hour silence boundary separating distinct conversation topic segments. */
export const TOPIC_SEGMENT_GAP_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_MESSAGES_PER_RUN = 40;
export const DEFAULT_MAX_SEGMENTS_PER_RUN = 3;
export const DEFAULT_MAX_ITEMS_PER_RUN = 8;
export const DEFAULT_MAX_PRIOR_USER_CONTEXT = 4;
export const DEFAULT_EXISTING_MEMORY_TOP_K = 15;
export const DEFAULT_EXTRACTION_DEBOUNCE_MS = 1500;

const MAX_PRIOR_CONTEXT_LINE_LENGTH = 240;
const MAX_TURN_PROMPT_CHARS = 800;
const MAX_QUERY_CHARS = 600;

const VALID_KINDS = new Set<string>(READING_MEMORY_KINDS);
const VALID_ACTIONS = new Set<string>(['add', 'update', 'delete', 'none']);

export type MemoryExtractionAction = 'add' | 'update' | 'delete' | 'none';

export interface ExtractionTurnMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAt: number;
  readonly bookId?: string;
  readonly isPrivate?: boolean;
  readonly citations?: ReadonlyArray<{ readonly bookId?: string }>;
}

export interface SessionWatermark {
  readonly sessionId: string;
  readonly lastProcessedMessageId?: string;
  readonly lastProcessedTimestamp: number;
}

export interface TopicSegment {
  readonly messages: ReadonlyArray<ExtractionTurnMessage>;
  readonly startedAt: number;
  readonly endedAt: number;
}

export interface PreparedExtractionBatch {
  readonly sessionId: string;
  readonly segments: ReadonlyArray<TopicSegment>;
  readonly priorUserContext: ReadonlyArray<string>;
  readonly unprocessedMessages: ReadonlyArray<ExtractionTurnMessage>;
  readonly nextWatermark: SessionWatermark;
  readonly hasMore: boolean;
}

export interface RawMemoryExtractionDecision {
  readonly action?: unknown;
  readonly kind?: unknown;
  readonly target?: unknown;
  readonly topic?: unknown;
  readonly title?: unknown;
  readonly content?: unknown;
  readonly tags?: unknown;
  readonly confidence?: unknown;
  readonly source?: unknown;
  readonly expires_at?: unknown;
}

export interface BuildMemoryExtractionPromptInput {
  readonly existingMemories: ReadonlyArray<ReadingMemoryEntry>;
  readonly segments: ReadonlyArray<TopicSegment>;
  readonly priorUserContext?: ReadonlyArray<string>;
  readonly bookTitle?: string;
  readonly maxItems?: number;
  readonly todayIso?: string;
}

export interface MemoryExtractionPrompt {
  readonly system: string;
  readonly user: string;
}

export type MemoryExtractionSkipReason =
  | 'private_context_rejected'
  | 'no_messages'
  | 'llm_error'
  | 'invalid_response';

export type MemoryDecisionRejectReason =
  | 'unknown_action'
  | 'invalid_kind'
  | 'invalid_payload'
  | 'invalid_target_index'
  | 'target_already_deleted'
  | 'max_items_exceeded'
  | 'store_rejected';

export interface RejectedMemoryDecision {
  readonly index: number;
  readonly action?: string;
  readonly target?: unknown;
  readonly reason: MemoryDecisionRejectReason;
}

export interface MemoryExtractionSummary {
  readonly skipped: boolean;
  readonly reason?: MemoryExtractionSkipReason;
  readonly added: ReadonlyArray<ReadingMemoryEntry>;
  readonly updated: ReadonlyArray<ReadingMemoryEntry>;
  readonly deletedIds: ReadonlyArray<string>;
  readonly ignoredCount: number;
  readonly rejected: ReadonlyArray<RejectedMemoryDecision>;
  readonly candidateCount: number;
  readonly processedMessageCount: number;
  readonly segmentCount: number;
}

export type MemoryExtractionCompletionPayload =
  | string
  | ReadonlyArray<RawMemoryExtractionDecision>
  | { readonly decisions?: ReadonlyArray<RawMemoryExtractionDecision>; readonly items?: ReadonlyArray<RawMemoryExtractionDecision>; readonly memories?: ReadonlyArray<RawMemoryExtractionDecision> };

export type MemoryExtractionCompleteFn = (prompt: {
  readonly system: string;
  readonly user: string;
  readonly candidates: ReadonlyArray<ReadingMemoryEntry>;
}) => Promise<MemoryExtractionCompletionPayload> | MemoryExtractionCompletionPayload;

export interface ExtractMemoriesFromTurnsOptions {
  readonly store: ReadingMemoryStore;
  readonly messages: ReadonlyArray<ExtractionTurnMessage>;
  readonly complete: MemoryExtractionCompleteFn;
  readonly segments?: ReadonlyArray<TopicSegment>;
  readonly priorUserContext?: ReadonlyArray<string>;
  readonly isPrivateContext?: boolean;
  readonly bookId?: string;
  readonly bookTitle?: string;
  readonly isPrivateBookId?: (bookId: string) => boolean;
  readonly topicGapMs?: number;
  readonly maxMessagesPerRun?: number;
  readonly maxSegmentsPerRun?: number;
  readonly maxItemsPerRun?: number;
  readonly topKExisting?: number;
  readonly now?: number;
  readonly semanticScoreProvider?: (entry: ReadingMemoryEntry, query: string) => number;
  readonly embedding?: ReadonlyArray<number>;
}

export interface MemoryExtractionEnqueueMeta {
  readonly sessionId: string;
  readonly bookId?: string;
  readonly bookTitle?: string;
  readonly isPrivateContext?: boolean;
  readonly isPrivateBookId?: (bookId: string) => boolean;
}

export interface MemoryExtractionQueueOptions {
  readonly debounceMs?: number;
  readonly topicGapMs?: number;
  readonly maxMessagesPerRun?: number;
  readonly maxSegmentsPerRun?: number;
  readonly maxPriorUserContext?: number;
  readonly onExtract: (
    batch: PreparedExtractionBatch,
    meta: MemoryExtractionEnqueueMeta,
  ) => Promise<MemoryExtractionSummary | void> | MemoryExtractionSummary | void;
}

export interface EnqueueExtractionResult {
  readonly enqueued: boolean;
  readonly reason?: 'private_context_rejected' | 'empty_messages';
}

function isValidKind(value: unknown): value is ReadingMemoryKind {
  return typeof value === 'string' && VALID_KINDS.has(value);
}

function cleanLine(raw: string, maxChars: number): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function formatDateIsoUtc(epochMs: number): string {
  const date = new Date(epochMs);
  const year = date.getUTCFullYear().toString().padStart(4, '0');
  const month = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = date.getUTCDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parse a strict `YYYY-MM-DD` date string into an end-of-day UTC epoch timestamp (ms).
 * Rejects malformed strings and impossible calendar dates (e.g. `2026-02-30`).
 */
export function parseExpiresAtDate(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;

  const epochMs = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  const check = new Date(epochMs);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return undefined;
  }
  return epochMs;
}

function checkPrivateBook(
  bookId: string | undefined,
  store?: ReadingMemoryStore,
  isPrivateBookId?: (id: string) => boolean,
): boolean {
  if (!bookId) return false;
  if (store?.isPrivateBook(bookId)) return true;
  if (isPrivateBookId) {
    try {
      if (isPrivateBookId(bookId) === true) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function messagesContainPrivateContent(
  messages: ReadonlyArray<ExtractionTurnMessage>,
  store?: ReadingMemoryStore,
  isPrivateBookId?: (id: string) => boolean,
): boolean {
  for (const msg of messages) {
    if (!msg) continue;
    if (msg.isPrivate === true) return true;
    if (checkPrivateBook(msg.bookId, store, isPrivateBookId)) return true;
    if (Array.isArray(msg.citations)) {
      for (const citation of msg.citations) {
        if (checkPrivateBook(citation?.bookId, store, isPrivateBookId)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Slice unprocessed messages strictly after a session watermark and collect up to
 * `maxPriorUserContext` (default 4) prior user lines as read-only reference context.
 */
export function sliceUnprocessedMessages(
  messages: ReadonlyArray<ExtractionTurnMessage>,
  watermark?: SessionWatermark,
  maxPriorUserContext = DEFAULT_MAX_PRIOR_USER_CONTEXT,
): {
  readonly unprocessed: ReadonlyArray<ExtractionTurnMessage>;
  readonly priorUserContext: ReadonlyArray<string>;
} {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { unprocessed: [], priorUserContext: [] };
  }

  let startIndex = 0;
  if (watermark) {
    if (watermark.lastProcessedMessageId) {
      let lastMatchIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.id === watermark.lastProcessedMessageId) {
          lastMatchIdx = i;
          break;
        }
      }
      if (lastMatchIdx >= 0) {
        startIndex = lastMatchIdx + 1;
      } else {
        const tsIdx = messages.findIndex(
          (m) => m && m.createdAt > watermark.lastProcessedTimestamp,
        );
        startIndex = tsIdx >= 0 ? tsIdx : messages.length;
      }
    } else {
      const tsIdx = messages.findIndex(
        (m) => m && m.createdAt > watermark.lastProcessedTimestamp,
      );
      startIndex = tsIdx >= 0 ? tsIdx : messages.length;
    }
  }

  const unprocessed = messages.slice(startIndex).filter(
    (m): m is ExtractionTurnMessage => Boolean(m && typeof m.content === 'string' && m.content.trim()),
  );

  const priorCap = Math.max(0, Math.floor(maxPriorUserContext));
  const priorUserContext =
    priorCap > 0 && startIndex > 0
      ? messages
          .slice(0, startIndex)
          .filter((m) => m?.role === 'user' && typeof m.content === 'string' && m.content.trim())
          .slice(-priorCap)
          .map((m) => cleanLine(m.content, MAX_PRIOR_CONTEXT_LINE_LENGTH))
      : [];

  return { unprocessed, priorUserContext };
}

/**
 * Segment chronologically ordered messages by `topicGapMs` (default 1 hour silence boundary),
 * bounding each extraction run to `maxMessagesPerRun` (default 40) and `maxSegmentsPerRun` (default 3)
 * while reporting `hasMore` so overflow turns remain queued behind the watermark instead of being dropped.
 */
export function segmentMessagesByTopicGap(
  messages: ReadonlyArray<ExtractionTurnMessage>,
  options?: {
    readonly topicGapMs?: number;
    readonly maxMessagesPerRun?: number;
    readonly maxSegmentsPerRun?: number;
  },
): {
  readonly segments: ReadonlyArray<TopicSegment>;
  readonly selectedMessages: ReadonlyArray<ExtractionTurnMessage>;
  readonly hasMore: boolean;
} {
  const valid = messages.filter(
    (m): m is ExtractionTurnMessage => Boolean(m && typeof m.content === 'string' && m.content.trim()),
  );
  if (valid.length === 0) {
    return { segments: [], selectedMessages: [], hasMore: false };
  }

  const topicGapMs =
    typeof options?.topicGapMs === 'number' && Number.isFinite(options.topicGapMs) && options.topicGapMs > 0
      ? options.topicGapMs
      : TOPIC_SEGMENT_GAP_MS;
  const maxMessages =
    typeof options?.maxMessagesPerRun === 'number' && Number.isFinite(options.maxMessagesPerRun)
      ? Math.max(1, Math.floor(options.maxMessagesPerRun))
      : DEFAULT_MAX_MESSAGES_PER_RUN;
  const maxSegments =
    typeof options?.maxSegmentsPerRun === 'number' && Number.isFinite(options.maxSegmentsPerRun)
      ? Math.max(1, Math.floor(options.maxSegmentsPerRun))
      : DEFAULT_MAX_SEGMENTS_PER_RUN;

  const truncatedByMessages = valid.length > maxMessages;
  const boundedWindow = valid.slice(0, maxMessages);

  const allSegments: TopicSegment[] = [];
  let current: ExtractionTurnMessage[] = [];

  for (const msg of boundedWindow) {
    if (current.length > 0) {
      const prev = current[current.length - 1];
      if (msg.createdAt - prev.createdAt >= topicGapMs) {
        allSegments.push({
          messages: current,
          startedAt: current[0].createdAt,
          endedAt: prev.createdAt,
        });
        current = [];
      }
    }
    current.push(msg);
  }
  if (current.length > 0) {
    allSegments.push({
      messages: current,
      startedAt: current[0].createdAt,
      endedAt: current[current.length - 1].createdAt,
    });
  }

  const truncatedBySegments = allSegments.length > maxSegments;
  const segments = allSegments.slice(0, maxSegments);
  const selectedMessages = segments.flatMap((seg) => seg.messages);

  return {
    segments,
    selectedMessages,
    hasMore: truncatedByMessages || truncatedBySegments,
  };
}

/**
 * Retrieve up to `topK` (default 15) relevant existing public memories from `ReadingMemoryStore`
 * so the LLM can perform index-addressed `add` / `update` / `delete` / `none` decisions.
 */
export function selectCandidateMemoriesForExtraction(
  store: ReadingMemoryStore,
  segments: ReadonlyArray<TopicSegment>,
  options?: {
    readonly bookId?: string;
    readonly topK?: number;
    readonly now?: number;
    readonly semanticScoreProvider?: (entry: ReadingMemoryEntry, query: string) => number;
    readonly embedding?: ReadonlyArray<number>;
  },
): ReadonlyArray<ReadingMemoryEntry> {
  const topK =
    typeof options?.topK === 'number' && Number.isFinite(options.topK)
      ? Math.max(1, Math.floor(options.topK))
      : DEFAULT_EXISTING_MEMORY_TOP_K;
  const bookId = options?.bookId?.trim() || undefined;
  if (bookId && store.isPrivateBook(bookId)) {
    return [];
  }

  const flatMessages = segments.flatMap((seg) => seg.messages);
  const userQueryParts = flatMessages
    .filter((m) => m.role === 'user')
    .map((m) => m.content.trim())
    .filter(Boolean);
  const fallbackParts = flatMessages
    .map((m) => m.content.trim())
    .filter(Boolean);
  const queryText = (userQueryParts.length > 0 ? userQueryParts : fallbackParts)
    .join(' ')
    .slice(0, MAX_QUERY_CHARS);

  const selected: ReadingMemoryEntry[] = [];
  const seenIds = new Set<string>();

  const pushUnique = (entry: ReadingMemoryEntry): void => {
    if (selected.length >= topK || seenIds.has(entry.id)) return;
    seenIds.add(entry.id);
    selected.push(entry);
  };

  if (queryText || options?.embedding) {
    const recalled = store.recall(queryText, {
      bookIds: bookId ? [bookId] : undefined,
      limit: topK,
      includeGlobalPreferences: true,
      now: options?.now,
      semanticScoreProvider: options?.semanticScoreProvider,
      embedding: options?.embedding,
    });
    for (const match of recalled) {
      pushUnique(match.entry);
    }
  }

  if (selected.length < topK && bookId) {
    for (const entry of store.list({ bookId, limit: topK, now: options?.now })) {
      pushUnique(entry);
    }
  }

  if (selected.length < topK) {
    const supplement = bookId
      ? store.list({ kind: 'preference', limit: topK, now: options?.now })
      : store.list({ limit: topK, now: options?.now });
    for (const entry of supplement) {
      pushUnique(entry);
    }
  }

  return selected;
}

/**
 * Build the mem0-style index-addressed memory extraction prompt with existing
 * memories numbered `1..N`, read-only prior user context, and segmented new turns.
 */
export function buildMemoryExtractionPrompt(
  input: BuildMemoryExtractionPromptInput,
): MemoryExtractionPrompt {
  const maxItems =
    typeof input.maxItems === 'number' && Number.isFinite(input.maxItems)
      ? Math.max(1, Math.floor(input.maxItems))
      : DEFAULT_MAX_ITEMS_PER_RUN;
  const todayIso = input.todayIso ?? formatDateIsoUtc(Date.now());

  const system = [
    'You are Plip Reading Memory Extractor. Distill durable, high-value reading facts, terminology, themes, summaries, and user reading preferences from the new conversation turns.',
    `Return ONLY a JSON array (or {"decisions": [...]}) with at most ${maxItems} items. Each item must match:`,
    '{ "action": "add" | "update" | "delete" | "none", "kind": "fact" | "terminology" | "theme" | "preference" | "summary", "target"?: number, "topic": string, "content": string, "confidence"?: number, "source"?: number, "expires_at"?: "YYYY-MM-DD" }',
    'Rules:',
    '1. Existing memories are numbered 1..N. For "update" or "delete", set "target" to the exact 1-based index from Existing Memories. NEVER invent IDs or out-of-range target indices.',
    '2. Use "add" only for genuinely new durable insights not already covered in Existing Memories.',
    '3. Use "update" when new turns refine, correct, or reinforce an existing numbered memory.',
    '4. Use "delete" when the user explicitly retracts, contradicts, or asks to forget an existing numbered memory.',
    '5. Use "none" (or return []) when there is nothing durable worth remembering.',
    '6. Prior Context lines are READ-ONLY reference to resolve pronouns; do NOT extract new memories solely from Prior Context.',
    '7. Set "expires_at" ("YYYY-MM-DD") only for temporary goals, deadlines, or time-bounded reading plans; omit it for permanent memories.',
  ].join('\n');

  const lines: string[] = [`Today: ${todayIso}`];
  if (input.bookTitle?.trim()) {
    lines.push(`Book: ${input.bookTitle.trim()}`);
  }

  lines.push('');
  lines.push(`## Existing Memories (1..${input.existingMemories.length})`);
  if (input.existingMemories.length === 0) {
    lines.push('(none)');
  } else {
    input.existingMemories.forEach((entry, idx) => {
      const tagsPart = entry.tags.length > 0 ? ` [tags: ${entry.tags.join(', ')}]` : '';
      const expPart =
        entry.expiresAt !== undefined ? ` [expires: ${formatDateIsoUtc(entry.expiresAt)}]` : '';
      lines.push(
        `${idx + 1}. [${entry.kind}] ${entry.title}: ${entry.content}${tagsPart}${expPart}`,
      );
    });
  }

  if (input.priorUserContext && input.priorUserContext.length > 0) {
    lines.push('');
    lines.push('## Prior Context (Read-Only Reference)');
    for (const line of input.priorUserContext.slice(0, DEFAULT_MAX_PRIOR_USER_CONTEXT)) {
      lines.push(`- ${cleanLine(line, MAX_PRIOR_CONTEXT_LINE_LENGTH)}`);
    }
  }

  lines.push('');
  lines.push('## New Conversation Turns');
  let turnNumber = 0;
  input.segments.forEach((segment, segIdx) => {
    lines.push(`### Segment ${segIdx + 1}`);
    for (const msg of segment.messages) {
      turnNumber += 1;
      const speaker = msg.role === 'user' ? 'User' : 'Assistant';
      lines.push(`[${turnNumber}] ${speaker}: ${cleanLine(msg.content, MAX_TURN_PROMPT_CHARS)}`);
    }
  });

  return {
    system,
    user: lines.join('\n'),
  };
}

function extractJsonText(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]?.trim()) {
    return fenceMatch[1].trim();
  }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return trimmed;
  }

  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    return trimmed.slice(firstBracket, lastBracket + 1);
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }

  return null;
}

/**
 * Parse raw LLM completion payload (JSON string, fenced JSON, array, or wrapper object)
 * into a list of raw candidate decision objects. Returns `null` when malformed.
 */
export function parseRawMemoryExtractionPayload(
  payload: MemoryExtractionCompletionPayload,
): ReadonlyArray<RawMemoryExtractionDecision> | null {
  let decoded: unknown = payload;
  if (typeof payload === 'string') {
    const jsonText = extractJsonText(payload);
    if (!jsonText) return null;
    try {
      decoded = JSON.parse(jsonText) as unknown;
    } catch {
      return null;
    }
  }

  if (Array.isArray(decoded)) {
    return decoded as ReadonlyArray<RawMemoryExtractionDecision>;
  }
  if (decoded && typeof decoded === 'object') {
    const obj = decoded as Record<string, unknown>;
    if (Array.isArray(obj.decisions)) {
      return obj.decisions as ReadonlyArray<RawMemoryExtractionDecision>;
    }
    if (Array.isArray(obj.items)) {
      return obj.items as ReadonlyArray<RawMemoryExtractionDecision>;
    }
    if (Array.isArray(obj.memories)) {
      return obj.memories as ReadonlyArray<RawMemoryExtractionDecision>;
    }
  }
  return null;
}

function makeEmptySummary(
  overrides: Partial<MemoryExtractionSummary>,
): MemoryExtractionSummary {
  return {
    skipped: false,
    added: [],
    updated: [],
    deletedIds: [],
    ignoredCount: 0,
    rejected: [],
    candidateCount: 0,
    processedMessageCount: 0,
    segmentCount: 0,
    ...overrides,
  };
}

/**
 * Index-addressed mem0-style memory extraction from conversation turns.
 *
 * - Strictly refuses private contexts (`isPrivateContext === true`), private books,
 *   and messages citing private books without invoking `complete` or mutating `store`.
 * - Retrieves Top-15 existing memories, numbers them `1..N`, and validates every LLM
 *   decision against strict anti-hallucination rules before mutating `ReadingMemoryStore`.
 */
export async function extractMemoriesFromTurns(
  options: ExtractMemoriesFromTurnsOptions,
): Promise<MemoryExtractionSummary> {
  const { store } = options;
  const bookId = options.bookId?.trim() || undefined;

  if (
    options.isPrivateContext === true
    || checkPrivateBook(bookId, store, options.isPrivateBookId)
  ) {
    return makeEmptySummary({
      skipped: true,
      reason: 'private_context_rejected',
    });
  }

  const allInputMessages = options.segments
    ? options.segments.flatMap((seg) => seg.messages)
    : options.messages;

  if (messagesContainPrivateContent(allInputMessages, store, options.isPrivateBookId)) {
    return makeEmptySummary({
      skipped: true,
      reason: 'private_context_rejected',
    });
  }

  const segmented = options.segments
    ? {
        segments: options.segments.filter((s) => s.messages.length > 0),
        selectedMessages: options.segments.flatMap((s) => s.messages),
      }
    : segmentMessagesByTopicGap(options.messages, {
        topicGapMs: options.topicGapMs,
        maxMessagesPerRun: options.maxMessagesPerRun,
        maxSegmentsPerRun: options.maxSegmentsPerRun,
      });

  if (segmented.selectedMessages.length === 0 || segmented.segments.length === 0) {
    return makeEmptySummary({
      skipped: true,
      reason: 'no_messages',
    });
  }

  const now =
    typeof options.now === 'number' && Number.isFinite(options.now)
      ? options.now
      : Date.now();
  const maxItemsPerRun =
    typeof options.maxItemsPerRun === 'number' && Number.isFinite(options.maxItemsPerRun)
      ? Math.max(1, Math.floor(options.maxItemsPerRun))
      : DEFAULT_MAX_ITEMS_PER_RUN;

  const candidates = selectCandidateMemoriesForExtraction(store, segmented.segments, {
    bookId,
    topK: options.topKExisting ?? DEFAULT_EXISTING_MEMORY_TOP_K,
    now,
    semanticScoreProvider: options.semanticScoreProvider,
    embedding: options.embedding,
  });

  const prompt = buildMemoryExtractionPrompt({
    existingMemories: candidates,
    segments: segmented.segments,
    priorUserContext: options.priorUserContext,
    bookTitle: options.bookTitle,
    maxItems: maxItemsPerRun,
    todayIso: formatDateIsoUtc(now),
  });

  let completionPayload: MemoryExtractionCompletionPayload;
  try {
    completionPayload = await options.complete({
      system: prompt.system,
      user: prompt.user,
      candidates,
    });
  } catch {
    return makeEmptySummary({
      skipped: true,
      reason: 'llm_error',
      candidateCount: candidates.length,
      processedMessageCount: segmented.selectedMessages.length,
      segmentCount: segmented.segments.length,
    });
  }

  const rawDecisions = parseRawMemoryExtractionPayload(completionPayload);
  if (rawDecisions === null) {
    return makeEmptySummary({
      skipped: true,
      reason: 'invalid_response',
      candidateCount: candidates.length,
      processedMessageCount: segmented.selectedMessages.length,
      segmentCount: segmented.segments.length,
    });
  }

  const added: ReadingMemoryEntry[] = [];
  const updated: ReadingMemoryEntry[] = [];
  const deletedIds: string[] = [];
  const deletedIdSet = new Set<string>();
  const rejected: RejectedMemoryDecision[] = [];
  let ignoredCount = 0;
  let appliedMutations = 0;

  for (let i = 0; i < rawDecisions.length; i += 1) {
    const raw = rawDecisions[i];
    if (!raw || typeof raw !== 'object') {
      rejected.push({ index: i, reason: 'unknown_action' });
      continue;
    }

    const actionRaw =
      typeof raw.action === 'string' ? raw.action.trim().toLowerCase() : '';
    if (!actionRaw || !VALID_ACTIONS.has(actionRaw)) {
      rejected.push({
        index: i,
        ...(actionRaw ? { action: actionRaw } : {}),
        reason: 'unknown_action',
      });
      continue;
    }

    const action = actionRaw as MemoryExtractionAction;
    if (action === 'none') {
      ignoredCount += 1;
      continue;
    }

    if (appliedMutations >= maxItemsPerRun) {
      rejected.push({ index: i, action, reason: 'max_items_exceeded' });
      continue;
    }

    const topicText =
      typeof raw.topic === 'string' && raw.topic.trim()
        ? raw.topic.trim()
        : typeof raw.title === 'string' && raw.title.trim()
          ? raw.title.trim()
          : '';
    const contentText =
      typeof raw.content === 'string' && raw.content.trim()
        ? raw.content.trim()
        : '';
    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
      : undefined;
    const confidence =
      typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
        ? raw.confidence
        : undefined;
    const parsedExpiresAt = parseExpiresAtDate(raw.expires_at);

    if (action === 'add') {
      if (!isValidKind(raw.kind)) {
        rejected.push({ index: i, action, reason: 'invalid_kind' });
        continue;
      }
      if (!topicText || !contentText) {
        rejected.push({ index: i, action, reason: 'invalid_payload' });
        continue;
      }

      const retainRes = store.retain({
        kind: raw.kind,
        key: normalizeMemoryKey(topicText),
        title: topicText,
        content: contentText,
        bookId,
        bookTitle: options.bookTitle,
        tags,
        confidence,
        isPrivate: false,
        ...(parsedExpiresAt !== undefined ? { expiresAt: parsedExpiresAt } : {}),
      });

      if (!retainRes.stored || !retainRes.entry) {
        rejected.push({ index: i, action, reason: 'store_rejected' });
        continue;
      }

      if (retainRes.action === 'updated') {
        updated.push(retainRes.entry);
      } else {
        added.push(retainRes.entry);
      }
      appliedMutations += 1;
      continue;
    }

    // Both `update` and `delete` require a valid 1-based target index in `1..candidates.length`.
    const targetNum = raw.target;
    if (
      typeof targetNum !== 'number'
      || !Number.isInteger(targetNum)
      || targetNum < 1
      || targetNum > candidates.length
    ) {
      rejected.push({
        index: i,
        action,
        target: targetNum,
        reason: 'invalid_target_index',
      });
      continue;
    }

    const targetEntry = candidates[targetNum - 1];
    if (deletedIdSet.has(targetEntry.id)) {
      rejected.push({
        index: i,
        action,
        target: targetNum,
        reason: 'target_already_deleted',
      });
      continue;
    }

    if (action === 'delete') {
      const deleted = store.deleteById(targetEntry.id);
      if (!deleted) {
        rejected.push({
          index: i,
          action,
          target: targetNum,
          reason: 'store_rejected',
        });
        continue;
      }
      deletedIdSet.add(targetEntry.id);
      deletedIds.push(targetEntry.id);
      appliedMutations += 1;
      continue;
    }

    // action === 'update'
    if (!topicText && !contentText && tags === undefined && confidence === undefined && raw.expires_at === undefined) {
      rejected.push({
        index: i,
        action,
        target: targetNum,
        reason: 'invalid_payload',
      });
      continue;
    }

    const patch: UpdateMemoryByIdPatch = {
      ...(topicText ? { title: topicText } : {}),
      ...(contentText ? { content: contentText } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(raw.expires_at === null
        ? { expiresAt: null }
        : parsedExpiresAt !== undefined
          ? { expiresAt: parsedExpiresAt }
          : {}),
      isPrivate: false,
    };

    const updateRes = store.updateById(targetEntry.id, patch);
    if (!updateRes.updated || !updateRes.entry) {
      rejected.push({
        index: i,
        action,
        target: targetNum,
        reason: 'store_rejected',
      });
      continue;
    }

    updated.push(updateRes.entry);
    appliedMutations += 1;
  }

  return makeEmptySummary({
    skipped: false,
    added,
    updated,
    deletedIds,
    ignoredCount,
    rejected,
    candidateCount: candidates.length,
    processedMessageCount: segmented.selectedMessages.length,
    segmentCount: segmented.segments.length,
  });
}

interface SessionQueueState {
  watermark?: SessionWatermark;
  latestMessages: ReadonlyArray<ExtractionTurnMessage>;
  latestMeta: MemoryExtractionEnqueueMeta;
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  pendingReRun: boolean;
  activeDrain?: Promise<ReadonlyArray<MemoryExtractionSummary>>;
}

/**
 * Non-dropping per-session watermark extraction queue.
 *
 * Tracks `lastProcessedMessageId` and `lastProcessedTimestamp` per session so rapid
 * turns arriving during debounce intervals or mid-extraction are NEVER dropped — they
 * wait behind the watermark and drain cleanly in bounded topic-segmented batches.
 */
export class MemoryExtractionQueue {
  private readonly debounceMs: number;
  private readonly topicGapMs: number;
  private readonly maxMessagesPerRun: number;
  private readonly maxSegmentsPerRun: number;
  private readonly maxPriorUserContext: number;
  private readonly onExtract: MemoryExtractionQueueOptions['onExtract'];
  private readonly sessions = new Map<string, SessionQueueState>();

  constructor(options: MemoryExtractionQueueOptions) {
    this.debounceMs =
      typeof options.debounceMs === 'number' && Number.isFinite(options.debounceMs)
        ? Math.max(0, Math.floor(options.debounceMs))
        : DEFAULT_EXTRACTION_DEBOUNCE_MS;
    this.topicGapMs =
      typeof options.topicGapMs === 'number' && Number.isFinite(options.topicGapMs) && options.topicGapMs > 0
        ? options.topicGapMs
        : TOPIC_SEGMENT_GAP_MS;
    this.maxMessagesPerRun =
      typeof options.maxMessagesPerRun === 'number' && Number.isFinite(options.maxMessagesPerRun)
        ? Math.max(1, Math.floor(options.maxMessagesPerRun))
        : DEFAULT_MAX_MESSAGES_PER_RUN;
    this.maxSegmentsPerRun =
      typeof options.maxSegmentsPerRun === 'number' && Number.isFinite(options.maxSegmentsPerRun)
        ? Math.max(1, Math.floor(options.maxSegmentsPerRun))
        : DEFAULT_MAX_SEGMENTS_PER_RUN;
    this.maxPriorUserContext =
      typeof options.maxPriorUserContext === 'number' && Number.isFinite(options.maxPriorUserContext)
        ? Math.max(0, Math.floor(options.maxPriorUserContext))
        : DEFAULT_MAX_PRIOR_USER_CONTEXT;
    this.onExtract = options.onExtract;
  }

  getWatermark(sessionId: string): SessionWatermark | undefined {
    const state = this.sessions.get(sessionId);
    return state?.watermark ? { ...state.watermark } : undefined;
  }

  setWatermark(watermark: SessionWatermark): void {
    const existing = this.sessions.get(watermark.sessionId);
    if (existing) {
      existing.watermark = { ...watermark };
    } else {
      this.sessions.set(watermark.sessionId, {
        watermark: { ...watermark },
        latestMessages: [],
        latestMeta: { sessionId: watermark.sessionId },
        running: false,
        pendingReRun: false,
      });
    }
  }

  prepareBatch(
    sessionId: string,
    messages: ReadonlyArray<ExtractionTurnMessage>,
  ): PreparedExtractionBatch | null {
    const watermark = this.sessions.get(sessionId)?.watermark;
    const { unprocessed, priorUserContext } = sliceUnprocessedMessages(
      messages,
      watermark,
      this.maxPriorUserContext,
    );
    if (unprocessed.length === 0) return null;

    const { segments, selectedMessages, hasMore } = segmentMessagesByTopicGap(unprocessed, {
      topicGapMs: this.topicGapMs,
      maxMessagesPerRun: this.maxMessagesPerRun,
      maxSegmentsPerRun: this.maxSegmentsPerRun,
    });
    if (selectedMessages.length === 0) return null;

    const lastIncluded = selectedMessages[selectedMessages.length - 1];
    const nextWatermark: SessionWatermark = {
      sessionId,
      lastProcessedMessageId: lastIncluded.id,
      lastProcessedTimestamp: lastIncluded.createdAt,
    };

    return {
      sessionId,
      segments,
      priorUserContext,
      unprocessedMessages: selectedMessages,
      nextWatermark,
      hasMore,
    };
  }

  enqueue(
    sessionId: string,
    messages: ReadonlyArray<ExtractionTurnMessage>,
    meta?: Omit<MemoryExtractionEnqueueMeta, 'sessionId'>,
  ): EnqueueExtractionResult {
    const trimmedSession = sessionId.trim();
    if (!trimmedSession) {
      return { enqueued: false, reason: 'empty_messages' };
    }

    const fullMeta: MemoryExtractionEnqueueMeta = {
      ...meta,
      sessionId: trimmedSession,
    };

    if (
      fullMeta.isPrivateContext === true
      || checkPrivateBook(fullMeta.bookId, undefined, fullMeta.isPrivateBookId)
      || messagesContainPrivateContent(messages, undefined, fullMeta.isPrivateBookId)
    ) {
      const existing = this.sessions.get(trimmedSession);
      if (existing?.timer !== undefined) {
        clearTimeout(existing.timer);
        existing.timer = undefined;
      }
      return { enqueued: false, reason: 'private_context_rejected' };
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return { enqueued: false, reason: 'empty_messages' };
    }

    let state = this.sessions.get(trimmedSession);
    if (!state) {
      state = {
        latestMessages: [...messages],
        latestMeta: fullMeta,
        running: false,
        pendingReRun: false,
      };
      this.sessions.set(trimmedSession, state);
    } else {
      state.latestMessages = [...messages];
      state.latestMeta = fullMeta;
    }

    if (state.running) {
      // Never drop turns arriving during an active extraction run.
      state.pendingReRun = true;
      return { enqueued: true };
    }

    if (state.timer !== undefined) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      if (state) state.timer = undefined;
      void this.drain(trimmedSession);
    }, this.debounceMs);

    return { enqueued: true };
  }

  async drain(sessionId: string): Promise<ReadonlyArray<MemoryExtractionSummary>> {
    const state = this.sessions.get(sessionId);
    if (!state) return [];

    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }

    if (state.activeDrain) {
      return state.activeDrain;
    }

    const runPromise = this.runDrainLoop(sessionId, state);
    state.activeDrain = runPromise;
    try {
      return await runPromise;
    } finally {
      if (state.activeDrain === runPromise) {
        state.activeDrain = undefined;
      }
    }
  }

  private async runDrainLoop(
    sessionId: string,
    state: SessionQueueState,
  ): Promise<ReadonlyArray<MemoryExtractionSummary>> {
    state.running = true;
    const summaries: MemoryExtractionSummary[] = [];
    try {
      while (true) {
        state.pendingReRun = false;

        if (
          state.latestMeta.isPrivateContext === true
          || checkPrivateBook(state.latestMeta.bookId, undefined, state.latestMeta.isPrivateBookId)
          || messagesContainPrivateContent(state.latestMessages, undefined, state.latestMeta.isPrivateBookId)
        ) {
          summaries.push(
            makeEmptySummary({
              skipped: true,
              reason: 'private_context_rejected',
            }),
          );
          break;
        }

        const batch = this.prepareBatch(sessionId, state.latestMessages);
        if (!batch) {
          if (state.pendingReRun) continue;
          break;
        }

        let summary: MemoryExtractionSummary | void;
        try {
          summary = await this.onExtract(batch, state.latestMeta);
        } catch {
          // Do not advance watermark on transient extraction errors so messages are never dropped.
          break;
        }

        if (summary) {
          summaries.push(summary);
          if (summary.skipped && summary.reason === 'llm_error') {
            // Preserve watermark on transient LLM failures.
            break;
          }
          if (summary.skipped && summary.reason === 'private_context_rejected') {
            break;
          }
        }

        state.watermark = batch.nextWatermark;

        if (!batch.hasMore && !state.pendingReRun) {
          break;
        }
      }
    } finally {
      state.running = false;
    }
    return summaries;
  }

  async flushAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.drain(id)));
  }

  dispose(): void {
    for (const state of this.sessions.values()) {
      if (state.timer !== undefined) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
    }
    this.sessions.clear();
  }
}
