import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWebRagChunksForChapter,
  createWebRagIndexManager,
  extractWebRagQueryTerms,
  tokenizeForOrama,
} from './webRagIndex.ts';
import { computeEvidenceContentHash, locateRagSource } from './ragEvidence.ts';
import {
  buildRealtimeRagStats,
  getRagBackendMode,
  isRealtimeRagFallback,
} from './ragService.ts';

function makeParagraph(text) {
  return { type: 'paragraph', text };
}

function makeHeading(text, level = 2) {
  return { type: 'heading', level, text };
}

test('tokenizeForOrama and extractWebRagQueryTerms handle Chinese, Japanese, English, and mixed text cleanly', () => {
  // 1. Chinese Han 2-grams + 3-grams, stopword filtering, and 1-char isolated fallback.
  const zhTokens = tokenizeForOrama('我们探讨黑暗森林法则与《道》').split(' ');
  assert.ok(zhTokens.includes('黑暗'));
  assert.ok(zhTokens.includes('森林'));
  assert.ok(zhTokens.includes('黑暗森'));
  assert.ok(zhTokens.includes('暗森林'));
  assert.ok(zhTokens.includes('森林法'));
  assert.ok(zhTokens.includes('道'), 'isolated 1-char Han run should fall back to 1-gram');
  assert.equal(zhTokens.includes('我们'), false, 'Chinese stopword should be filtered');

  // 2. Japanese Hiragana & Katakana 2-grams + contiguous runs, middle-dot split, particle skip.
  const jaTokens = tokenizeForOrama('量子コンピューターのアルゴリズム・設計について').split(' ');
  assert.ok(jaTokens.includes('量子'));
  assert.ok(jaTokens.includes('コン'));
  assert.ok(jaTokens.includes('コンピューター'));
  assert.ok(jaTokens.includes('アル'));
  assert.ok(jaTokens.includes('アルゴリズム'));
  assert.ok(jaTokens.includes('設計'));
  assert.equal(jaTokens.includes('の'), false, 'single-char Japanese particle should be skipped');
  assert.equal(jaTokens.includes('について'), false, 'Japanese grammatical stopword should be filtered');

  // 3. English lowercased ASCII >= 2 chars, stopword filtering, technical 2-char preservation, fullwidth fold.
  const enTokens = tokenizeForOrama('The Rust AI engine with ＡＩ v2.0 and ２０２６ benchmarks').split(' ');
  assert.ok(enTokens.includes('rust'));
  assert.ok(enTokens.includes('ai'));
  assert.ok(enTokens.includes('v2'));
  assert.ok(enTokens.includes('2026'));
  assert.ok(enTokens.includes('benchmarks'));
  assert.equal(enTokens.includes('the'), false);
  assert.equal(enTokens.includes('with'), false);
  assert.equal(enTokens.includes('and'), false);

  // 4. Query terms are deterministically ordered with longer concepts ahead of 2-grams.
  const q1 = extractWebRagQueryTerms('黑暗森林法则 relativistic civilization 黑暗森林');
  const q2 = extractWebRagQueryTerms('黑暗森林法则 relativistic civilization 黑暗森林');
  assert.deepEqual(q1, q2);
  assert.ok(q1.indexOf('relativistic') < q1.indexOf('黑暗森'));
  assert.ok(q1.indexOf('黑暗森') < q1.indexOf('黑暗'));
});

test('buildWebRagChunksForChapter groups blocks with overlap, splits giant paragraphs on sentences, and anchors locateRagSource', () => {
  // Multi-block grouping with heading boundary, non-text image block, and 1-block overlap.
  const p0 = 'A'.repeat(180) + ' first passage alpha.';
  const p1 = 'B'.repeat(180) + ' second passage beta.';
  const p2 = 'C'.repeat(180) + ' third passage gamma.';
  const h3 = 'Section Two Heading';
  const p4 = 'D'.repeat(200) + ' fourth passage delta.';
  const chapter = {
    index: 0,
    title: 'Chapter 1',
    blocks: [
      makeParagraph(p0),
      { type: 'image', src: 'img://figure-1.png', alt: 'Diagram' },
      makeParagraph(p1),
      makeParagraph(p2),
      makeHeading(h3),
      makeParagraph(p4),
    ],
  };

  const chunks = buildWebRagChunksForChapter('book-1', 'Test Book', chapter);
  assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`);
  assert.equal(chunks[0].blockStart, 0);
  assert.equal(chunks[0].blockEnd, 3);
  assert.equal(chunks[0].contentHash, computeEvidenceContentHash(chunks[0].content));
  assert.match(chunks[0].contentHash, /^[0-9a-f]{16}$/);

  // 1-block overlap: chunk 1 starts at the last text block of chunk 0 (blockIndex 3 = p2).
  assert.equal(chunks[1].blockStart, 3);
  assert.ok(chunks[1].content.includes('third passage gamma.'));

  // Heading starts a fresh chunk once MIN_CHUNK_CHARS is met.
  const headingChunk = chunks.find((c) => c.blockStart === 4);
  assert.ok(headingChunk, 'heading after sufficient accumulated text should begin a new chunk');
  assert.equal(headingChunk.blockEnd, 5);

  // Verify locateRagSource resolves exact source blockIndex/quote even across image gap.
  const textsForChunk0 = chapter.blocks
    .slice(chunks[0].blockStart, chunks[0].blockEnd + 1)
    .map((blk) => ('text' in blk ? blk.text : ''));
  const source = locateRagSource(
    {
      blockStart: chunks[0].blockStart,
      content: chunks[0].content,
      snippet: chunks[0].content.slice(0, 100),
      matchedTerms: ['beta'],
      matchMode: 'bm25',
    },
    textsForChunk0,
    'second passage beta',
  );
  assert.ok(source, 'locateRagSource should anchor multi-block chunk');
  assert.equal(source.blockIndex, 2);
  assert.ok(source.quote.includes('second passage beta'));

  // Giant paragraph (> 1360 chars) splits along sentence boundaries with overlap.
  const sentences = Array.from(
    { length: 65 },
    (_, idx) => `第${idx + 1}句讨论分布式共识与量子纠错编码的工程实践细节。`,
  ).join('');
  assert.ok(sentences.length > 1400);
  const giantChapter = {
    index: 1,
    title: 'Long Chapter',
    blocks: [makeParagraph(sentences)],
  };
  const splitChunks = buildWebRagChunksForChapter('book-1', 'Test Book', giantChapter);
  assert.ok(splitChunks.length >= 3, `expected >= 3 split chunks, got ${splitChunks.length}`);
  assert.ok(splitChunks[0].content.endsWith('。'), 'first split chunk should end on a sentence boundary');
  // Every split chunk stays anchorable against the original giant block.
  for (const ch of splitChunks) {
    assert.equal(ch.blockStart, 0);
    assert.equal(ch.blockEnd, 0);
    const anchored = locateRagSource(
      {
        blockStart: 0,
        content: ch.content,
        snippet: ch.content.slice(0, 80),
        matchedTerms: ['量子'],
        matchMode: 'bm25',
      },
      [sentences],
      '量子纠错',
    );
    assert.ok(anchored && anchored.quote.length > 0);
  }
});

test('Orama BM25 search accurately retrieves Chinese, Japanese, English, and mixed bilingual passages', async () => {
  const books = [
    { id: 'zh-book', title: '三体笔记', totalChapters: 1, totalChars: 1200, updatedAt: 100 },
    { id: 'ja-book', title: '量子アルゴリズム入門', totalChapters: 1, totalChars: 1200, updatedAt: 100 },
    { id: 'en-book', title: 'Science & Programming', totalChapters: 1, totalChars: 1200, updatedAt: 100 },
    { id: 'math-book', title: 'Abstract Algebra', totalChapters: 1, totalChars: 400, updatedAt: 100 },
  ];
  const chaptersByBook = {
    'zh-book': [
      {
        index: 0,
        title: '宇宙社会学',
        blocks: [
          makeParagraph('三体世界中的黑暗森林法则描述了宇宙文明之间的生存博弈与威慑机制。'),
          makeParagraph('这片古老的森林里栖息着许多珍稀鸟类与苔藓植物，适合徒步旅行。'),
        ],
      },
    ],
    'ja-book': [
      {
        index: 0,
        title: '第1章 基礎理論',
        blocks: [
          makeParagraph('量子コンピュータのアルゴリズムは重ね合わせと量子もつれを利用して高速に探索する。'),
          makeParagraph('美味しいコーヒーの焙煎方法とハンドドリップの温度管理について解説する。'),
        ],
      },
    ],
    'en-book': [
      {
        index: 0,
        title: 'Systems and Zoology',
        blocks: [
          makeParagraph('A stray cat slept peacefully on the warm windowsill while the cat purred softly.'),
          makeParagraph('Rust 内存安全通过 ownership 和 borrow checker 在编译期消除数据竞争。'),
        ],
      },
    ],
    'math-book': [
      {
        index: 0,
        title: 'Categories',
        blocks: [
          makeParagraph('Category theory defines categorical morphisms and abstract functors.'),
        ],
      },
    ],
  };

  const manager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async (bookId) => chaptersByBook[bookId] ?? [],
  });

  // 1. Chinese exact phrase + n-gram ranking.
  const zhHits = await manager.search({ query: '黑暗森林法则', topK: 5 });
  assert.ok(zhHits.length >= 1);
  assert.equal(zhHits[0].bookId, 'zh-book');
  assert.ok(zhHits[0].content.includes('黑暗森林法则'));
  assert.equal(zhHits[0].bm25Rank, 1);
  assert.equal(zhHits[0].matchMode, 'bm25');
  assert.ok((zhHits[0].rawRrfScore ?? 0) > 0);
  assert.match(zhHits[0].contentHash ?? '', /^[0-9a-f]{16}$/);

  // 2. Japanese Katakana + Kanji retrieval.
  const jaHits = await manager.search({ query: '量子コンピュータ アルゴリズム', topK: 5 });
  assert.equal(jaHits.length, 1);
  assert.equal(jaHits[0].bookId, 'ja-book');
  assert.ok(jaHits[0].content.includes('量子コンピュータのアルゴリズム'));

  const jaKanaOnly = await manager.search({ query: 'ハンドドリップ', topK: 5 });
  assert.equal(jaKanaOnly.length, 1);
  assert.equal(jaKanaOnly[0].bookId, 'ja-book');
  assert.ok(jaKanaOnly[0].content.includes('ハンドドリップ'));

  // 3. English ASCII whole-word boundary ("cat" matches "cat", never "Category" / "categorical").
  const catHits = await manager.search({ query: 'cat', topK: 5 });
  assert.equal(catHits.length, 1);
  assert.equal(catHits[0].bookId, 'en-book');
  assert.ok(catHits[0].content.includes('stray cat'));
  const mathFalsePos = await manager.search({ query: 'cat', bookIds: ['math-book'], topK: 5 });
  assert.deepEqual(mathFalsePos, [], 'ASCII whole-word matching must reject "category" for query "cat"');

  // 4. Mixed Chinese + English technical query.
  const mixedHits = await manager.search({ query: 'Rust 内存安全 ownership', topK: 5 });
  assert.equal(mixedHits.length, 1);
  assert.equal(mixedHits[0].bookId, 'en-book');
  assert.ok(mixedHits[0].content.includes('borrow checker'));
});

test('bookIds scoping and private-book exclusion are strictly enforced', async () => {
  let books = [
    { id: 'pub-1', title: 'Public Astronomy', isPrivate: false, updatedAt: 1 },
    { id: 'pub-2', title: 'Public Biology', isPrivate: false, updatedAt: 1 },
    { id: 'priv-1', title: 'Private Diary', isPrivate: true, updatedAt: 1 },
  ];
  const chapterLoadCalls = [];
  const chaptersByBook = {
    'pub-1': [{ index: 0, title: 'Stars', blocks: [makeParagraph('Nebula telemetry and starlight spectroscopy.')] }],
    'pub-2': [{ index: 0, title: 'Cells', blocks: [makeParagraph('Cellular telemetry and protein folding.')] }],
    'priv-1': [{ index: 0, title: 'Secret', blocks: [makeParagraph('Secret diary telemetry code alpha-99.')] }],
  };

  const manager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async (bookId) => {
      chapterLoadCalls.push(bookId);
      return chaptersByBook[bookId] ?? [];
    },
  });

  // 1. Default search excludes private books and NEVER loads private book chapters.
  const pubHits = await manager.search({ query: 'telemetry', topK: 6 });
  assert.deepEqual(pubHits.map((h) => h.bookId).sort(), ['pub-1', 'pub-2']);
  assert.equal(chapterLoadCalls.includes('priv-1'), false);

  // 2. Explicit bookIds restricts strictly to requested public book.
  const scopedHits = await manager.search({ query: 'telemetry', bookIds: ['pub-2'], topK: 6 });
  assert.deepEqual(scopedHits.map((h) => h.bookId), ['pub-2']);

  // 3. Empty bookIds returns empty immediately.
  assert.deepEqual(await manager.search({ query: 'telemetry', bookIds: [], topK: 6 }), []);

  // 4. Passing a private bookId WITHOUT allowPrivateBooks skips it cleanly.
  const deniedPrivate = await manager.search({ query: 'alpha', bookIds: ['priv-1'], topK: 6 });
  assert.deepEqual(deniedPrivate, []);
  assert.equal(chapterLoadCalls.includes('priv-1'), false);

  // 5. Explicit allowPrivateBooks: true searches private book without polluting public searches.
  const allowedPrivate = await manager.search({
    query: 'alpha',
    bookIds: ['priv-1'],
    allowPrivateBooks: true,
    topK: 6,
  });
  assert.equal(allowedPrivate.length, 1);
  assert.equal(allowedPrivate[0].bookId, 'priv-1');

  const subsequentPublic = await manager.search({ query: 'alpha', topK: 6 });
  assert.deepEqual(subsequentPublic, [], 'private book must never leak into subsequent public queries');

  // 6. Flipping a cached public book to private immediately evicts it from public results.
  books = books.map((b) => (b.id === 'pub-2' ? { ...b, isPrivate: true } : b));
  const afterPrivacyFlip = await manager.search({ query: 'telemetry', topK: 6 });
  assert.deepEqual(afterPrivacyFlip.map((h) => h.bookId), ['pub-1']);
});

test('incremental cache avoids redundant loadChapters calls and invalidates cleanly on update, deletion, or invalidateBook', async () => {
  let books = [
    { id: 'b1', title: 'Book One', updatedAt: 100, chapterCount: 1, wordCount: 500 },
    { id: 'b2', title: 'Book Two', updatedAt: 100, chapterCount: 1, wordCount: 500 },
  ];
  const chaptersByBook = {
    b1: [{ index: 0, title: 'Ch 1', blocks: [makeParagraph('Original orbital mechanics treatise.')] }],
    b2: [{ index: 0, title: 'Ch 1', blocks: [makeParagraph('Deep sea hydrothermal ecosystems.')] }],
  };
  const loadCounts = { b1: 0, b2: 0 };

  const manager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async (bookId) => {
      loadCounts[bookId] = (loadCounts[bookId] ?? 0) + 1;
      await Promise.resolve();
      return chaptersByBook[bookId] ?? [];
    },
  });

  // 1. Concurrent cold queries deduplicate in-flight loads -> each book loaded once.
  const [r1, r2] = await Promise.all([
    manager.search({ query: 'orbital mechanics', topK: 5 }),
    manager.search({ query: 'hydrothermal ecosystems', topK: 5 }),
  ]);
  assert.equal(r1[0]?.bookId, 'b1');
  assert.equal(r2[0]?.bookId, 'b2');
  assert.equal(loadCounts.b1, 1);
  assert.equal(loadCounts.b2, 1);

  // 2. Subsequent queries hit warm Orama cache -> zero additional loadChapters calls!
  const warmHits = await manager.search({ query: 'orbital', topK: 5 });
  assert.equal(warmHits.length, 1);
  assert.equal(loadCounts.b1, 1);
  assert.equal(loadCounts.b2, 1);

  // 3. Stats reflect cached chunks accurately.
  const stats = manager.getStats(books);
  assert.equal(stats.totalBooks, 2);
  assert.equal(stats.indexedBooks, 2);
  assert.equal(stats.totalChunks, 2);

  // 4. Updating b1 fingerprint reloads ONLY b1 (b2 stays cached!).
  books = [
    { id: 'b1', title: 'Book One Revised', updatedAt: 200, chapterCount: 1, wordCount: 540 },
    books[1],
  ];
  chaptersByBook.b1 = [
    { index: 0, title: 'Ch 1', blocks: [makeParagraph('Updated relativistic propulsion dynamics.')] },
  ];

  const afterUpdateOld = await manager.search({ query: 'orbital mechanics', topK: 5 });
  assert.deepEqual(afterUpdateOld, [], 'stale text from old book version must be purged');
  const afterUpdateNew = await manager.search({ query: 'relativistic propulsion', topK: 5 });
  assert.equal(afterUpdateNew.length, 1);
  assert.equal(afterUpdateNew[0].bookId, 'b1');
  assert.equal(loadCounts.b1, 2);
  assert.equal(loadCounts.b2, 1, 'unchanged sibling book must not be reloaded');

  // 5. Explicit invalidateBook reloads only the invalidated book.
  chaptersByBook.b2 = [
    { index: 0, title: 'Ch 1', blocks: [makeParagraph('Bioluminescent abyssal trenches.')] },
  ];
  manager.invalidateBook('b2');
  const afterInvalidate = await manager.search({ query: 'bioluminescent abyssal', topK: 5 });
  assert.equal(afterInvalidate.length, 1);
  assert.equal(afterInvalidate[0].bookId, 'b2');
  assert.equal(loadCounts.b1, 2);
  assert.equal(loadCounts.b2, 2);

  // 6. Removing a book evicts its chunks immediately.
  books = [books[0]];
  const afterDelete = await manager.search({ query: 'bioluminescent abyssal', topK: 5 });
  assert.deepEqual(afterDelete, []);

  // 7. indexAllBooks(onlyMissing=true) skips cached b1; clear() forces reload.
  await manager.indexAllBooks(true);
  assert.equal(loadCounts.b1, 2);
  manager.clear();
  assert.equal(manager.getStats(books).indexedBooks, 0);
  await manager.indexBook('b1');
  assert.equal(loadCounts.b1, 3);
});

test('overlapping chunks deduplicate and soft chapter diversity balances multi-chapter hits while backfilling single-chapter books', async () => {
  const books = [{ id: 'div-book', title: 'Quantum Monograph', updatedAt: 1 }];

  // Chapter 0 has multiple long paragraphs (producing overlapping + disjoint chunks),
  // Chapters 1 and 2 have 1 matching paragraph each.
  const pad = ' background narrative filler text '.repeat(12);
  const chaptersByBook = {
    'div-book': [
      {
        index: 0,
        title: 'Chapter 0',
        blocks: [
          makeParagraph(`quantum resonance quantum resonance quantum resonance. ${pad}`),
          makeParagraph(`quantum resonance entanglement deterrence note. ${pad}`),
          makeParagraph(`unrelated interlude about gardening and weather. ${pad}`),
          makeParagraph(`quantum resonance second distinct section. ${pad}`),
          makeParagraph(`unrelated interlude about cooking and music. ${pad}`),
          makeParagraph(`quantum resonance third distinct section. ${pad}`),
          makeParagraph(`unrelated interlude about painting and architecture. ${pad}`),
          makeParagraph(`quantum resonance fourth distinct section. ${pad}`),
        ],
      },
      {
        index: 1,
        title: 'Chapter 1',
        blocks: [makeParagraph(`A brief note on quantum effects in biology. ${pad}`)],
      },
      {
        index: 2,
        title: 'Chapter 2',
        blocks: [makeParagraph(`A brief note on acoustic resonance in shells. ${pad}`)],
      },
    ],
  };

  const manager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async () => chaptersByBook['div-book'],
  });

  const hits = await manager.search({ query: 'quantum resonance', topK: 4 });
  assert.equal(hits.length, 4);

  // Verify no two returned chunks in the same chapter have overlapping [blockStart..blockEnd].
  for (let i = 0; i < hits.length; i += 1) {
    for (let j = i + 1; j < hits.length; j += 1) {
      if (hits[i].bookId === hits[j].bookId && hits[i].chapterIndex === hits[j].chapterIndex) {
        const overlaps = hits[i].blockStart <= hits[j].blockEnd && hits[j].blockStart <= hits[i].blockEnd;
        assert.equal(overlaps, false, `returned hits must not overlap: ${hits[i].chunkId} vs ${hits[j].chunkId}`);
      }
    }
  }

  // With limit=4, perChapterCap = 2 -> Ch0 capped at 2 so Ch1 and Ch2 are included!
  const ch0Count = hits.filter((h) => h.chapterIndex === 0).length;
  const distinctChapters = new Set(hits.map((h) => h.chapterIndex));
  assert.equal(ch0Count, 2);
  assert.equal(distinctChapters.size, 3);

  // Single-chapter book: overflow must backfill so all 4 disjoint chunks are returned.
  const singleManager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async () => [chaptersByBook['div-book'][0]],
  });
  const singleHits = await singleManager.search({ query: 'quantum resonance', topK: 4 });
  assert.equal(singleHits.length, 4);
});

test('honest relevance calibration avoids inflating weak hits and optional vector hybrid RRF boosts semantic matches', async () => {
  const books = [{ id: 'cal-book', title: 'Physics Notes', updatedAt: 1 }];
  const chapters = [
    {
      index: 0,
      title: 'Weak Context',
      blocks: [
        makeParagraph('This unrelated note briefly mentions a paradox once in passing without any physics context.'),
      ],
    },
    {
      index: 1,
      title: 'Strong Exact',
      blocks: [
        makeParagraph('Quantum entanglement relativistic teleportation paradox is analyzed in full experimental detail.'),
      ],
    },
    {
      index: 2,
      title: 'Pure Semantic',
      blocks: [
        makeParagraph('Spooky action at a distance transfers state across spacelike separated laboratories.'),
      ],
    },
  ];

  const multiQuery = 'quantum entanglement relativistic teleportation paradox';

  // 1. Weak-only corpus: weak partial match must NOT be pinned to 0.95/0.96.
  const weakOnlyManager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async () => [chapters[0]],
  });
  const weakHits = await weakOnlyManager.search({ query: multiQuery, topK: 5 });
  assert.equal(weakHits.length, 1);
  assert.ok(
    weakHits[0].score > 0.05 && weakHits[0].score < 0.65,
    `weak partial hit must score honestly below 0.65, got ${weakHits[0].score}`,
  );

  // 2. Full corpus: strong exact hit significantly outscores weak partial hit.
  const hybridManager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async () => chapters,
  });
  const bm25Hits = await hybridManager.search({ query: multiQuery, topK: 5 });
  assert.equal(bm25Hits.length, 2);
  assert.equal(bm25Hits[0].chapterIndex, 1);
  assert.equal(bm25Hits[1].chapterIndex, 0);
  assert.ok(
    bm25Hits[0].score >= 0.78 && bm25Hits[0].score <= 0.99,
    `strong match should score high, got ${bm25Hits[0].score}`,
  );
  assert.ok(
    bm25Hits[0].score > bm25Hits[1].score + 0.30,
    `strong (${bm25Hits[0].score}) must clearly outscore weak (${bm25Hits[1].score})`,
  );

  // 3. Register embeddings and verify Hybrid RRF (k = 60) + vector-only recall + model filter.
  const weakChunkId = bm25Hits[1].chunkId;
  const strongChunkId = bm25Hits[0].chunkId;
  // Chapter 2 chunk id follows `${bookId}_${chapterIndex}_${seq}` -> `cal-book_2_2`.
  const semanticChunkId = 'cal-book_2_2';

  const saved = hybridManager.setChunkEmbeddings([
    { chunkId: strongChunkId, embedding: [0.95, 0.31, 0.0], embeddingModel: 'bge-m3' },
    { chunkId: semanticChunkId, embedding: [0.99, 0.14, 0.0], embeddingModel: 'bge-m3' },
    { chunkId: weakChunkId, embedding: [0.0, 0.0, 1.0], embeddingModel: 'bge-m3' },
  ]);
  assert.equal(saved, 3);
  assert.equal(hybridManager.hasStoredVectors(['cal-book']), true);

  const hybridHits = await hybridManager.search({
    query: multiQuery,
    queryEmbedding: [1.0, 0.0, 0.0],
    embeddingModel: 'bge-m3',
    topK: 5,
  });

  // Strong hit receives BOTH BM25 rank 1 + vector rank 2 -> hybrid mode & top RRF!
  const strongHybrid = hybridHits.find((h) => h.chunkId === strongChunkId);
  assert.ok(strongHybrid);
  assert.equal(strongHybrid.matchMode, 'hybrid');
  assert.equal(strongHybrid.bm25Rank, 1);
  assert.equal(strongHybrid.vectorRank, 2);
  assert.ok((strongHybrid.vectorScore ?? 0) > 0.9);
  assert.equal(strongHybrid.score >= bm25Hits[0].score, true);
  assert.equal(hybridHits[0].chunkId, strongChunkId);

  // Pure semantic chunk (zero lexical overlap!) is recalled via vector path!
  const semanticHit = hybridHits.find((h) => h.chunkId === semanticChunkId);
  assert.ok(semanticHit, 'vector search should recall semantically similar passage without keyword overlap');
  assert.equal(semanticHit.matchMode, 'vector');
  assert.equal(semanticHit.bm25Rank, null);
  assert.equal(semanticHit.vectorRank, 1);
  assert.ok((semanticHit.vectorScore ?? 0) > 0.95);

  // Exact RRF score verification on hybrid hit: 1/(60+1) + 1.15/(60+2).
  const expectedRrf = Math.round((1 / 61 + 1.15 / 62) * 1_000_000) / 1_000_000;
  assert.equal(strongHybrid.rawRrfScore, expectedRrf);

  // Model mismatch ignores incompatible embeddings and stays pure BM25.
  const wrongModelHits = await hybridManager.search({
    query: multiQuery,
    queryEmbedding: [1.0, 0.0, 0.0],
    embeddingModel: 'different-model',
    topK: 5,
  });
  assert.equal(wrongModelHits.every((h) => h.matchMode === 'bm25'), true);

  // Pure vector query (empty lexical query) works cleanly and ignores mismatched dimensions / NaN.
  hybridManager.setChunkEmbeddings([
    { chunkId: 'bad-dim', embedding: [1.0, 0.0] },
    { chunkId: 'bad-nan', embedding: [Number.NaN, 1.0, 0.0] },
  ]);
  const pureVecHits = await hybridManager.search({
    query: '',
    queryEmbedding: [1.0, 0.0, 0.0],
    embeddingModel: 'bge-m3',
    topK: 2,
  });
  assert.equal(pureVecHits.length, 2);
  assert.equal(pureVecHits[0].chunkId, semanticChunkId);
  assert.equal(pureVecHits[0].matchMode, 'vector');
  assert.ok(Number.isFinite(pureVecHits[0].score) && pureVecHits[0].score > 0);
});

test('zero-text books cache cleanly, AbortSignal cancels search, and loadChunkEmbeddings hydrates lazily', async () => {
  const books = [
    { id: 'comic-1', title: 'Silent Comic', updatedAt: 10 },
    { id: 'novel-1', title: 'Orbital Drift', updatedAt: 10 },
  ];
  const loadCounts = { 'comic-1': 0, 'novel-1': 0 };
  let embedLoads = 0;

  const manager = createWebRagIndexManager({
    loadBooks: async () => books,
    loadChapters: async (bookId) => {
      loadCounts[bookId] = (loadCounts[bookId] ?? 0) + 1;
      if (bookId === 'comic-1') {
        return [{ index: 0, title: 'Page 1', blocks: [{ type: 'image', src: 'p1.webp' }] }];
      }
      return [{ index: 0, title: 'Orbit', blocks: [makeParagraph('Lagrange point halo orbit stability.')] }];
    },
    loadChunkEmbeddings: async (_bookId, chunks) => {
      embedLoads += 1;
      return chunks.map((ch) => ({
        chunkId: ch.chunkId,
        embedding: [0.0, 1.0, 0.0],
        embeddingModel: 'local-mini',
      }));
    },
  });

  // Aborted signal rejects immediately without touching book loaders.
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => manager.search({ query: 'Lagrange', signal: aborted.signal }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(loadCounts['comic-1'], 0);
  assert.equal(loadCounts['novel-1'], 0);

  // First search caches both the zero-text comic and text novel (plus lazy embeddings).
  const hits1 = await manager.search({
    query: 'Lagrange',
    queryEmbedding: [0.0, 1.0, 0.0],
    embeddingModel: 'local-mini',
  });
  assert.equal(hits1.length, 1);
  assert.equal(hits1[0].matchMode, 'hybrid');
  assert.equal(loadCounts['comic-1'], 1);
  assert.equal(loadCounts['novel-1'], 1);
  assert.equal(embedLoads, 1);

  // Second search must NOT re-scan the zero-text comic or novel!
  const hits2 = await manager.search({ query: 'halo orbit' });
  assert.equal(hits2.length, 1);
  assert.equal(loadCounts['comic-1'], 1);
  assert.equal(loadCounts['novel-1'], 1);
  assert.equal(embedLoads, 1);
  assert.equal(manager.getStats(books).indexedBooks, 2);
});

test('ragService maintains realtime fallback stats outside native runtimes', () => {
  assert.equal(getRagBackendMode(), 'realtime');
  assert.equal(isRealtimeRagFallback(), true);

  const stats = buildRealtimeRagStats([
    { id: 'b1', title: 'Book One' },
    { id: 'b2', title: 'Book Two' },
  ]);
  assert.equal(stats.mode, 'realtime');
  assert.equal(stats.totalBooks, 2);
  assert.equal(stats.indexedBooks, 2);
  assert.equal(stats.totalChunks, 0);
  assert.equal(stats.totalVectors, 0);
  assert.equal(stats.books.length, 2);
  assert.equal(stats.books[0].indexed, true);
});
