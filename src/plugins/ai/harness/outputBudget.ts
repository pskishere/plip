/**
 * Output budgeting & ephemeral tool artifact spilling (inspired by WeKnora's
 * `output_budget.go` and `read_artifact.go`).
 *
 * - `splitBudgetFairly`: exact max-min fair (water-filling) allocation.
 * - `compactBatchedStringsWithBudget`: fairly trims oversized batch items
 *   with head/tail preservation without dropping whole records.
 * - `ToolArtifactStore`: strictly in-memory per-run/session spill store for
 *   oversized tool outputs (NEVER persisted to disk or Web Storage so Private
 *   Shelf / private contexts can never leak).
 */

export const DEFAULT_MAX_ARTIFACTS = 16;
export const DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024; // 512 KiB
export const DEFAULT_MAX_TOTAL_ARTIFACT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_ARTIFACT_PREVIEW_CHARS = 400;
export const DEFAULT_ARTIFACT_READ_LIMIT = 4_000;

const UTF8_ENCODER = new TextEncoder();

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  // Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs: 4 bytes / 2 units).
  if (text.length * 3 <= maxBytes) return text;
  if (utf8ByteLength(text) <= maxBytes) return text;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (
    lo > 0 &&
    lo < text.length &&
    isHighSurrogate(text.charCodeAt(lo - 1)) &&
    isLowSurrogate(text.charCodeAt(lo))
  ) {
    lo -= 1;
  }
  return text.slice(0, lo);
}

function safeSliceHead(text: string, len: number): string {
  if (len <= 0) return '';
  if (len >= text.length) return text;
  let end = len;
  if (
    end > 0 &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return text.slice(0, end);
}

function safeSliceTail(text: string, len: number): string {
  if (len <= 0) return '';
  if (len >= text.length) return text;
  let start = text.length - len;
  if (
    start > 0 &&
    isHighSurrogate(text.charCodeAt(start - 1)) &&
    isLowSurrogate(text.charCodeAt(start))
  ) {
    start += 1;
  }
  return text.slice(start);
}

function trimItemHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';

  if (maxChars < 24) {
    const remaining = maxChars - 1;
    const head = Math.ceil(remaining * 0.72);
    const tail = remaining - head;
    return tail > 0
      ? `${safeSliceHead(text, head)}…${safeSliceTail(text, tail)}`
      : `${safeSliceHead(text, head)}…`;
  }

  if (maxChars < 80) {
    const marker = '…[已裁剪]…';
    const remaining = maxChars - marker.length;
    const head = Math.floor(remaining * 0.72);
    const tail = remaining - head;
    return `${safeSliceHead(text, head)}${marker}${safeSliceTail(text, tail)}`;
  }

  let omitted = Math.max(1, text.length - maxChars);
  let marker = `\n…[省略 ${omitted} 字]…\n`;
  let remaining = maxChars - marker.length;
  omitted = Math.max(1, text.length - Math.max(0, remaining));
  marker = `\n…[省略 ${omitted} 字]…\n`;
  remaining = maxChars - marker.length;

  if (remaining < 16) {
    const fallbackMarker = '…[已裁剪]…';
    const fallbackRem = maxChars - fallbackMarker.length;
    const head = Math.floor(fallbackRem * 0.72);
    const tail = fallbackRem - head;
    return `${safeSliceHead(text, head)}${fallbackMarker}${safeSliceTail(text, tail)}`;
  }

  const head = Math.floor(remaining * 0.72);
  const tail = remaining - head;
  return `${safeSliceHead(text, head)}${marker}${safeSliceTail(text, tail)}`;
}

/**
 * Exact max-min fair (water-filling) integer budget allocation.
 *
 * Smaller items keep their full size and donate unused budget slack equally to
 * larger items. Every returned cap satisfies `0 <= caps[i] <= sizes[i]` and
 * `sum(caps) <= Math.max(0, Math.floor(total))`.
 */
export function splitBudgetFairly(total: number, sizes: readonly number[]): number[] {
  const n = sizes.length;
  if (n === 0) return [];

  const normalized = sizes.map((s) =>
    Number.isFinite(s) && s > 0 ? Math.floor(s) : 0
  );
  if (!Number.isFinite(total) || total <= 0) {
    return new Array<number>(n).fill(0);
  }

  const budget = Math.floor(total);
  let totalDemand = 0;
  for (let i = 0; i < n; i += 1) {
    totalDemand += normalized[i];
  }
  if (totalDemand <= budget) {
    return normalized;
  }

  // Sort item indices by ascending demand (stable tie-break by original index).
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const diff = normalized[a] - normalized[b];
    return diff !== 0 ? diff : a - b;
  });

  const caps = new Array<number>(n).fill(0);
  let remainingBudget = budget;

  for (let k = 0; k < n; k += 1) {
    const idx = order[k];
    const demand = normalized[idx];
    const remainingCount = n - k;
    const fairShare = Math.floor(remainingBudget / remainingCount);

    if (demand <= fairShare) {
      caps[idx] = demand;
      remainingBudget -= demand;
    } else {
      // Every remaining item strictly exceeds `fairShare`, so `demand >= fairShare + 1`.
      // Distribute remainder +1 deterministically in original index order.
      const remainder = remainingBudget - fairShare * remainingCount;
      const tailIndices = order.slice(k).sort((a, b) => a - b);
      for (let j = 0; j < tailIndices.length; j += 1) {
        caps[tailIndices[j]] = fairShare + (j < remainder ? 1 : 0);
      }
      break;
    }
  }

  return caps;
}

export interface BatchedStringsCompactionResult {
  items: string[];
  trimmedCount: number;
  beforeChars: number;
  afterChars: number;
}

/**
 * Fairly compacts a batch of strings (e.g., search hits or parallel tool results)
 * to fit `totalBudget` using max-min water-filling + head/tail trimming so small
 * records stay intact and no whole records are dropped.
 */
export function compactBatchedStringsWithBudget(
  items: readonly string[],
  totalBudget: number,
  minItemChars?: number
): BatchedStringsCompactionResult {
  if (items.length === 0) {
    return { items: [], trimmedCount: 0, beforeChars: 0, afterChars: 0 };
  }

  const sizes = items.map((item) => item.length);
  const beforeChars = sizes.reduce((sum, len) => sum + len, 0);
  const caps = splitBudgetFairly(totalBudget, sizes);
  const floorChars =
    minItemChars !== undefined && Number.isFinite(minItemChars) && minItemChars > 0
      ? Math.floor(minItemChars)
      : 0;

  let trimmedCount = 0;
  let afterChars = 0;
  const compactedItems = items.map((item, idx) => {
    const cap =
      floorChars > 0
        ? Math.min(item.length, Math.max(caps[idx], floorChars))
        : caps[idx];
    if (item.length <= cap) {
      afterChars += item.length;
      return item;
    }
    const trimmed = trimItemHeadTail(item, cap);
    trimmedCount += 1;
    afterChars += trimmed.length;
    return trimmed;
  });

  return {
    items: compactedItems,
    trimmedCount,
    beforeChars,
    afterChars,
  };
}

export interface ToolArtifactStoreOptions {
  maxArtifacts?: number;
  maxArtifactBytes?: number;
  maxTotalBytes?: number;
  previewChars?: number;
}

export interface ToolArtifactSpillResult {
  artifactId: string;
  totalChars: number;
  totalLines: number;
  preview: string;
}

export interface ToolArtifactListItem {
  artifactId: string;
  toolName: string;
  summary: string | null;
  totalChars: number;
  totalLines: number;
  bytes: number;
  createdAt: number;
}

export interface ToolArtifactReadOptions {
  offset?: number;
  limit?: number;
  query?: string;
}

export type ToolArtifactReadResult =
  | {
      ok: true;
      artifactId: string;
      toolName: string;
      content: string;
      offset: number;
      nextOffset: number | null;
      totalChars: number;
      matchedLines?: number;
    }
  | {
      ok: false;
      error: string;
    };

interface StoredToolArtifact {
  artifactId: string;
  toolName: string;
  summary: string | null;
  content: string;
  totalChars: number;
  totalLines: number;
  bytes: number;
  createdAt: number;
}

/**
 * Ephemeral in-memory store for oversized tool outputs spilled out of the active
 * prompt window so the model can paginate or grep them on demand.
 *
 * PRIVACY INVARIANT: Strictly in-memory per run/session. NEVER serialized to
 * disk, SQLite, localStorage, or cross-session caches so Private Shelf data
 * cannot leak.
 */
export class ToolArtifactStore {
  private readonly maxArtifacts: number;
  private readonly maxArtifactBytes: number;
  private readonly maxTotalBytes: number;
  private readonly previewChars: number;
  private readonly entries: Map<string, StoredToolArtifact>;
  private totalBytes: number;
  private seq: number;

  constructor(options?: ToolArtifactStoreOptions) {
    this.maxArtifacts = Math.max(
      1,
      Math.floor(options?.maxArtifacts ?? DEFAULT_MAX_ARTIFACTS)
    );
    this.maxTotalBytes = Math.max(
      1,
      Math.floor(options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_ARTIFACT_BYTES)
    );
    this.maxArtifactBytes = Math.min(
      this.maxTotalBytes,
      Math.max(1, Math.floor(options?.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES))
    );
    this.previewChars = Math.max(
      40,
      Math.floor(options?.previewChars ?? DEFAULT_ARTIFACT_PREVIEW_CHARS)
    );
    this.entries = new Map();
    this.totalBytes = 0;
    this.seq = 0;
  }

  /**
   * Spills a tool output into ephemeral memory with FIFO eviction when artifact
   * count or total byte caps are reached.
   */
  spill(
    toolName: string,
    fullContent: string,
    summary?: string
  ): ToolArtifactSpillResult {
    const storedContent = truncateUtf8Bytes(fullContent, this.maxArtifactBytes);
    const bytes = utf8ByteLength(storedContent);

    // FIFO eviction until both count and total byte limits accommodate the new artifact.
    while (
      this.entries.size >= this.maxArtifacts ||
      (this.entries.size > 0 && this.totalBytes + bytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.bytes;
      }
      this.entries.delete(oldestKey);
    }

    this.seq += 1;
    const artifactId = `art_${this.seq}`;
    const totalChars = storedContent.length;
    const totalLines =
      storedContent.length === 0 ? 0 : storedContent.split(/\r?\n/).length;
    const cleanSummary = summary?.trim() ? summary.trim() : null;

    let preview: string;
    if (cleanSummary) {
      const remainingForSnippet = this.previewChars - cleanSummary.length - 1;
      if (remainingForSnippet >= 40 && storedContent.length > 0) {
        preview = `${cleanSummary}\n${trimItemHeadTail(storedContent, remainingForSnippet)}`;
      } else {
        preview = trimItemHeadTail(cleanSummary, this.previewChars);
      }
    } else {
      preview = trimItemHeadTail(storedContent, this.previewChars);
    }

    const record: StoredToolArtifact = {
      artifactId,
      toolName,
      summary: cleanSummary,
      content: storedContent,
      totalChars,
      totalLines,
      bytes,
      createdAt: Date.now(),
    };
    this.entries.set(artifactId, record);
    this.totalBytes += bytes;

    return {
      artifactId,
      totalChars,
      totalLines,
      preview,
    };
  }

  /**
   * Reads a paginated slice or keyword-filtered line matches from a spilled artifact.
   */
  read(
    artifactId: string,
    options?: ToolArtifactReadOptions
  ): ToolArtifactReadResult {
    const entry = this.entries.get(artifactId);
    if (!entry) {
      return {
        ok: false,
        error: `Artifact not found or evicted: ${artifactId}`,
      };
    }

    const safeOffset = Math.max(
      0,
      options?.offset !== undefined && Number.isFinite(options.offset)
        ? Math.floor(options.offset)
        : 0
    );
    const safeLimit = Math.max(
      1,
      options?.limit !== undefined && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : DEFAULT_ARTIFACT_READ_LIMIT
    );
    const rawQuery = options?.query?.trim() ?? '';

    if (rawQuery.length > 0) {
      const lines = entry.content.length === 0 ? [] : entry.content.split(/\r?\n/);
      const needle = rawQuery.toLowerCase();
      let matched: string[] = [];

      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(needle)) {
          matched.push(`L${i + 1}: ${lines[i]}`);
        }
      }

      // If exact phrase yielded no hits and query has multiple terms, fall back to
      // matching lines that contain all whitespace-separated keywords.
      if (matched.length === 0) {
        const terms = needle.split(/\s+/).filter(Boolean);
        if (terms.length > 1) {
          for (let i = 0; i < lines.length; i += 1) {
            const lower = lines[i].toLowerCase();
            if (terms.every((term) => lower.includes(term))) {
              matched.push(`L${i + 1}: ${lines[i]}`);
            }
          }
        }
      }

      const matchedText = matched.join('\n');
      const clampedOffset = Math.min(safeOffset, matchedText.length);
      const end = Math.min(matchedText.length, clampedOffset + safeLimit);
      const slice = matchedText.slice(clampedOffset, end);
      const nextOffset = end < matchedText.length ? end : null;

      return {
        ok: true,
        artifactId: entry.artifactId,
        toolName: entry.toolName,
        content: slice,
        offset: clampedOffset,
        nextOffset,
        totalChars: entry.totalChars,
        matchedLines: matched.length,
      };
    }

    const totalChars = entry.content.length;
    const clampedOffset = Math.min(safeOffset, totalChars);
    const end = Math.min(totalChars, clampedOffset + safeLimit);
    const slice = entry.content.slice(clampedOffset, end);
    const nextOffset = end < totalChars ? end : null;

    return {
      ok: true,
      artifactId: entry.artifactId,
      toolName: entry.toolName,
      content: slice,
      offset: clampedOffset,
      nextOffset,
      totalChars,
    };
  }

  list(): ToolArtifactListItem[] {
    const out: ToolArtifactListItem[] = [];
    for (const entry of this.entries.values()) {
      out.push({
        artifactId: entry.artifactId,
        toolName: entry.toolName,
        summary: entry.summary,
        totalChars: entry.totalChars,
        totalLines: entry.totalLines,
        bytes: entry.bytes,
        createdAt: entry.createdAt,
      });
    }
    return out;
  }

  has(artifactId: string): boolean {
    return this.entries.has(artifactId);
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

export function createToolArtifactStore(
  options?: ToolArtifactStoreOptions
): ToolArtifactStore {
  return new ToolArtifactStore(options);
}
