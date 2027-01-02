import { invoke } from '@tauri-apps/api/core';
import {
  DEFAULT_AI_SETTINGS,
  getAllBooks,
  getBookChapter,
  isTauriApp,
} from '../../core/plugins/hostSdkCore';
import {
  embedTextsLocally,
  embeddingKey,
  getLocalEmbedStatus,
  isLocalEmbeddingAddress,
  isLocalEmbedSupported,
  loadAiEmbeddingRuntime,
  serviceOrigin,
  type LocalEmbedOptions,
  type LocalEmbedResponse,
  type LocalEmbedStatus,
} from '../../core/plugins/hostAiSdk';
import type {
  AiSettings,
  BookMeta,
  RagIndexStats,
  RagSearchResult,
} from '../../types/book';
import { locateRagSource } from './ragEvidence';
import {
  clearWebRagIndex,
  invalidateWebRagBook,
  webRagIndex,
} from './webRagIndex';

export { clearWebRagIndex, invalidateWebRagBook };

export type LocalEmbedRunner = (
  texts: readonly string[],
  options?: LocalEmbedOptions,
) => Promise<LocalEmbedResponse>;

export interface EmbedTextsOptions {
  signal?: AbortSignal;
  localEmbedder?: LocalEmbedRunner;
}

export interface EmbeddingBatchResult {
  embeddings: number[][];
  modelName: string;
}

export interface RagChunkForEmbed {
  chunkId: string;
  text: string;
}

export interface RagEmbeddingPayload {
  chunkId: string;
  embedding: number[];
}

export interface IndexBookEmbeddingsOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  batchSize?: number;
  invokeOverride?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  localEmbedder?: LocalEmbedRunner;
  getLocalEmbedStatusOverride?: () => Promise<LocalEmbedStatus>;
}

export interface IndexBookEmbeddingsResult {
  embeddedChunks: number;
  modelName: string;
}

export interface IndexAllBookEmbeddingsOptions extends IndexBookEmbeddingsOptions {
  onBookProgress?: (progress: {
    bookIndex: number;
    totalBooks: number;
    bookId: string;
    doneChunks: number;
    totalChunks: number;
  }) => void;
}

export interface IndexAllBookEmbeddingsResult {
  embeddedChunks: number;
  processedBooks: number;
  modelName: string;
}

const DEFAULT_EMBED_BATCH_SIZE = 16;
const MAX_EMBED_BATCH_SIZE = 64;
const MAX_FETCH_CHUNKS_LIMIT = 256;

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function normalizeLocalModelOverride(model?: string | null): string | undefined {
  const trimmed = (model || '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'local-gguf') return undefined;
  return trimmed;
}

function resolveStatusModelName(status?: LocalEmbedStatus | null): string {
  if (!status) return '';
  return (status.activeModel || status.selectedModel || status.availableModels[0] || '').trim();
}

export function isEmbeddingConfigured(aiSettings?: AiSettings): boolean {
  if (!aiSettings?.embeddingEnabled) return false;
  if (!aiSettings.embeddingPreset || aiSettings.embeddingPreset === 'none') return false;
  if (aiSettings.embeddingPreset === 'local-gguf') {
    return isLocalEmbedSupported();
  }
  const base = (aiSettings.embeddingBaseUrl || '').trim();
  const model = (aiSettings.embeddingModel || '').trim();
  if (!serviceOrigin(base) || !model) return false;
  return Boolean(embeddingKey(aiSettings)) || isLocalEmbeddingAddress(base);
}

/**
 * Generates dense vectors using either the desktop local GGUF embedding runtime
 * or a configured OpenAI-compatible embeddings endpoint, returning both the
 * vectors and the resolved embedding model name.
 */
export async function embedTextsWithSettings(
  aiSettings: AiSettings,
  inputs: readonly string[],
  options?: EmbedTextsOptions,
): Promise<EmbeddingBatchResult> {
  options?.signal?.throwIfAborted();
  if (inputs.length === 0) {
    return {
      embeddings: [],
      modelName: (aiSettings.embeddingModel || '').trim(),
    };
  }

  const cleaned = inputs.map((t) => t.slice(0, 1500));

  if (aiSettings.embeddingPreset === 'local-gguf') {
    const modelOverride = normalizeLocalModelOverride(aiSettings.embeddingModel);
    const runLocalEmbed = options?.localEmbedder ?? embedTextsLocally;
    const res = await awaitWithAbort(
      runLocalEmbed(cleaned, {
        modelName: modelOverride,
        normalize: true,
      }),
      options?.signal,
    );
    options?.signal?.throwIfAborted();
    const resolvedModel = (res.modelName || '').trim() || modelOverride || 'local-gguf';
    return {
      embeddings: res.embeddings,
      modelName: resolvedModel,
    };
  }

  const [{ createEmbeddingModel }, { embed, embedMany }] = await loadAiEmbeddingRuntime();
  options?.signal?.throwIfAborted();
  const model = createEmbeddingModel(aiSettings);
  const modelName = (aiSettings.embeddingModel || '').trim();
  if (cleaned.length === 1) {
    const { embedding } = await embed({ model, value: cleaned[0], abortSignal: options?.signal });
    return { embeddings: [embedding], modelName };
  }
  const { embeddings } = await embedMany({ model, values: cleaned, abortSignal: options?.signal });
  return { embeddings, modelName };
}

/**
 * Generates dense vectors through the configured embeddings provider (local GGUF or remote API).
 */
export async function fetchEmbeddings(
  aiSettings: AiSettings,
  inputs: string[],
  signal?: AbortSignal,
  options?: Omit<EmbedTextsOptions, 'signal'>,
): Promise<number[][]> {
  const { embeddings } = await embedTextsWithSettings(aiSettings, inputs, {
    signal,
    localEmbedder: options?.localEmbedder,
  });
  return embeddings;
}

/**
 * Creates a lightweight RAG search callback backed by our native SQLite Hybrid BM25 + Vector RRF engine.
 */
export function createRagSearcher(options?: {
  bookIds?: string[];
  topK?: number;
  aiSettings?: AiSettings;
  signal?: AbortSignal;
  localEmbedder?: LocalEmbedRunner;
  onHits?: (hits: RagSearchResult[]) => void;
}) {
  return async (query: string): Promise<RagSearchResult[]> => {
    options?.signal?.throwIfAborted();
    const hits = await hybridRagSearch(query, {
      bookIds: options?.bookIds,
      topK: options?.topK ?? 6,
      aiSettings: options?.aiSettings,
      signal: options?.signal,
      localEmbedder: options?.localEmbedder,
    });
    options?.onHits?.(hits);
    return hits;
  };
}

export type RagIndexMode = 'indexed' | 'realtime';

export interface RagIndexStatsResult extends RagIndexStats {
  mode?: RagIndexMode;
}

/**
 * Native (Tauri) builds maintain a persistent SQLite BM25/vector chunk index;
 * Web builds scan local book text in real time with no persistent chunk index.
 */
export function getRagBackendMode(): RagIndexMode {
  return isTauriApp() ? 'indexed' : 'realtime';
}

export function isRealtimeRagFallback(): boolean {
  return getRagBackendMode() === 'realtime';
}

export function buildRealtimeRagStats(
  books: ReadonlyArray<Pick<BookMeta, 'id' | 'title'>>,
): RagIndexStatsResult {
  return {
    mode: 'realtime',
    totalBooks: books.length,
    indexedBooks: books.length,
    totalChunks: 0,
    totalVectors: 0,
    books: books.map((b) => ({
      bookId: b.id,
      bookTitle: b.title,
      chunkCount: 0,
      vectorCount: 0,
      embeddingModel: null,
      indexed: true,
      updatedAt: null,
    })),
  };
}

export async function indexBookForRag(bookId: string): Promise<number> {
  if (!isTauriApp()) {
    return webRagIndex.indexBook(bookId);
  }
  return invoke<number>('rag_index_book', { bookId });
}

export async function indexAllBooksForRag(onlyMissing = true): Promise<RagIndexStatsResult> {
  if (!isTauriApp()) {
    const stats = await webRagIndex.indexAllBooks(onlyMissing);
    return { ...stats, mode: 'realtime' };
  }
  const stats = await invoke<RagIndexStats>('rag_index_all_books', { onlyMissing });
  return { ...stats, mode: 'indexed' };
}

export async function getRagIndexStats(): Promise<RagIndexStatsResult> {
  if (!isTauriApp()) {
    const books = await getAllBooks();
    const stats = webRagIndex.getStats(books);
    return { ...stats, mode: 'realtime' };
  }
  const stats = await invoke<RagIndexStats>('rag_get_stats');
  return { ...stats, mode: 'indexed' };
}

/**
 * Generates and persists quantized (`PLQ8`) SQLite embeddings for all pending chunks of
 * a single book. Callers must only pass visible (non-private) book IDs.
 */
export async function indexBookEmbeddings(
  bookId: string,
  aiSettings: AiSettings,
  options?: IndexBookEmbeddingsOptions,
): Promise<IndexBookEmbeddingsResult> {
  options?.signal?.throwIfAborted();
  const trimmedBookId = bookId.trim();
  if (!trimmedBookId) {
    return {
      embeddedChunks: 0,
      modelName: (aiSettings.embeddingModel || '').trim(),
    };
  }

  const isLocalPreset = aiSettings.embeddingPreset === 'local-gguf';
  const hasCustomLocalEmbedder = isLocalPreset && Boolean(options?.localEmbedder);
  if (!hasCustomLocalEmbedder && !isEmbeddingConfigured(aiSettings)) {
    throw new Error('Embedding provider is not configured or supported on this platform.');
  }
  if (!options?.invokeOverride && !isTauriApp()) {
    throw new Error('Persistent SQLite vector indexing is only available in the native desktop app.');
  }

  const invokeFn = options?.invokeOverride ?? (<T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args));
  const rawBatch = options?.batchSize ?? DEFAULT_EMBED_BATCH_SIZE;
  const batchSize = Math.max(1, Math.min(MAX_EMBED_BATCH_SIZE, Math.floor(Number.isFinite(rawBatch) ? rawBatch : DEFAULT_EMBED_BATCH_SIZE)));
  const fetchLimit = Math.min(MAX_FETCH_CHUNKS_LIMIT, Math.max(batchSize * 4, 64));

  let targetModel = isLocalPreset
    ? (normalizeLocalModelOverride(aiSettings.embeddingModel) ?? '')
    : (aiSettings.embeddingModel || '').trim();

  if (!targetModel && isLocalPreset) {
    const readStatus = options?.getLocalEmbedStatusOverride ?? getLocalEmbedStatus;
    try {
      const status = await awaitWithAbort(readStatus(), options?.signal);
      targetModel = resolveStatusModelName(status);
    } catch (err) {
      if (options?.signal?.aborted) throw err;
    }
    options?.signal?.throwIfAborted();
  }

  let effectiveSettings: AiSettings = targetModel
    ? { ...aiSettings, embeddingModel: targetModel }
    : aiSettings;
  let resolvedModelName = targetModel;
  let embeddedChunks = 0;
  let knownTotal = 0;
  const seenChunkIds = new Set<string>();

  while (true) {
    options?.signal?.throwIfAborted();
    const queryModelAtFetch = targetModel;
    const pending = await awaitWithAbort(
      invokeFn<RagChunkForEmbed[]>('rag_get_chunks_for_embedding', {
        bookId: trimmedBookId,
        embeddingModel: queryModelAtFetch,
        limit: fetchLimit,
      }),
      options?.signal,
    );
    options?.signal?.throwIfAborted();

    if (!Array.isArray(pending) || pending.length === 0) {
      break;
    }

    const freshPending = pending.filter((chunk) => chunk?.chunkId && !seenChunkIds.has(chunk.chunkId));
    if (freshPending.length === 0) {
      break;
    }

    knownTotal = Math.max(knownTotal, embeddedChunks + freshPending.length);

    for (let offset = 0; offset < freshPending.length; offset += batchSize) {
      options?.signal?.throwIfAborted();
      const slice = freshPending.slice(offset, offset + batchSize);
      const batchResult = await embedTextsWithSettings(
        effectiveSettings,
        slice.map((chunk) => chunk.text),
        {
          signal: options?.signal,
          localEmbedder: options?.localEmbedder,
        },
      );
      options?.signal?.throwIfAborted();

      const batchModelName = batchResult.modelName.trim() || resolvedModelName || (isLocalPreset ? 'local-gguf' : '');
      if (batchModelName && batchModelName !== resolvedModelName) {
        resolvedModelName = batchModelName;
        targetModel = batchModelName;
        effectiveSettings = { ...effectiveSettings, embeddingModel: batchModelName };
      }

      const items: RagEmbeddingPayload[] = [];
      for (let idx = 0; idx < slice.length; idx += 1) {
        const chunk = slice[idx]!;
        const vector = batchResult.embeddings[idx];
        seenChunkIds.add(chunk.chunkId);
        if (Array.isArray(vector) && vector.length > 0) {
          items.push({ chunkId: chunk.chunkId, embedding: vector });
        }
      }

      if (items.length > 0) {
        const saved = await awaitWithAbort(
          invokeFn<number>('rag_save_embeddings', {
            embeddingModel: resolvedModelName,
            items,
          }),
          options?.signal,
        );
        options?.signal?.throwIfAborted();
        const increment = typeof saved === 'number' && Number.isFinite(saved) && saved >= 0
          ? saved
          : items.length;
        embeddedChunks += increment;
      }

      options?.onProgress?.(embeddedChunks, Math.max(knownTotal, embeddedChunks));
    }

    if (pending.length < fetchLimit && targetModel === queryModelAtFetch) {
      break;
    }
  }

  return {
    embeddedChunks,
    modelName: resolvedModelName || (isLocalPreset ? 'local-gguf' : (aiSettings.embeddingModel || '').trim()),
  };
}

/**
 * Sequentially embeds all pending chunks for the supplied visible `bookIds`,
 * reporting combined progress and aborting cleanly on `signal`.
 */
export async function indexAllBookEmbeddings(
  bookIds: ReadonlyArray<string>,
  aiSettings: AiSettings,
  options?: IndexAllBookEmbeddingsOptions,
): Promise<IndexAllBookEmbeddingsResult> {
  options?.signal?.throwIfAborted();
  const uniqueBookIds = Array.from(
    new Set(bookIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueBookIds.length === 0) {
    return {
      embeddedChunks: 0,
      processedBooks: 0,
      modelName: (aiSettings.embeddingModel || '').trim(),
    };
  }

  const isLocalPreset = aiSettings.embeddingPreset === 'local-gguf';
  const hasCustomLocalEmbedder = isLocalPreset && Boolean(options?.localEmbedder);
  if (!hasCustomLocalEmbedder && !isEmbeddingConfigured(aiSettings)) {
    throw new Error('Embedding provider is not configured or supported on this platform.');
  }
  if (!options?.invokeOverride && !isTauriApp()) {
    throw new Error('Persistent SQLite vector indexing is only available in the native desktop app.');
  }

  const invokeFn = options?.invokeOverride ?? (<T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args));

  let resolvedModelName = isLocalPreset
    ? (normalizeLocalModelOverride(aiSettings.embeddingModel) ?? '')
    : (aiSettings.embeddingModel || '').trim();

  if (!resolvedModelName && isLocalPreset) {
    const readStatus = options?.getLocalEmbedStatusOverride ?? getLocalEmbedStatus;
    try {
      const status = await awaitWithAbort(readStatus(), options?.signal);
      resolvedModelName = resolveStatusModelName(status);
    } catch (err) {
      if (options?.signal?.aborted) throw err;
    }
    options?.signal?.throwIfAborted();
  }

  let currentSettings: AiSettings = resolvedModelName
    ? { ...aiSettings, embeddingModel: resolvedModelName }
    : aiSettings;

  let estimatedTotal = 0;
  try {
    const stats = await awaitWithAbort(invokeFn<RagIndexStats>('rag_get_stats'), options?.signal);
    if (stats && Array.isArray(stats.books)) {
      const statByBookId = new Map(stats.books.map((book) => [book.bookId, book]));
      for (const bookId of uniqueBookIds) {
        const row = statByBookId.get(bookId);
        if (!row) continue;
        const alreadyMatching = resolvedModelName && row.embeddingModel === resolvedModelName
          ? row.vectorCount
          : 0;
        estimatedTotal += Math.max(0, row.chunkCount - alreadyMatching);
      }
    }
  } catch (err) {
    if (options?.signal?.aborted) throw err;
  }

  if (estimatedTotal > 0) {
    options?.onProgress?.(0, estimatedTotal);
  }

  let totalEmbedded = 0;
  let processedBooks = 0;

  for (let i = 0; i < uniqueBookIds.length; i += 1) {
    options?.signal?.throwIfAborted();
    const bookId = uniqueBookIds[i]!;
    const completedBefore = totalEmbedded;
    const result = await indexBookEmbeddings(bookId, currentSettings, {
      signal: options?.signal,
      batchSize: options?.batchSize,
      invokeOverride: options?.invokeOverride,
      localEmbedder: options?.localEmbedder,
      getLocalEmbedStatusOverride: options?.getLocalEmbedStatusOverride,
      onProgress: (bookDone, bookTotal) => {
        const aggregateDone = completedBefore + bookDone;
        const aggregateTotal = Math.max(estimatedTotal, completedBefore + bookTotal, aggregateDone);
        estimatedTotal = aggregateTotal;
        options?.onProgress?.(aggregateDone, aggregateTotal);
        options?.onBookProgress?.({
          bookIndex: i,
          totalBooks: uniqueBookIds.length,
          bookId,
          doneChunks: bookDone,
          totalChunks: bookTotal,
        });
      },
    });
    totalEmbedded += result.embeddedChunks;
    processedBooks += 1;
    if (result.modelName && result.modelName !== resolvedModelName) {
      resolvedModelName = result.modelName;
      currentSettings = { ...currentSettings, embeddingModel: result.modelName };
    }
  }

  return {
    embeddedChunks: totalEmbedded,
    processedBooks,
    modelName: resolvedModelName || (isLocalPreset ? 'local-gguf' : (aiSettings.embeddingModel || '').trim()),
  };
}

export async function resolveCitationSource(hit: RagSearchResult, query = '') {
  const { bookId, chapterIndex, blockStart, blockEnd } = hit;
  let texts: string[];
  if (isTauriApp()) {
    texts = await invoke<string[]>('rag_source_texts', { bookId, chapterIndex, blockStart, blockEnd });
  } else {
    const chapter = await getBookChapter(bookId, chapterIndex);
    texts = chapter?.blocks.slice(blockStart, blockEnd + 1).map(block => 'text' in block ? block.text : '') ?? [];
  }
  return locateRagSource(hit, texts, query);
}

const MERGE_BLOCK_GAP = 32;

/**
 * Batch-resolves citation sources for a set of hits by grouping hits per
 * `(bookId, chapterIndex)` and merging overlapping/nearby block ranges so
 * each chapter span only triggers a single IPC/DB read.
 */
export async function resolveCitationSources(
  hits: readonly RagSearchResult[],
  query = '',
): Promise<Array<RagSearchResult['source']>> {
  if (hits.length === 0) return [];
  const results = new Array<RagSearchResult['source']>(hits.length);

  type IndexedHit = { index: number; hit: RagSearchResult };
  const byChapter = new Map<string, IndexedHit[]>();
  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i]!;
    const key = `${hit.bookId}\0${hit.chapterIndex}`;
    const group = byChapter.get(key);
    if (group) group.push({ index: i, hit });
    else byChapter.set(key, [{ index: i, hit }]);
  }

  const native = isTauriApp();
  await Promise.all(
    Array.from(byChapter.values(), async (group) => {
      const { bookId, chapterIndex } = group[0]!.hit;
      if (!native) {
        const chapter = await getBookChapter(bookId, chapterIndex);
        for (const { index, hit } of group) {
          const texts = chapter?.blocks
            .slice(hit.blockStart, hit.blockEnd + 1)
            .map((block) => ('text' in block ? block.text : '')) ?? [];
          results[index] = locateRagSource(hit, texts, query);
        }
        return;
      }

      // Merge overlapping or nearby block ranges within the same chapter to avoid
      // duplicate `rag_source_texts` IPC calls without transferring huge unrelated spans.
      const sorted = [...group].sort((a, b) => a.hit.blockStart - b.hit.blockStart);
      const spans: Array<{ start: number; end: number; items: IndexedHit[] }> = [];
      for (const item of sorted) {
        const prev = spans[spans.length - 1];
        if (prev && item.hit.blockStart <= prev.end + MERGE_BLOCK_GAP) {
          prev.end = Math.max(prev.end, item.hit.blockEnd);
          prev.items.push(item);
        } else {
          spans.push({
            start: item.hit.blockStart,
            end: item.hit.blockEnd,
            items: [item],
          });
        }
      }

      await Promise.all(
        spans.map(async (span) => {
          const spanTexts = await invoke<string[]>('rag_source_texts', {
            bookId,
            chapterIndex,
            blockStart: span.start,
            blockEnd: span.end,
          });
          for (const { index, hit } of span.items) {
            const relStart = hit.blockStart - span.start;
            const relEnd = hit.blockEnd - span.start + 1;
            results[index] = locateRagSource(hit, spanTexts.slice(relStart, relEnd), query);
          }
        }),
      );
    }),
  );

  return results;
}

const inFlightEnsureIndexed = new Map<string, Promise<RagIndexStatsResult>>();

/**
 * Deduplicates concurrent lazy RAG index checks/builds (e.g. when primary and
 * cross-lingual alternate queries run in parallel) and returns the latest stats.
 */
async function ensureRagBooksIndexed(bookIds?: string[], signal?: AbortSignal): Promise<RagIndexStatsResult> {
  signal?.throwIfAborted();
  const normalizedIds = bookIds && bookIds.length > 0 ? Array.from(new Set(bookIds)).sort() : null;
  const scopeKey = normalizedIds ? normalizedIds.join('\0') : '*';

  let pending = inFlightEnsureIndexed.get('*') ?? inFlightEnsureIndexed.get(scopeKey);
  if (!pending) {
    pending = (async () => {
      const stats = await getRagIndexStats();
      if (stats.totalBooks > 0 && stats.indexedBooks < stats.totalBooks) {
        if (normalizedIds) {
          const wanted = new Set(normalizedIds);
          let indexedAny = false;
          for (const book of stats.books) {
            if (!book.indexed && wanted.has(book.bookId)) {
              await indexBookForRag(book.bookId);
              indexedAny = true;
            }
          }
          if (indexedAny) {
            return getRagIndexStats();
          }
        } else {
          return indexAllBooksForRag(true);
        }
      }
      return stats;
    })().finally(() => {
      if (inFlightEnsureIndexed.get(scopeKey) === pending) {
        inFlightEnsureIndexed.delete(scopeKey);
      }
    });
    inFlightEnsureIndexed.set(scopeKey, pending);
  }

  const resolvedStats = await pending;
  signal?.throwIfAborted();
  return resolvedStats;
}

function detectStoredLocalGgufModel(
  stats: RagIndexStatsResult | null | undefined,
  bookIds?: ReadonlyArray<string>,
): string | null {
  if (!stats || stats.totalVectors <= 0) return null;
  const scope = bookIds && bookIds.length > 0 ? new Set(bookIds) : null;
  const countsByModel = new Map<string, number>();
  for (const book of stats.books) {
    if (scope && !scope.has(book.bookId)) continue;
    if (book.vectorCount <= 0) continue;
    const model = book.embeddingModel?.trim();
    if (!model) continue;
    const lower = model.toLowerCase();
    if (lower.endsWith('.gguf') || lower === 'local-gguf') {
      countsByModel.set(model, (countsByModel.get(model) ?? 0) + book.vectorCount);
    }
  }
  let bestModel: string | null = null;
  let bestCount = 0;
  for (const [model, count] of countsByModel) {
    if (count > bestCount) {
      bestCount = count;
      bestModel = model;
    }
  }
  return bestModel;
}

/**
 * Browser/PWA Orama Hybrid RAG search (when running outside Tauri).
 * Uses the lazy-cached in-memory Orama BM25 (+ optional cosine vector RRF) index
 * and anchors every hit back to exact chapter quotes via `resolveCitationSources`.
 */
async function browserWebRagSearch(
  query: string,
  options?: {
    bookIds?: string[];
    topK?: number;
    aiSettings?: AiSettings;
    signal?: AbortSignal;
  },
): Promise<RagSearchResult[]> {
  options?.signal?.throwIfAborted();
  const topK = options?.topK ?? 6;
  const bookIds = options?.bookIds;

  let queryEmbedding: number[] | undefined;
  let embeddingModel: string | undefined;

  if (
    options?.aiSettings
    && isEmbeddingConfigured(options.aiSettings)
    && webRagIndex.hasStoredVectors(bookIds)
  ) {
    try {
      const embedded = await embedTextsWithSettings(options.aiSettings, [query], {
        signal: options.signal,
      });
      if (embedded.embeddings[0] && embedded.embeddings[0].length > 0) {
        queryEmbedding = embedded.embeddings[0];
        embeddingModel = embedded.modelName || (options.aiSettings.embeddingModel || '').trim() || undefined;
      }
    } catch {
      // Silently fall back to high-speed local Orama BM25 if vector endpoint is temporarily offline
    }
  }

  const hits = await webRagIndex.search({
    query,
    bookIds,
    topK,
    queryEmbedding,
    embeddingModel,
    signal: options?.signal,
  });
  options?.signal?.throwIfAborted();
  if (hits.length === 0) return [];

  const sources = await resolveCitationSources(hits, query);
  return hits.map((hit, idx) => {
    const source = sources[idx];
    return { ...hit, source, snippet: source?.quote ?? hit.snippet };
  });
}

/**
 * Executes Hybrid BM25 + Dense Vector RRF retrieval against the native SQLite RAG store,
 * or the Orama-backed in-memory Web RAG index outside Tauri.
 */
export async function hybridRagSearch(
  query: string,
  options?: {
    bookIds?: string[];
    topK?: number;
    aiSettings?: AiSettings;
    signal?: AbortSignal;
    localEmbedder?: LocalEmbedRunner;
  }
): Promise<RagSearchResult[]> {
  const clean = query.trim();
  if (!clean || options?.bookIds?.length === 0) return [];

  const topK = options?.topK ?? 6;
  const bookIds = options?.bookIds;

  if (!isTauriApp()) {
    return browserWebRagSearch(clean, {
      bookIds,
      topK,
      aiSettings: options?.aiSettings,
      signal: options?.signal,
    });
  }

  // Ensure books are indexed lazily, deduplicating concurrent checks across parallel queries.
  const indexStats = await ensureRagBooksIndexed(bookIds, options?.signal);

  let queryEmbedding: number[] | null = null;
  let embeddingModel: string | null = null;

  let embedSettings: AiSettings | null = null;
  if (options?.aiSettings && isEmbeddingConfigured(options.aiSettings)) {
    embedSettings = options.aiSettings;
  } else if (isLocalEmbedSupported()) {
    const storedGgufModel = detectStoredLocalGgufModel(indexStats, bookIds);
    if (storedGgufModel) {
      embedSettings = {
        ...(options?.aiSettings ?? DEFAULT_AI_SETTINGS),
        embeddingEnabled: true,
        embeddingPreset: 'local-gguf',
        embeddingModel: storedGgufModel,
      };
    }
  }

  if (embedSettings) {
    try {
      const embedded = await embedTextsWithSettings(embedSettings, [clean], {
        signal: options?.signal,
        localEmbedder: options?.localEmbedder,
      });
      if (embedded.embeddings[0] && embedded.embeddings[0].length > 0) {
        queryEmbedding = embedded.embeddings[0];
        embeddingModel =
          embedded.modelName
          || (embedSettings.embeddingModel || '').trim()
          || (embedSettings.embeddingPreset === 'local-gguf' ? 'local-gguf' : null);
      }
    } catch {
      // Silently fall back to high-speed local BM25 if vector endpoint/runtime is temporarily offline
    }
  }

  options?.signal?.throwIfAborted();
  const hits = await invoke<RagSearchResult[]>('rag_search', {
    query: clean,
    bookIds: bookIds && bookIds.length > 0 ? bookIds : null,
    topK,
    queryEmbedding,
    embeddingModel,
  });
  options?.signal?.throwIfAborted();
  const sources = await resolveCitationSources(hits, clean);
  return hits.map((hit, idx) => {
    const source = sources[idx];
    return { ...hit, source, snippet: source?.quote ?? hit.snippet };
  });
}

export interface WeightedRagResultSet {
  hits: ReadonlyArray<RagSearchResult>;
  weight?: number;
}

const CROSS_QUERY_RRF_K = 60;

function resolvedSourceKey(hit: RagSearchResult): string | null {
  if (!hit.source) return null;
  return `${hit.bookId}\0${hit.chapterIndex}\0${hit.source.blockIndex}\0${hit.source.startOffset}`;
}

function mergeMatchedTerms(
  primary: ReadonlyArray<string> | undefined,
  secondary: ReadonlyArray<string> | undefined,
  maxTerms = 10,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [primary, secondary]) {
    if (!list) continue;
    for (const term of list) {
      if (!term || seen.has(term)) continue;
      seen.add(term);
      out.push(term);
      if (out.length >= maxTerms) return out;
    }
  }
  return out;
}

function clampEvidenceScore(score: number | undefined): number {
  if (typeof score !== 'number' || !Number.isFinite(score) || score <= 0) return 0;
  return Math.min(0.99, score);
}

function shouldPreferIncomingHit(
  current: RagSearchResult,
  currentWeight: number,
  incoming: RagSearchResult,
  incomingWeight: number,
): boolean {
  const currentHasSource = Boolean(current.source?.quote);
  const incomingHasSource = Boolean(incoming.source?.quote);
  if (incomingHasSource !== currentHasSource) return incomingHasSource;

  const currentScore = clampEvidenceScore(current.score);
  const incomingScore = clampEvidenceScore(incoming.score);
  if (incomingScore !== currentScore) return incomingScore > currentScore;

  const currentBm25 = Number.isFinite(current.bm25Score) ? current.bm25Score : 0;
  const incomingBm25 = Number.isFinite(incoming.bm25Score) ? incoming.bm25Score : 0;
  if (incomingBm25 !== currentBm25) return incomingBm25 > currentBm25;

  return incomingWeight > currentWeight;
}

/**
 * Fuses multiple RAG result sets (e.g. primary + cross-lingual alternate queries)
 * via weighted Reciprocal Rank Fusion (`rrf_k = 60`, primary weight `1.0`, alternate
 * weight `0.75`), deduplicating by `chunkId`, resolved passage anchor, and overlapping
 * `(bookId, chapterIndex, [blockStart..blockEnd])` intervals.
 */
export function fuseRagResultSets(
  resultSets: ReadonlyArray<WeightedRagResultSet>,
  limit: number,
): RagSearchResult[] {
  if (limit <= 0 || resultSets.length === 0) return [];

  interface FusedEntry {
    hit: RagSearchResult;
    hitWeight: number;
    matchedTerms: string[];
    rrfScore: number;
    bestScore: number;
    seenInSets: Set<number>;
    firstSeenOrder: number;
  }

  const entries: FusedEntry[] = [];
  const byChunkId = new Map<string, number>();
  const bySourceLoc = new Map<string, number>();
  const byChapter = new Map<string, number[]>();
  let seenCounter = 0;

  for (let setIndex = 0; setIndex < resultSets.length; setIndex += 1) {
    const resultSet = resultSets[setIndex]!;
    const defaultWeight = setIndex === 0 ? 1.0 : 0.75;
    const rawWeight = resultSet.weight ?? defaultWeight;
    const weight = Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 0;
    if (weight <= 0 || resultSet.hits.length === 0) continue;

    for (let rank = 0; rank < resultSet.hits.length; rank += 1) {
      const hit = resultSet.hits[rank]!;
      const rrfContribution = weight / (CROSS_QUERY_RRF_K + rank + 1);
      const sourceKey = resolvedSourceKey(hit);
      const chapterKey = `${hit.bookId}\0${hit.chapterIndex}`;

      let existingIdx = byChunkId.get(hit.chunkId);
      if (existingIdx === undefined && sourceKey) {
        existingIdx = bySourceLoc.get(sourceKey);
      }
      if (existingIdx === undefined) {
        const chapterEntries = byChapter.get(chapterKey);
        if (chapterEntries) {
          for (const candidateIdx of chapterEntries) {
            const existingHit = entries[candidateIdx]!.hit;
            if (
              hit.blockStart <= existingHit.blockEnd
              && existingHit.blockStart <= hit.blockEnd
            ) {
              existingIdx = candidateIdx;
              break;
            }
          }
        }
      }

      const incomingScore = clampEvidenceScore(hit.score);
      if (existingIdx === undefined) {
        const idx = entries.length;
        entries.push({
          hit,
          hitWeight: weight,
          matchedTerms: mergeMatchedTerms(hit.matchedTerms, undefined),
          rrfScore: rrfContribution,
          bestScore: incomingScore,
          seenInSets: new Set([setIndex]),
          firstSeenOrder: seenCounter++,
        });
        byChunkId.set(hit.chunkId, idx);
        if (sourceKey) bySourceLoc.set(sourceKey, idx);
        const chapterList = byChapter.get(chapterKey);
        if (chapterList) chapterList.push(idx);
        else byChapter.set(chapterKey, [idx]);
      } else {
        const entry = entries[existingIdx]!;
        // Award each query result set at most one RRF contribution per fused passage
        // (from its best rank in that set) to prevent single-query overlap inflation.
        if (!entry.seenInSets.has(setIndex)) {
          entry.seenInSets.add(setIndex);
          entry.rrfScore += rrfContribution;
        }
        entry.bestScore = Math.max(entry.bestScore, incomingScore);
        if (shouldPreferIncomingHit(entry.hit, entry.hitWeight, hit, weight)) {
          entry.matchedTerms = mergeMatchedTerms(hit.matchedTerms, entry.matchedTerms);
          entry.hit = hit;
          entry.hitWeight = weight;
        } else {
          entry.matchedTerms = mergeMatchedTerms(entry.matchedTerms, hit.matchedTerms);
        }
        byChunkId.set(hit.chunkId, existingIdx);
        if (sourceKey) bySourceLoc.set(sourceKey, existingIdx);
      }
    }
  }

  entries.sort((a, b) => {
    if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
    if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
    return a.firstSeenOrder - b.firstSeenOrder;
  });

  return entries.slice(0, limit).map((entry) => {
    const consensusBonus = entry.seenInSets.size > 1
      ? Math.min(0.12, (entry.seenInSets.size - 1) * 0.06)
      : 0;
    const boundedScore = Math.round(Math.min(0.99, entry.bestScore + consensusBonus) * 100) / 100;
    const roundedRrf = Math.round(entry.rrfScore * 1_000_000) / 1_000_000;
    return Object.assign(
      {
        ...entry.hit,
        matchedTerms: entry.matchedTerms,
        score: boundedScore,
      },
      { rawRrfScore: roundedRrf },
    ) as RagSearchResult;
  });
}
