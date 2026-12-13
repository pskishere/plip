import { embeddingKey, isLocalEmbeddingAddress, serviceOrigin } from './modelSettings';
import { translate } from '../i18n';
import { invoke } from '@tauri-apps/api/core';
import type {
  AiSettings,
  RagIndexStats,
  RagSearchResult,
} from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { locateRagSource } from './ragEvidence';
import { getAllBooks, getAllChaptersForBook, getBookChapter } from '../storage/db';

interface RagChunkForEmbed {
  chunkId: string;
  text: string;
}

function isEmbeddingConfigured(aiSettings?: AiSettings): boolean {
  if (!aiSettings?.embeddingEnabled) return false;
  if (!aiSettings.embeddingPreset || aiSettings.embeddingPreset === 'none') return false;
  const base = (aiSettings.embeddingBaseUrl || '').trim();
  const model = (aiSettings.embeddingModel || '').trim();
  if (!serviceOrigin(base) || !model) return false;
  return Boolean(embeddingKey(aiSettings)) || isLocalEmbeddingAddress(base);
}

/**
 * Generates dense vectors through a compatible embeddings endpoint.
 */
async function fetchEmbeddings(
  aiSettings: AiSettings,
  inputs: string[],
  signal?: AbortSignal
): Promise<number[][]> {
  const [{ createEmbeddingModel }, { embed, embedMany }] = await Promise.all([
    import('./modelRuntime'),
    import('ai'),
  ]);
  signal?.throwIfAborted();
  const model = createEmbeddingModel(aiSettings);
  const cleaned = inputs.map((t) => t.slice(0, 1500));
  if (cleaned.length === 1) {
    const { embedding } = await embed({ model, value: cleaned[0], abortSignal: signal });
    return [embedding];
  }
  const { embeddings } = await embedMany({ model, values: cleaned, abortSignal: signal });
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
  onHits?: (hits: RagSearchResult[]) => void;
}) {
  return async (query: string): Promise<RagSearchResult[]> => {
    options?.signal?.throwIfAborted();
    const hits = await hybridRagSearch(query, {
      bookIds: options?.bookIds,
      topK: options?.topK ?? 6,
      aiSettings: options?.aiSettings,
      signal: options?.signal,
    });
    options?.onHits?.(hits);
    return hits;
  };
}

export async function indexBookForRag(bookId: string): Promise<number> {
  if (!isTauriApp()) return 0;
  return invoke<number>('rag_index_book', { bookId });
}

export async function indexAllBooksForRag(onlyMissing = true): Promise<RagIndexStats> {
  if (!isTauriApp()) {
    const books = await getAllBooks();
    return {
      totalBooks: books.length,
      indexedBooks: books.length,
      totalChunks: books.reduce((s, b) => s + Math.max(1, b.totalChapters * 4), 0),
      totalVectors: 0,
      books: books.map((b) => ({
        bookId: b.id,
        bookTitle: b.title,
        chunkCount: Math.max(1, b.totalChapters * 4),
        vectorCount: 0,
        embeddingModel: null,
        indexed: true,
        updatedAt: Date.now(),
      })),
    };
  }
  return invoke<RagIndexStats>('rag_index_all_books', { onlyMissing });
}

export async function getRagIndexStats(): Promise<RagIndexStats> {
  if (!isTauriApp()) {
    return indexAllBooksForRag(true);
  }
  return invoke<RagIndexStats>('rag_get_stats');
}

/**
 * Generates and persists dense vector embeddings in SQLite for un-embedded chunks.
 */
export async function buildVectorEmbeddingsForLibrary(params: {
  aiSettings: AiSettings;
  bookId?: string;
  onProgress?: (done: number, totalHint: number) => void;
  signal?: AbortSignal;
}): Promise<{ embeddedCount: number; stats: RagIndexStats }> {
  const { aiSettings, bookId, onProgress, signal } = params;
  if (!isTauriApp()) {
    throw new Error(translate("向量持久化存储需要在原生客户端中使用"));
  }
  if (!isEmbeddingConfigured(aiSettings)) {
    throw new Error(translate("请先开启并填写向量 Embedding 模型配置"));
  }

  // Ensure text chunks exist first
  if (bookId) {
    const statsBefore = await getRagIndexStats();
    const target = statsBefore.books.find((b) => b.bookId === bookId);
    if (!target || !target.indexed) {
      await indexBookForRag(bookId);
    }
  } else {
    await indexAllBooksForRag(true);
  }

  const embeddingModel = (aiSettings.embeddingModel || '').trim();
  const initialStats = await getRagIndexStats();
  const totalHint = bookId
    ? initialStats.books.find((b) => b.bookId === bookId)?.chunkCount ?? 0
    : initialStats.totalChunks;

  let embeddedCount = 0;
  const BATCH_SIZE = 16;

  while (true) {
    if (signal?.aborted) break;
    const pending = await invoke<RagChunkForEmbed[]>('rag_get_chunks_for_embedding', {
      bookId: bookId ?? null,
      embeddingModel,
      limit: BATCH_SIZE,
    });
    if (pending.length === 0) break;

    const vectors = await fetchEmbeddings(
      aiSettings,
      pending.map((p) => p.text),
      signal
    );

    const payload = pending
      .map((chunk, i) => ({
        chunkId: chunk.chunkId,
        embedding: vectors[i] ?? [],
      }))
      .filter((item) => item.embedding.length > 0);

    if (payload.length === 0) break;

    const saved = await invoke<number>('rag_save_embeddings', {
      embeddingModel,
      items: payload,
    });
    embeddedCount += saved;
    onProgress?.(embeddedCount, Math.max(totalHint, embeddedCount));

    if (pending.length < BATCH_SIZE) break;
  }

  const stats = await getRagIndexStats();
  return { embeddedCount, stats };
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

/**
 * Browser fallback lexical RAG search (when running Vite outside Tauri).
 */
async function browserFallbackRagSearch(
  query: string,
  bookIds?: string[],
  topK = 6
): Promise<RagSearchResult[]> {
  const books = (await getAllBooks()).filter(
    (b) => !bookIds || bookIds.includes(b.id)
  );
  const q = query.trim().toLowerCase();
  const terms = Array.from(
    new Set([
      ...(q.match(/[a-z0-9]{2,}/g) ?? []),
      ...(q.match(/[\u4e00-\u9fa5]{2}/g) ?? []),
      ...(q.length >= 2 ? [q] : []),
    ])
  );
  const scored: RagSearchResult[] = [];

  for (const b of books) {
    const chs = await getAllChaptersForBook(b.id);
    for (const ch of chs) {
      ch.blocks.forEach((blk, bIdx) => {
        if (!('text' in blk) || !blk.text.trim()) return;
        const lower = blk.text.toLowerCase();
        let score = 0;
        const matched: string[] = [];
        for (const t of terms) {
          if (lower.includes(t)) {
            score += t.length >= 3 ? 3 : 1.5;
            matched.push(t);
          }
        }
        if (score > 0) {
          scored.push({
            chunkId: `${b.id}_${ch.index}_${bIdx}`,
            bookId: b.id,
            bookTitle: b.title,
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            blockStart: bIdx,
            blockEnd: bIdx,
            content: blk.text,
            snippet: blk.text.slice(0, 170) + (blk.text.length > 170 ? '…' : ''),
            score,
            bm25Score: score,
            vectorScore: null,
            matchMode: 'bm25',
            matchedTerms: matched.slice(0, 6),
          });
        }
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const maxS = scored[0]?.score || 1;
  return scored.slice(0, topK).map(hit => {
    const source = locateRagSource(hit, [hit.content], query);
    return { ...hit, source, snippet: source?.quote ?? hit.snippet,
      score: Math.round(Math.min(0.99, (hit.score / maxS) * 0.95) * 100) / 100 };
  });
}

/**
 * Executes Hybrid BM25 + Dense Vector RRF retrieval against the native SQLite RAG store.
 */
async function hybridRagSearch(
  query: string,
  options?: {
    bookIds?: string[];
    topK?: number;
    aiSettings?: AiSettings;
    signal?: AbortSignal;
  }
): Promise<RagSearchResult[]> {
  const clean = query.trim();
  if (!clean || options?.bookIds?.length === 0) return [];

  const topK = options?.topK ?? 6;
  const bookIds = options?.bookIds;

  if (!isTauriApp()) {
    return browserFallbackRagSearch(clean, bookIds, topK);
  }

  // Ensure books are indexed lazily if the RAG table is empty
  const stats = await getRagIndexStats();
  if (stats.totalBooks > 0 && stats.indexedBooks < stats.totalBooks) {
    if (bookIds) {
      for (const book of stats.books) {
        if (!book.indexed && bookIds.includes(book.bookId)) await indexBookForRag(book.bookId);
      }
    } else {
      await indexAllBooksForRag(true);
    }
  }

  let queryEmbedding: number[] | null = null;
  let embeddingModel: string | null = null;

  if (options?.aiSettings && isEmbeddingConfigured(options.aiSettings)) {
    try {
      const vecs = await fetchEmbeddings(options.aiSettings, [clean], options.signal);
      if (vecs[0] && vecs[0].length > 0) {
        queryEmbedding = vecs[0];
        embeddingModel = (options.aiSettings.embeddingModel || '').trim();
      }
    } catch {
      // Silently fall back to high-speed local BM25 if vector endpoint is temporarily offline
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
  return Promise.all(hits.map(async hit => {
    const source = await resolveCitationSource(hit, clean);
    return { ...hit, source, snippet: source?.quote ?? hit.snippet };
  }));
}
