import type { RagSearchResult } from '../../types/book';
import { rerankRagHits } from './ragReranker';

export interface RerankEndpointConfig {
  enabled?: boolean;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  topK?: number;
  threshold?: number;
  timeoutMs?: number;
  blendWeight?: number;
}

export type RerankOutcome =
  | 'reranked'
  | 'skipped_unconfigured'
  | 'skipped_empty'
  | 'fallback_error'
  | 'fallback_timeout'
  | 'threshold_degraded';

export interface RerankDiagnostics {
  outcome: RerankOutcome;
  model?: string;
  candidateCount: number;
  returnedCount: number;
  droppedByCut: number;
  topScore: number;
  latencyMs: number;
  error?: string;
}

export interface NeuralRerankOptions {
  rerankConfig?: RerankEndpointConfig;
  topK?: number;
  queryHints?: string[];
  maxPerChapter?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  isPrivateContext?: boolean;
}

export interface NeuralRerankResult {
  hits: RagSearchResult[];
  diagnostics: RerankDiagnostics;
}

const DEFAULT_BLEND_WEIGHT = 0.65;
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_NEURAL_CANDIDATES = 64;
const MAX_RERANK_DOC_CHARS = 2_400;
const DEGRADED_THRESHOLD_FACTOR = 0.7;

interface ParsedRerankItem {
  index: number;
  score: number;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function clampUnit(value: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function roundScore(value: number): number {
  const clamped = Math.min(0.99, Math.max(0.01, value));
  return Math.round(clamped * 1000) / 1000;
}

/**
 * Checks whether a URL targets a local loopback host (`localhost`, `127.0.0.1`, `[::1]`).
 * Used to enforce Plip's zero-leak privacy invariant for Private Shelf contexts.
 */
export function isLoopbackRerankUrl(rawUrl?: string): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * Normalizes a user-configured rerank base URL into a concrete HTTP(S) `/rerank` endpoint URL.
 * Accepts either a base URL (e.g. `https://api.jina.ai/v1`) or an explicit rerank path
 * (e.g. `https://api.jina.ai/v1/rerank` or DashScope `.../text-rerank`).
 */
export function resolveRerankEndpointUrl(rawBaseUrl?: string): string | null {
  if (!rawBaseUrl || !rawBaseUrl.trim()) return null;
  try {
    const url = new URL(rawBaseUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    const cleanPath = url.pathname.replace(/\/+$/, '');
    if (/\/(?:rerank|reranks|text-rerank)$/i.test(cleanPath)) {
      url.pathname = cleanPath;
    } else {
      url.pathname = `${cleanPath}/rerank`;
    }
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function buildRerankDocument(hit: RagSearchResult): string {
  const body = (hit.content || hit.snippet || '').trim();
  const headerParts: string[] = [];
  if (hit.bookTitle?.trim()) headerParts.push(hit.bookTitle.trim());
  if (hit.chapterTitle?.trim()) headerParts.push(hit.chapterTitle.trim());
  const combined = headerParts.length > 0 && body
    ? `${headerParts.join(' — ')}\n${body}`
    : (body || headerParts.join(' — '));
  return combined.slice(0, MAX_RERANK_DOC_CHARS);
}

function candidateKey(hit: RagSearchResult): string {
  return `${hit.chunkId}\0${hit.bookId}\0${hit.chapterIndex}\0${hit.blockStart}\0${hit.blockEnd}`;
}

function extractRawResultArray(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.results)) return record.results;
  if (Array.isArray(record.data)) return record.data;
  if (record.output && typeof record.output === 'object' && !Array.isArray(record.output)) {
    const output = record.output as Record<string, unknown>;
    if (Array.isArray(output.results)) return output.results;
  }
  return null;
}

function parseNeuralRerankResponse(payload: unknown, candidateCount: number): ParsedRerankItem[] | null {
  const rawList = extractRawResultArray(payload);
  if (!rawList || rawList.length === 0) return null;

  const byIndex = new Map<number, number>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const idx = entry.index;
    const rawScore = typeof entry.relevance_score === 'number'
      ? entry.relevance_score
      : (typeof entry.score === 'number' ? entry.score : Number.NaN);
    if (
      typeof idx !== 'number'
      || !Number.isInteger(idx)
      || idx < 0
      || idx >= candidateCount
      || !Number.isFinite(rawScore)
    ) {
      continue;
    }
    const existing = byIndex.get(idx);
    if (existing === undefined || rawScore > existing) {
      byIndex.set(idx, rawScore);
    }
  }

  if (byIndex.size === 0) return null;
  return Array.from(byIndex.entries(), ([index, score]) => ({ index, score }));
}

function calibrateNeuralScores(items: readonly ParsedRerankItem[]): Map<number, number> {
  // Most rerank APIs return probability-like scores in [0, 1]. If any score falls
  // clearly outside [0, 1] (raw cross-encoder logits), apply logistic sigmoid.
  const looksLikeLogits = items.some((item) => item.score < -0.001 || item.score > 1.001);
  const calibrated = new Map<number, number>();
  for (const item of items) {
    const value = looksLikeLogits
      ? 1 / (1 + Math.exp(-item.score))
      : Math.max(0, Math.min(1, item.score));
    calibrated.set(item.index, value);
  }
  return calibrated;
}

function applyChapterDiversity<T extends { hit: RagSearchResult }>(
  ordered: readonly T[],
  topK: number,
  maxPerChapter: number,
): T[] {
  const chapterCounts = new Map<string, number>();
  const selected: T[] = [];
  const overflow: T[] = [];

  for (const cand of ordered) {
    if (selected.length >= topK) break;
    const key = `${cand.hit.bookId}\0${cand.hit.chapterIndex}`;
    const used = chapterCounts.get(key) ?? 0;
    if (used < maxPerChapter) {
      chapterCounts.set(key, used + 1);
      selected.push(cand);
    } else {
      overflow.push(cand);
    }
  }

  for (const cand of overflow) {
    if (selected.length >= topK) break;
    selected.push(cand);
  }

  return selected;
}

function buildDiagnostics(
  outcome: RerankOutcome,
  candidateCount: number,
  returnedHits: readonly RagSearchResult[],
  startedAt: number,
  model?: string,
  error?: string,
): RerankDiagnostics {
  return {
    outcome,
    ...(model ? { model } : {}),
    candidateCount,
    returnedCount: returnedHits.length,
    droppedByCut: Math.max(0, candidateCount - returnedHits.length),
    topScore: returnedHits.length > 0 ? returnedHits[0].score : 0,
    latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
    ...(error ? { error } : {}),
  };
}

/**
 * Optional second-stage neural cross-encoder reranker with deterministic local fallback.
 *
 * - Supports standard `/rerank` REST endpoints (Cohere, Jina, SiliconFlow, vLLM, TEI)
 *   and DashScope's `{ output: { results } }` response format.
 * - Hard privacy invariant: private contexts (`isPrivateContext: true`) NEVER send
 *   passages to non-loopback external endpoints and transparently fall back to local
 *   `rerankRagHits` with `outcome: 'skipped_unconfigured'`.
 * - Blends calibrated neural relevance scores with Plip's local retrieval/lexical score,
 *   enforces `maxPerChapter` diversity, degrades thresholds cleanly when all hits score
 *   below `threshold`, and falls back seamlessly on any network/HTTP/timeout/parse error.
 */
export async function rerankHitsWithOptionalNeural(
  query: string,
  hits: readonly RagSearchResult[],
  options?: NeuralRerankOptions,
): Promise<NeuralRerankResult> {
  const startedAt = nowMs();
  const cfg = options?.rerankConfig;
  const modelName = cfg?.model?.trim() || undefined;
  const candidateCount = hits.length;

  const rawTopK = options?.topK ?? cfg?.topK ?? hits.length;
  const resolvedTopK = Math.max(0, Math.floor(rawTopK));

  if (candidateCount === 0 || resolvedTopK === 0) {
    return {
      hits: [],
      diagnostics: buildDiagnostics('skipped_empty', candidateCount, [], startedAt, modelName),
    };
  }

  const localFallback = (outcome: RerankOutcome, error?: string): NeuralRerankResult => {
    const fallbackHits = rerankRagHits(query, hits, {
      topK: resolvedTopK,
      queryHints: options?.queryHints,
      maxPerChapter: options?.maxPerChapter,
    });
    return {
      hits: fallbackHits,
      diagnostics: buildDiagnostics(outcome, candidateCount, fallbackHits, startedAt, modelName, error),
    };
  };

  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return localFallback('skipped_empty');
  }

  const endpointUrl = resolveRerankEndpointUrl(cfg?.baseUrl);
  const isConfigured = Boolean(cfg && cfg.enabled !== false && endpointUrl && modelName);
  if (!isConfigured || !endpointUrl || !modelName) {
    return localFallback('skipped_unconfigured');
  }

  // HARD PRIVACY INVARIANT: never transmit private book passages to external rerank APIs.
  if (options?.isPrivateContext === true && !isLoopbackRerankUrl(endpointUrl)) {
    return localFallback('skipped_unconfigured');
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return localFallback('fallback_error', 'Fetch API is unavailable');
  }

  // Compute local lexical + retrieval baseline across all candidates for score blending.
  const localScoredAll = rerankRagHits(query, hits, {
    topK: hits.length,
    queryHints: options?.queryHints,
    maxPerChapter: hits.length,
  });
  const localScoreMap = new Map<string, number>();
  for (const item of localScoredAll) {
    const key = candidateKey(item);
    if (!localScoreMap.has(key)) {
      localScoreMap.set(key, item.score);
    }
  }

  // Preserve caller order up to MAX_NEURAL_CANDIDATES so indices map 1:1 to sent documents.
  const candidates = hits.length > MAX_NEURAL_CANDIDATES
    ? localScoredAll.slice(0, MAX_NEURAL_CANDIDATES)
    : hits;
  const documents = candidates.map((hit) => buildRerankDocument(hit));

  const timeoutMs = typeof cfg?.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0
    ? Math.floor(cfg.timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const blendWeight = clampUnit(cfg?.blendWeight ?? DEFAULT_BLEND_WEIGHT, DEFAULT_BLEND_WEIGHT);
  const threshold = typeof cfg?.threshold === 'number' && Number.isFinite(cfg.threshold) && cfg.threshold > 0
    ? Math.min(1, cfg.threshold)
    : undefined;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (cfg?.apiKey?.trim()) {
    headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
  }

  const requestBody = {
    model: modelName,
    query: trimmedQuery,
    documents,
    top_n: documents.length,
    return_documents: false,
  };

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    controller.abort(options?.signal?.reason);
  };
  if (options?.signal) {
    if (options.signal.aborted) {
      return localFallback('fallback_error', 'Rerank request aborted');
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Rerank request timed out after ${timeoutMs}ms`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });

  const workPromise = (async (): Promise<ParsedRerankItem[]> => {
    const response = await fetchFn(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    if (!response.ok) {
      const snippet = await response.text().then((t) => t.trim().slice(0, 160)).catch(() => '');
      throw new Error(snippet ? `HTTP ${response.status}: ${snippet}` : `HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    const parsed = parseNeuralRerankResponse(payload, candidates.length);
    if (!parsed) {
      throw new Error('Malformed rerank response payload');
    }
    return parsed;
  })();

  // Prevent unhandled rejection if timeoutPromise settles before workPromise rejects.
  void workPromise.catch(() => {});

  let parsedItems: ParsedRerankItem[];
  try {
    parsedItems = await Promise.race([workPromise, timeoutPromise]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (timedOut) {
      return localFallback('fallback_timeout', message);
    }
    return localFallback('fallback_error', message);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (options?.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }

  const calibratedNeural = calibrateNeuralScores(parsedItems);

  interface BlendedCandidate {
    hit: RagSearchResult;
    blendedScore: number;
    neuralScore: number;
    hasNeuralScore: boolean;
    localScore: number;
    originalIndex: number;
  }

  const blended: BlendedCandidate[] = candidates.map((hit, originalIndex) => {
    const localScore = localScoreMap.get(candidateKey(hit)) ?? clampUnit(hit.score, 0.01);
    const maybeNeural = calibratedNeural.get(originalIndex);
    const hasNeuralScore = maybeNeural !== undefined;
    const neuralScore = maybeNeural ?? 0;
    const blendedScore = blendWeight * neuralScore + (1 - blendWeight) * localScore;
    return {
      hit,
      blendedScore,
      neuralScore,
      hasNeuralScore,
      localScore,
      originalIndex,
    };
  });

  blended.sort((a, b) => {
    if (b.blendedScore !== a.blendedScore) return b.blendedScore - a.blendedScore;
    if (b.hasNeuralScore !== a.hasNeuralScore) return b.hasNeuralScore ? 1 : -1;
    if (b.neuralScore !== a.neuralScore) return b.neuralScore - a.neuralScore;
    if (b.localScore !== a.localScore) return b.localScore - a.localScore;
    return a.originalIndex - b.originalIndex;
  });

  let outcome: RerankOutcome = 'reranked';
  let filtered: BlendedCandidate[] = blended;

  if (threshold !== undefined) {
    const passing = blended.filter((cand) => cand.blendedScore >= threshold);
    if (passing.length > 0) {
      filtered = passing;
    } else {
      // Threshold degradation: avoid starving synthesis with zero hits when all passages
      // fall below the configured cutoff. Try a relaxed cutoff first, then keep top hits.
      const degradedThreshold = threshold * DEGRADED_THRESHOLD_FACTOR;
      const relaxed = blended.filter((cand) => cand.blendedScore >= degradedThreshold);
      filtered = relaxed.length > 0 ? relaxed : blended;
      outcome = 'threshold_degraded';
    }
  }

  const defaultMaxPerChapter = Math.max(2, Math.ceil(resolvedTopK / 2));
  const maxPerChapter = options?.maxPerChapter !== undefined
    ? Math.max(1, Math.floor(options.maxPerChapter))
    : defaultMaxPerChapter;

  const diverse = applyChapterDiversity(filtered, resolvedTopK, maxPerChapter);
  const finalHits: RagSearchResult[] = diverse.map((cand) => ({
    ...cand.hit,
    score: roundScore(cand.blendedScore),
  }));

  return {
    hits: finalHits,
    diagnostics: buildDiagnostics(outcome, candidateCount, finalHits, startedAt, modelName),
  };
}

/**
 * Formats a concise LLM-facing retrieval cut notice when reranking dropped lower-ranked
 * candidate passages (inspired by WeKnora's `RecordRetrievalCut`).
 */
export function formatRetrievalCutNotice(diagnostics: RerankDiagnostics): string | undefined {
  if (diagnostics.droppedByCut <= 0 || diagnostics.candidateCount <= diagnostics.returnedCount) {
    return undefined;
  }
  const degradedSuffix = diagnostics.outcome === 'threshold_degraded'
    ? ' (relevance threshold relaxed due to low scores; verify carefully)'
    : '';
  return `Note: Showing top ${diagnostics.returnedCount} of ${diagnostics.candidateCount} retrieved passages (${diagnostics.droppedByCut} lower-ranked omitted)${degradedSuffix}.`;
}
