import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_AI_SETTINGS } from '../../types/book.ts';
import { embeddingKey } from '../../lib/ai/modelSettings.ts';
import {
  embedTextsWithSettings,
  fetchEmbeddings,
  hybridRagSearch,
  indexAllBookEmbeddings,
  indexBookEmbeddings,
  isEmbeddingConfigured,
} from './ragService.ts';
import { mockRuntime } from '../../lib/native/testRuntimeMock.mjs';

const DESKTOP_MAC_NAV = {
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
  maxTouchPoints: 0,
};

const IOS_NAV = {
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
  maxTouchPoints: 5,
};

const ANDROID_NAV = {
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)',
  maxTouchPoints: 5,
};

test('local-gguf preset validation requires no URL or API key on desktop Tauri, and returns false on Web/iOS/Android', (t) => {
  const localSettings = {
    ...DEFAULT_AI_SETTINGS,
    embeddingEnabled: true,
    embeddingPreset: 'local-gguf',
    embeddingBaseUrl: '',
    embeddingApiKey: '',
    embeddingModel: '',
  };

  // modelSettings.embeddingKey returns non-empty sentinel without requiring embeddingBaseUrl
  assert.equal(embeddingKey(localSettings), 'local-gguf');
  assert.equal(
    embeddingKey({ ...localSettings, embeddingApiKey: 'stale-cloud-key' }),
    'local-gguf',
  );

  // Web (no window / no Tauri) -> false
  mockRuntime(t, { windowValue: undefined, navigatorValue: DESKTOP_MAC_NAV });
  assert.equal(isEmbeddingConfigured(localSettings), false);

  Object.defineProperty(globalThis, 'window', {
    value: {},
    configurable: true,
    writable: true,
  });
  assert.equal(isEmbeddingConfigured(localSettings), false);

  // Desktop Tauri -> true without URL, API key, or explicit model name
  Object.defineProperty(globalThis, 'window', {
    value: { __TAURI_INTERNALS__: {} },
    configurable: true,
    writable: true,
  });
  assert.equal(isEmbeddingConfigured(localSettings), true);
  assert.equal(
    isEmbeddingConfigured({ ...localSettings, embeddingModel: 'bge-m3-Q4_K_M.gguf' }),
    true,
  );
  // Disabled -> false even on desktop Tauri
  assert.equal(
    isEmbeddingConfigured({ ...localSettings, embeddingEnabled: false }),
    false,
  );

  // iOS Tauri -> false
  Object.defineProperty(globalThis, 'navigator', {
    value: IOS_NAV,
    configurable: true,
    writable: true,
  });
  assert.equal(isEmbeddingConfigured(localSettings), false);

  // Android Tauri -> false
  Object.defineProperty(globalThis, 'navigator', {
    value: ANDROID_NAV,
    configurable: true,
    writable: true,
  });
  assert.equal(isEmbeddingConfigured(localSettings), false);

  // Remote OpenAI preset still validates URL + model + key as before
  assert.equal(
    isEmbeddingConfigured({
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'openai',
      embeddingBaseUrl: 'https://api.openai.com/v1',
      embeddingApiKey: 'sk-test',
      embeddingModel: 'text-embedding-3-small',
    }),
    true,
  );
  assert.equal(
    isEmbeddingConfigured({
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'openai',
      embeddingBaseUrl: '',
      embeddingApiKey: 'sk-test',
      embeddingModel: 'text-embedding-3-small',
    }),
    false,
  );
});

test('embedTextsWithSettings and fetchEmbeddings delegate local-gguf batches to localEmbedder with normalization and truncation', async () => {
  const calls = [];
  const localEmbedder = async (texts, options) => {
    calls.push({ texts: [...texts], options });
    return {
      modelName: options?.modelName ?? 'bge-m3-Q4_K_M.gguf',
      dimensions: 3,
      embeddings: texts.map((_, idx) => [idx + 1, 0.5, 0.25]),
    };
  };

  // Blank modelName and 'local-gguf' sentinel pass undefined so Rust auto-selects preferred GGUF
  const longText = 'x'.repeat(2000);
  const autoResult = await embedTextsWithSettings(
    {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'local-gguf',
      embeddingModel: '',
    },
    ['hello world', longText],
    { localEmbedder },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options?.modelName, undefined);
  assert.equal(calls[0].options?.normalize, true);
  assert.equal(calls[0].texts[0], 'hello world');
  assert.equal(calls[0].texts[1].length, 1500);
  assert.equal(autoResult.modelName, 'bge-m3-Q4_K_M.gguf');
  assert.deepEqual(autoResult.embeddings, [
    [1, 0.5, 0.25],
    [2, 0.5, 0.25],
  ]);

  // Explicit .gguf filename is forwarded cleanly through fetchEmbeddings
  const explicitVecs = await fetchEmbeddings(
    {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'local-gguf',
      embeddingModel: '  nomic-embed-text-v1.5.gguf  ',
    },
    ['quantum mechanics'],
    undefined,
    { localEmbedder },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options?.modelName, 'nomic-embed-text-v1.5.gguf');
  assert.deepEqual(explicitVecs, [[1, 0.5, 0.25]]);

  // Empty batch short-circuits without invoking embedder
  const emptyRes = await embedTextsWithSettings(
    {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'local-gguf',
      embeddingModel: 'bge-m3.gguf',
    },
    [],
    { localEmbedder },
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(emptyRes, { embeddings: [], modelName: 'bge-m3.gguf' });
});

test('indexBookEmbeddings batches chunks in groups of 16, persists via rag_save_embeddings, and reports progress', async () => {
  // Simulate 35 pending SQLite chunks for book-1
  const dbChunks = Array.from({ length: 35 }, (_, idx) => ({
    chunkId: `book-1_0_${idx}`,
    text: `Chapter 1\nParagraph content #${idx}`,
    embeddingModel: null,
    embedding: null,
  }));

  const embedBatchSizes = [];
  const savedPayloads = [];
  const progressEvents = [];

  const invokeOverride = async (cmd, args) => {
    if (cmd === 'rag_get_chunks_for_embedding') {
      assert.equal(args.bookId, 'book-1');
      const limit = args.limit ?? 64;
      return dbChunks
        .filter((c) => !c.embedding || c.embeddingModel !== args.embeddingModel)
        .slice(0, limit)
        .map((c) => ({ chunkId: c.chunkId, text: c.text }));
    }
    if (cmd === 'rag_save_embeddings') {
      savedPayloads.push({
        embeddingModel: args.embeddingModel,
        count: args.items.length,
        firstChunkId: args.items[0]?.chunkId,
      });
      let updated = 0;
      for (const item of args.items) {
        const row = dbChunks.find((c) => c.chunkId === item.chunkId);
        if (row && Array.isArray(item.embedding) && item.embedding.length > 0) {
          row.embedding = item.embedding;
          row.embeddingModel = args.embeddingModel;
          updated += 1;
        }
      }
      return updated;
    }
    throw new Error(`Unexpected IPC command: ${cmd}`);
  };

  const localEmbedder = async (texts, options) => {
    embedBatchSizes.push(texts.length);
    return {
      modelName: options?.modelName ?? 'bge-m3-Q4_K_M.gguf',
      dimensions: 4,
      embeddings: texts.map((_, idx) => [0.5, 0.5, 0.5, (idx + 1) / 100]),
    };
  };

  const statusStub = async () => ({
    supported: true,
    ready: true,
    runtimeReady: true,
    modelReady: true,
    running: false,
    runtimePath: '/usr/local/bin/llama-server',
    modelsDir: '/tmp/local-embed',
    activeModel: null,
    selectedModel: 'bge-m3-Q4_K_M.gguf',
    availableModels: ['bge-m3-Q4_K_M.gguf'],
    message: 'ready',
  });

  const result = await indexBookEmbeddings(
    'book-1',
    {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'local-gguf',
      embeddingModel: '',
    },
    {
      invokeOverride,
      localEmbedder,
      getLocalEmbedStatusOverride: statusStub,
      onProgress: (done, total) => progressEvents.push([done, total]),
    },
  );

  assert.deepEqual(embedBatchSizes, [16, 16, 3]);
  assert.equal(result.embeddedChunks, 35);
  assert.equal(result.modelName, 'bge-m3-Q4_K_M.gguf');
  assert.equal(savedPayloads.length, 3);
  assert.ok(savedPayloads.every((p) => p.embeddingModel === 'bge-m3-Q4_K_M.gguf'));
  assert.deepEqual(progressEvents, [
    [16, 35],
    [32, 35],
    [35, 35],
  ]);
  assert.ok(dbChunks.every((c) => c.embeddingModel === 'bge-m3-Q4_K_M.gguf' && c.embedding?.length === 4));
});

test('indexBookEmbeddings respects AbortSignal before start and mid-batch without writing aborted work', async () => {
  // 1. Pre-aborted signal fails immediately with zero IPC/embed calls
  let anyCall = false;
  const preAborted = new AbortController();
  preAborted.abort();

  await assert.rejects(
    () =>
      indexBookEmbeddings(
        'book-abort',
        {
          ...DEFAULT_AI_SETTINGS,
          embeddingEnabled: true,
          embeddingPreset: 'local-gguf',
          embeddingModel: 'bge-m3.gguf',
        },
        {
          signal: preAborted.signal,
          invokeOverride: async () => {
            anyCall = true;
            return [];
          },
          localEmbedder: async () => {
            anyCall = true;
            return { modelName: 'bge-m3.gguf', dimensions: 2, embeddings: [] };
          },
        },
      ),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(anyCall, false);

  // 2. Abort during second batch: first batch persisted, second batch not persisted, third batch never started
  const chunks = Array.from({ length: 12 }, (_, idx) => ({
    chunkId: `b_0_${idx}`,
    text: `Chunk ${idx}`,
    saved: false,
  }));
  const controller = new AbortController();
  let embedCalls = 0;
  let saveCalls = 0;

  await assert.rejects(
    () =>
      indexBookEmbeddings(
        'b',
        {
          ...DEFAULT_AI_SETTINGS,
          embeddingEnabled: true,
          embeddingPreset: 'local-gguf',
          embeddingModel: 'bge-m3.gguf',
        },
        {
          batchSize: 4,
          signal: controller.signal,
          invokeOverride: async (cmd, args) => {
            if (cmd === 'rag_get_chunks_for_embedding') {
              return chunks.filter((c) => !c.saved).map((c) => ({ chunkId: c.chunkId, text: c.text }));
            }
            if (cmd === 'rag_save_embeddings') {
              saveCalls += 1;
              for (const item of args.items) {
                const row = chunks.find((c) => c.chunkId === item.chunkId);
                if (row) row.saved = true;
              }
              return args.items.length;
            }
            throw new Error(`Unexpected command ${cmd}`);
          },
          localEmbedder: async (texts) => {
            embedCalls += 1;
            if (embedCalls === 2) {
              controller.abort();
            }
            return {
              modelName: 'bge-m3.gguf',
              dimensions: 2,
              embeddings: texts.map(() => [0.6, 0.8]),
            };
          },
        },
      ),
    (err) => err?.name === 'AbortError',
  );

  assert.equal(embedCalls, 2);
  assert.equal(saveCalls, 1, 'aborted second batch must not be written to SQLite');
  assert.equal(chunks.filter((c) => c.saved).length, 4);
});

test('indexAllBookEmbeddings embeds only passed visible bookIds sequentially with aggregate progress', async () => {
  const chunksByBook = {
    'pub-1': [
      { chunkId: 'pub-1_0_0', text: 'Alpha passage 1', saved: false },
      { chunkId: 'pub-1_0_1', text: 'Alpha passage 2', saved: false },
    ],
    'pub-2': [
      { chunkId: 'pub-2_0_0', text: 'Beta passage 1', saved: false },
    ],
    'priv-1': [
      { chunkId: 'priv-1_0_0', text: 'Private secret diary', saved: false },
    ],
  };

  const progressLog = [];
  const bookProgressLog = [];

  const result = await indexAllBookEmbeddings(
    ['pub-1', 'pub-2', 'pub-1'],
    {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'local-gguf',
      embeddingModel: 'bge-m3.gguf',
    },
    {
      batchSize: 2,
      onProgress: (done, total) => progressLog.push([done, total]),
      onBookProgress: (info) => bookProgressLog.push(info),
      invokeOverride: async (cmd, args) => {
        if (cmd === 'rag_get_stats') {
          return {
            totalBooks: 3,
            indexedBooks: 3,
            totalChunks: 4,
            totalVectors: 0,
            books: [
              { bookId: 'pub-1', bookTitle: 'Pub 1', chunkCount: 2, vectorCount: 0, embeddingModel: null, indexed: true },
              { bookId: 'pub-2', bookTitle: 'Pub 2', chunkCount: 1, vectorCount: 0, embeddingModel: null, indexed: true },
              { bookId: 'priv-1', bookTitle: 'Private', chunkCount: 1, vectorCount: 0, embeddingModel: null, indexed: true },
            ],
          };
        }
        if (cmd === 'rag_get_chunks_for_embedding') {
          const rows = chunksByBook[args.bookId] ?? [];
          return rows.filter((r) => !r.saved).map((r) => ({ chunkId: r.chunkId, text: r.text }));
        }
        if (cmd === 'rag_save_embeddings') {
          let count = 0;
          for (const item of args.items) {
            for (const rows of Object.values(chunksByBook)) {
              const found = rows.find((r) => r.chunkId === item.chunkId);
              if (found) {
                found.saved = true;
                count += 1;
              }
            }
          }
          return count;
        }
        throw new Error(`Unexpected command ${cmd}`);
      },
      localEmbedder: async (texts) => ({
        modelName: 'bge-m3.gguf',
        dimensions: 2,
        embeddings: texts.map(() => [0.8, 0.6]),
      }),
    },
  );

  assert.equal(result.processedBooks, 2);
  assert.equal(result.embeddedChunks, 3);
  assert.equal(result.modelName, 'bge-m3.gguf');
  assert.deepEqual(progressLog, [
    [0, 3],
    [2, 3],
    [3, 3],
  ]);
  assert.deepEqual(
    bookProgressLog.map((item) => [item.bookIndex, item.totalBooks, item.bookId, item.doneChunks]),
    [
      [0, 2, 'pub-1', 2],
      [1, 2, 'pub-2', 1],
    ],
  );
  // Private book was never passed and never touched
  assert.equal(chunksByBook['priv-1'][0].saved, false);
});

test('hybridRagSearch passes resolved local-gguf modelName to rag_search and auto-uses stored GGUF vectors on desktop', async (t) => {
  const searchCalls = [];

  mockRuntime(t, {
    windowValue: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd, args) => {
          if (cmd === 'rag_get_stats') {
            return {
              totalBooks: 1,
              indexedBooks: 1,
              totalChunks: 10,
              totalVectors: 10,
              books: [
                {
                  bookId: 'book-1',
                  bookTitle: 'Book One',
                  chunkCount: 10,
                  vectorCount: 10,
                  embeddingModel: 'bge-m3-Q4_K_M.gguf',
                  indexed: true,
                },
              ],
            };
          }
          if (cmd === 'rag_search') {
            searchCalls.push(args);
            return [
              {
                chunkId: 'book-1_0_0',
                bookId: 'book-1',
                bookTitle: 'Book One',
                chapterIndex: 0,
                chapterTitle: 'Chapter 1',
                blockStart: 0,
                blockEnd: 0,
                content: 'Cosmic deterrence theory.',
                snippet: 'Cosmic deterrence theory.',
                score: 0.91,
                bm25Score: 4.2,
                vectorScore: 0.88,
                matchMode: 'hybrid',
                matchedTerms: ['deterrence'],
              },
            ];
          }
          if (cmd === 'rag_source_texts') {
            return ['Cosmic deterrence theory.'];
          }
          throw new Error(`Unexpected Tauri command: ${cmd}`);
        },
      },
    },
    navigatorValue: DESKTOP_MAC_NAV,
  });

  // 1. Explicit local-gguf preset with blank modelName resolves actual modelName from embedder
  const hits1 = await hybridRagSearch('deterrence theory', {
    bookIds: ['book-1'],
    aiSettings: {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'local-gguf',
      embeddingModel: '',
    },
    localEmbedder: async () => ({
      modelName: 'bge-m3-Q4_K_M.gguf',
      dimensions: 3,
      embeddings: [[0.1, 0.2, 0.97]],
    }),
  });

  assert.equal(hits1.length, 1);
  assert.equal(searchCalls.length, 1);
  assert.deepEqual(searchCalls[0].queryEmbedding, [0.1, 0.2, 0.97]);
  assert.equal(searchCalls[0].embeddingModel, 'bge-m3-Q4_K_M.gguf');

  // 2. Auto-detect stored .gguf vectors even when aiSettings.embeddingEnabled is false
  const hits2 = await hybridRagSearch('deterrence theory', {
    bookIds: ['book-1'],
    aiSettings: {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: false,
      embeddingPreset: 'none',
    },
    localEmbedder: async (_texts, opts) => ({
      modelName: opts?.modelName ?? 'bge-m3-Q4_K_M.gguf',
      dimensions: 3,
      embeddings: [[0.3, 0.4, 0.86]],
    }),
  });

  assert.equal(hits2.length, 1);
  assert.equal(searchCalls.length, 2);
  assert.deepEqual(searchCalls[1].queryEmbedding, [0.3, 0.4, 0.86]);
  assert.equal(searchCalls[1].embeddingModel, 'bge-m3-Q4_K_M.gguf');

  // 3. Offline/failed local embedder degrades gracefully to pure BM25 (queryEmbedding: null)
  const hits3 = await hybridRagSearch('deterrence theory', {
    bookIds: ['book-1'],
    aiSettings: {
      ...DEFAULT_AI_SETTINGS,
      embeddingEnabled: true,
      embeddingPreset: 'local-gguf',
    },
    localEmbedder: async () => {
      throw new Error('llama-server unavailable');
    },
  });

  assert.equal(hits3.length, 1);
  assert.equal(searchCalls.length, 3);
  assert.equal(searchCalls[2].queryEmbedding, null);
  assert.equal(searchCalls[2].embeddingModel, null);
});
