import type {
  AgentMessage,
  AgentToolStep,
  AgentWebSource,
  RagSearchResult,
} from '../../types/book';

export const PERSISTED_CITATION_CONTENT_MAX_CHARS = 420;
export const PERSISTED_STEP_ARGS_MAX_CHARS = 240;
export const PERSISTED_STEP_RESULT_MAX_CHARS = 320;

export interface ConversationSanitizeOptions {
  maxCitationContentChars?: number;
  maxStepArgsChars?: number;
  maxStepResultChars?: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceUtf16Safe(text: string, rawStart: number, rawEnd: number): string {
  let start = Math.max(0, Math.min(text.length, rawStart));
  let end = Math.max(start, Math.min(text.length, rawEnd));
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  if (end > start && end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
}

function truncateBounded(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  return `${sliceUtf16Safe(text, 0, maxChars - 1)}…`;
}

function compactCitationContent(citation: RagSearchResult, maxChars: number): string {
  const content = citation.content ?? '';
  if (content.length <= maxChars) return content;

  const anchor =
    citation.source?.quote?.trim()
    || citation.snippet?.replace(/^…+|…+$/g, '').trim()
    || '';

  if (anchor) {
    const anchorIdx = content.indexOf(anchor);
    if (anchorIdx >= 0) {
      // If the anchor already fits within the leading window, keep a clean head slice.
      if (anchorIdx + anchor.length <= maxChars - 1) {
        return truncateBounded(content, maxChars);
      }
      // Otherwise center a bounded excerpt window around the preserved quote/snippet.
      const leadMargin = Math.floor(Math.max(0, maxChars - anchor.length - 2) / 3);
      let start = Math.max(0, anchorIdx - leadMargin);
      const hasLeadingEllipsis = start > 0;
      const availableWithLead = maxChars - (hasLeadingEllipsis ? 1 : 0);
      let end = Math.min(content.length, start + availableWithLead);
      const hasTrailingEllipsis = end < content.length;
      if (hasTrailingEllipsis) {
        end = Math.min(content.length, start + Math.max(1, availableWithLead - 1));
      }
      if (end === content.length) {
        start = Math.max(0, end - availableWithLead);
      }
      const prefix = start > 0 ? '…' : '';
      const suffix = end < content.length ? '…' : '';
      const bodyBudget = Math.max(0, maxChars - prefix.length - suffix.length);
      const body = sliceUtf16Safe(content, start, Math.min(end, start + bodyBudget));
      return `${prefix}${body}${suffix}`;
    }
  }

  return truncateBounded(content, maxChars);
}

function sanitizeCitationForStorage(
  citation: RagSearchResult,
  maxContentChars: number,
): RagSearchResult {
  const sanitized: RagSearchResult = {
    chunkId: citation.chunkId,
    bookId: citation.bookId,
    bookTitle: citation.bookTitle,
    chapterIndex: citation.chapterIndex,
    chapterTitle: citation.chapterTitle,
    blockStart: citation.blockStart,
    blockEnd: citation.blockEnd,
    content: compactCitationContent(citation, maxContentChars),
    snippet: citation.snippet,
    score: citation.score,
    bm25Score: citation.bm25Score,
    matchMode: citation.matchMode,
    matchedTerms: Array.isArray(citation.matchedTerms) ? [...citation.matchedTerms] : [],
  };

  if (citation.source) {
    sanitized.source = {
      blockIndex: citation.source.blockIndex,
      startOffset: citation.source.startOffset,
      quote: citation.source.quote,
    };
  }
  if (citation.vectorScore !== undefined) {
    sanitized.vectorScore = citation.vectorScore;
  }
  if (citation.contentHash !== undefined) {
    sanitized.contentHash = citation.contentHash;
  }

  return sanitized;
}

function sanitizeStepForStorage(
  step: AgentToolStep,
  maxArgsChars: number,
  maxResultChars: number,
): AgentToolStep {
  const sanitized: AgentToolStep = {
    id: step.id,
    toolName: step.toolName,
    toolLabel: step.toolLabel,
    argsSummary: truncateBounded(step.argsSummary ?? '', maxArgsChars),
    status: step.status,
  };
  if (step.resultSummary !== undefined) {
    sanitized.resultSummary = truncateBounded(step.resultSummary, maxResultChars);
  }
  if (step.durationMs !== undefined) {
    sanitized.durationMs = step.durationMs;
  }
  return sanitized;
}

function cloneWebSource(source: AgentWebSource): AgentWebSource {
  return { ...source };
}

/**
 * Pure, immutable sanitizer that compacts a single `AgentMessage` for durable storage
 * in SQLite KV and WebDAV sync:
 * - strips transient `imageDataUrl` payloads
 * - preserves all citation jump/UI metadata while capping oversized `citations[].content`
 * - caps verbose `steps[].argsSummary` and `steps[].resultSummary`
 * - never mutates the input message or its nested arrays/objects
 */
export function sanitizeAgentMessageForStorage(
  msg: AgentMessage,
  options?: ConversationSanitizeOptions,
): AgentMessage {
  const maxCitationContentChars =
    options?.maxCitationContentChars ?? PERSISTED_CITATION_CONTENT_MAX_CHARS;
  const maxStepArgsChars = options?.maxStepArgsChars ?? PERSISTED_STEP_ARGS_MAX_CHARS;
  const maxStepResultChars = options?.maxStepResultChars ?? PERSISTED_STEP_RESULT_MAX_CHARS;

  const {
    imageDataUrl: _strippedImage,
    citations,
    steps,
    webSources,
    actionsTaken,
    ...rest
  } = msg;

  const out: AgentMessage = { ...rest };

  if (Array.isArray(steps)) {
    out.steps = steps.map((step) =>
      sanitizeStepForStorage(step, maxStepArgsChars, maxStepResultChars),
    );
  }
  if (Array.isArray(citations)) {
    out.citations = citations.map((citation) =>
      sanitizeCitationForStorage(citation, maxCitationContentChars),
    );
  }
  if (Array.isArray(webSources)) {
    out.webSources = webSources.map(cloneWebSource);
  }
  if (Array.isArray(actionsTaken)) {
    out.actionsTaken = [...actionsTaken];
  }

  return out;
}

/**
 * Pure, immutable sanitizer for an array of `AgentMessage` items prior to persistence.
 */
export function sanitizeAgentMessagesForStorage(
  messages: readonly AgentMessage[],
  options?: ConversationSanitizeOptions,
): AgentMessage[] {
  return messages.map((msg) => sanitizeAgentMessageForStorage(msg, options));
}
