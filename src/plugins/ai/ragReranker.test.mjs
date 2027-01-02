import test from 'node:test';
import assert from 'node:assert/strict';
import { rerankRagHits } from './ragReranker.ts';

function makeHit(overrides = {}) {
  const id = overrides.chunkId ?? `chunk-${Math.random().toString(36).slice(2, 8)}`;
  return {
    chunkId: id,
    bookId: 'book-1',
    bookTitle: 'Three-Body Problem',
    chapterIndex: 0,
    chapterTitle: 'Chapter 1: Opening',
    blockStart: 0,
    blockEnd: 2,
    content: 'Default placeholder passage text without special terms.',
    snippet: 'Default placeholder passage text.',
    source: { blockIndex: 0, startOffset: 0, quote: 'Default placeholder' },
    score: 0.65,
    bm25Score: 4.2,
    vectorScore: null,
    matchMode: 'bm25',
    matchedTerms: ['default'],
    contentHash: `hash-${id}`,
    rawRrfScore: 0.016,
    bm25Rank: 1,
    vectorRank: null,
    ...overrides,
  };
}

test('rerankRagHits prefers exact contiguous phrase over scattered or reversed words', () => {
  const scattered = makeHit({
    chunkId: 'c-scattered',
    chapterIndex: 0,
    score: 0.72,
    rawRrfScore: 0.0164,
    content:
      'At night the forest looked empty. ' +
      'Background observations filled several notebooks without conclusion. '.repeat(8) +
      'The corridor grew dark before anyone proposed a hypothesis.',
    snippet: 'At night the forest looked empty...',
  });
  const exact = makeHit({
    chunkId: 'c-exact',
    chapterIndex: 1,
    score: 0.66,
    rawRrfScore: 0.0158,
    content:
      'Luo Ji explains the dark forest hypothesis as a consequence of cosmic sociology and chains of suspicion.',
    snippet: 'Luo Ji explains the dark forest hypothesis as a consequence of cosmic sociology.',
  });

  const ranked = rerankRagHits('What is the "dark forest hypothesis"?', [scattered, exact], { topK: 2 });
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].chunkId, 'c-exact');
  assert.ok(ranked[0].score > ranked[1].score);
  assert.ok(ranked[0].score <= 0.99);
});

test('rerankRagHits ranks tight minimum-span term proximity above mentions scattered across 600+ chars', () => {
  const filler = 'Neutral transitional commentary describing ordinary daily routines in detail. '.repeat(9);
  assert.ok(filler.length > 600);

  const scattered = makeHit({
    chunkId: 'c-far',
    chapterIndex: 0,
    score: 0.68,
    rawRrfScore: 0.0162,
    content: `Sophon surveillance began immediately. ${filler} Later the Trisolaran fleet changed trajectory.`,
    snippet: 'Sophon surveillance began immediately.',
  });
  const tight = makeHit({
    chunkId: 'c-tight',
    chapterIndex: 1,
    score: 0.68,
    rawRrfScore: 0.0162,
    content: 'Observers noted that Sophon monitoring guided the Trisolaran fleet across every light-year.',
    snippet: 'Sophon monitoring guided the Trisolaran fleet.',
  });

  const ranked = rerankRagHits('Sophon Trisolaran fleet', [scattered, tight], { topK: 2 });
  assert.equal(ranked[0].chunkId, 'c-tight');
  assert.equal(ranked[1].chunkId, 'c-far');
  assert.ok(ranked[0].score > ranked[1].score);
});

test('rerankRagHits awards chapter and book title alignment bonus on comparable passages', () => {
  const neutralChapter = makeHit({
    chunkId: 'c-appendix',
    bookTitle: 'Collected Essays',
    chapterIndex: 8,
    chapterTitle: 'Appendix: Reference Notes',
    score: 0.64,
    rawRrfScore: 0.016,
    content: 'Signals transmitted from the mountain installation reached deep space in 1971.',
    snippet: 'Signals transmitted from the mountain installation reached deep space.',
  });
  const matchingChapter = makeHit({
    chunkId: 'c-red-coast',
    bookTitle: 'Three-Body Problem',
    chapterIndex: 2,
    chapterTitle: 'Chapter 3: Red Coast Base',
    score: 0.64,
    rawRrfScore: 0.016,
    content: 'Signals transmitted from the mountain installation reached deep space in 1971.',
    snippet: 'Signals transmitted from the mountain installation reached deep space.',
  });

  const ranked = rerankRagHits('Red Coast Base signals', [neutralChapter, matchingChapter], { topK: 2 });
  assert.equal(ranked[0].chunkId, 'c-red-coast');
  assert.ok(ranked[0].score >= ranked[1].score);
});

test('rerankRagHits enforces soft chapter diversity cap and backfills single-chapter books cleanly', () => {
  // Multi-chapter pool: 5 hits in Chapter 0, 2 hits in Chapter 1, 2 hits in Chapter 2.
  const multiHits = [
    makeHit({ chunkId: 'ch0-a', chapterIndex: 0, score: 0.88, rawRrfScore: 0.0165, content: 'dark forest axiom one' }),
    makeHit({ chunkId: 'ch0-b', chapterIndex: 0, score: 0.86, rawRrfScore: 0.0164, content: 'dark forest axiom two' }),
    makeHit({ chunkId: 'ch0-c', chapterIndex: 0, score: 0.85, rawRrfScore: 0.0163, content: 'dark forest axiom three' }),
    makeHit({ chunkId: 'ch0-d', chapterIndex: 0, score: 0.84, rawRrfScore: 0.0162, content: 'dark forest axiom four' }),
    makeHit({ chunkId: 'ch1-a', chapterIndex: 1, score: 0.80, rawRrfScore: 0.0155, content: 'dark forest deterrence' }),
    makeHit({ chunkId: 'ch2-a', chapterIndex: 2, score: 0.78, rawRrfScore: 0.0152, content: 'dark forest broadcast' }),
  ];

  // With topK = 4, default maxPerChapter = max(2, ceil(4/2)) = 2.
  const diverse = rerankRagHits('dark forest', multiHits, { topK: 4 });
  assert.equal(diverse.length, 4);
  const ch0Count = diverse.filter((h) => h.chapterIndex === 0).length;
  assert.equal(ch0Count, 2);
  assert.ok(diverse.some((h) => h.chapterIndex === 1));
  assert.ok(diverse.some((h) => h.chapterIndex === 2));

  // Explicit maxPerChapter = 1 selects top hit from each distinct chapter first, then backfills.
  const strictDiverse = rerankRagHits('dark forest', multiHits, { topK: 4, maxPerChapter: 1 });
  assert.equal(strictDiverse.length, 4);
  assert.deepEqual(
    strictDiverse.slice(0, 3).map((h) => h.chapterIndex),
    [0, 1, 2],
  );
  // 4th slot backfilled from overflow (ch0-b).
  assert.equal(strictDiverse[3].chunkId, 'ch0-b');

  // Single-chapter book: overflow backfill ensures topK = 5 still returns all 5 hits.
  const singleChapterHits = Array.from({ length: 6 }, (_, i) =>
    makeHit({
      chunkId: `single-${i}`,
      chapterIndex: 0,
      score: 0.8 - i * 0.05,
      rawRrfScore: 0.016 - i * 0.001,
      content: `dark forest passage number ${i}`,
    }),
  );
  const singleResult = rerankRagHits('dark forest', singleChapterHits, { topK: 5 });
  assert.equal(singleResult.length, 5);
  assert.deepEqual(
    singleResult.map((h) => h.chunkId),
    ['single-0', 'single-1', 'single-2', 'single-3', 'single-4'],
  );
});

test('rerankRagHits handles Chinese, Japanese, and mixed CJK/EN queries plus queryHints accurately', () => {
  // 1. Japanese Kanji + Katakana + Hiragana particle query
  const jaNoise = makeHit({
    chunkId: 'ja-far',
    chapterIndex: 0,
    score: 0.65,
    rawRrfScore: 0.016,
    content: '量子の性質は古くから研究されてきた。' + '一般的な説明が長く続く段落である。'.repeat(24) + '通信エラーが起きた。',
    snippet: '量子の性質は古くから研究されてきた。',
  });
  const jaExact = makeHit({
    chunkId: 'ja-exact',
    chapterIndex: 1,
    score: 0.63,
    rawRrfScore: 0.0156,
    content: '量子コンピュータのエラー訂正は表面符号を用いて論理量子ビットを保護する。',
    snippet: '量子コンピュータのエラー訂正は表面符号を用いて保護する。',
  });
  const jaRanked = rerankRagHits('量子コンピュータのエラー訂正', [jaNoise, jaExact], { topK: 2 });
  assert.equal(jaRanked[0].chunkId, 'ja-exact');

  // 2. Mixed English + Chinese technical query
  const mixedWeak = makeHit({
    chunkId: 'mix-weak',
    chapterIndex: 0,
    score: 0.70,
    rawRrfScore: 0.016,
    content: 'Transformer 架构在自然语言处理中应用广泛。' + '其他工程实现细节略去不表。'.repeat(28) + '注意不要忽略词表大小。',
    snippet: 'Transformer 架构在自然语言处理中应用广泛。',
  });
  const mixedStrong = makeHit({
    chunkId: 'mix-strong',
    chapterIndex: 1,
    score: 0.66,
    rawRrfScore: 0.0158,
    content: 'Transformer 的核心在于多头注意力机制（self-attention），能够并行捕捉长距离依赖。',
    snippet: 'Transformer 的核心在于多头注意力机制（self-attention）。',
  });
  const mixedRanked = rerankRagHits('Transformer 注意力机制 self-attention', [mixedWeak, mixedStrong], { topK: 2 });
  assert.equal(mixedRanked[0].chunkId, 'mix-strong');

  // 3. Cross-lingual queryHints: Chinese question + English alternate_query over English passages
  const enMiss = makeHit({
    chunkId: 'en-miss',
    chapterIndex: 0,
    score: 0.62,
    rawRrfScore: 0.016,
    content: 'General remarks about astronomical observatories in northern China.',
    snippet: 'General remarks about astronomical observatories.',
  });
  const enHintMatch = makeHit({
    chunkId: 'en-hint',
    chapterIndex: 1,
    score: 0.62,
    rawRrfScore: 0.016,
    content: 'The chain of suspicion makes communication across interstellar distances perilous.',
    snippet: 'The chain of suspicion makes communication perilous.',
  });
  const crossRanked = rerankRagHits('猜疑链的含义', [enMiss, enHintMatch], {
    topK: 2,
    queryHints: ['chain of suspicion'],
  });
  assert.equal(crossRanked[0].chunkId, 'en-hint');
});

test('rerankRagHits keeps scores honestly bounded in 0.01..0.99, preserves all metadata, and runs fast on 30 candidates', () => {
  const weakHit = makeHit({
    chunkId: 'weak-1',
    score: 0.14,
    bm25Score: 0.8,
    rawRrfScore: 0.012,
    content: 'A passing unrelated paragraph mentioning almost nothing from the query.',
    snippet: 'A passing unrelated paragraph.',
  });
  const superStrongHit = makeHit({
    chunkId: 'strong-1',
    chapterIndex: 3,
    chapterTitle: 'Dark Forest Deterrence',
    score: 0.99,
    bm25Score: 18.5,
    vectorScore: 0.94,
    matchMode: 'hybrid',
    rawRrfScore: 0.032,
    bm25Rank: 1,
    vectorRank: 1,
    contentHash: 'deadbeef01234567',
    matchedTerms: ['dark', 'forest', 'deterrence'],
    source: { blockIndex: 4, startOffset: 12, quote: 'Dark Forest Deterrence' },
    content: 'Dark Forest Deterrence prevents Trisolaris from launching a droplet strike.',
    snippet: 'Dark Forest Deterrence prevents Trisolaris from launching a strike.',
  });

  const input = [weakHit, superStrongHit];
  const inputSnapshot = JSON.stringify(input);
  const ranked = rerankRagHits('Dark Forest Deterrence', input, { topK: 2 });

  // Original input array & items must not be mutated.
  assert.equal(JSON.stringify(input), inputSnapshot);

  // Honest score bounds: strong stays <= 0.99, weak stays weak (not inflated!).
  assert.equal(ranked[0].chunkId, 'strong-1');
  assert.ok(ranked[0].score >= 0.01 && ranked[0].score <= 0.99);
  assert.ok(ranked[1].score >= 0.01 && ranked[1].score <= 0.25, `weak hit score should not inflate, got ${ranked[1].score}`);

  // All original fields preserved intact.
  assert.equal(ranked[0].contentHash, 'deadbeef01234567');
  assert.equal(ranked[0].bm25Rank, 1);
  assert.equal(ranked[0].vectorRank, 1);
  assert.equal(ranked[0].rawRrfScore, 0.032);
  assert.deepEqual(ranked[0].matchedTerms, ['dark', 'forest', 'deterrence']);
  assert.deepEqual(ranked[0].source, { blockIndex: 4, startOffset: 12, quote: 'Dark Forest Deterrence' });

  // Empty / edge cases.
  assert.deepEqual(rerankRagHits('query', []), []);
  assert.deepEqual(rerankRagHits('query', input, { topK: 0 }), []);
  const emptyQueryRes = rerankRagHits('', input, { topK: 2 });
  assert.equal(emptyQueryRes.length, 2);
  assert.ok(emptyQueryRes.every((h) => h.score >= 0.01 && h.score <= 0.99));

  // Performance budget: 30 candidates reranked in well under 20ms (typically <2ms).
  const thirtyCandidates = Array.from({ length: 30 }, (_, i) =>
    makeHit({
      chunkId: `perf-${i}`,
      chapterIndex: i % 10,
      chapterTitle: `Chapter ${i + 1}: Section ${i % 5}`,
      score: 0.4 + (i % 6) * 0.08,
      rawRrfScore: 0.01 + (i % 6) * 0.002,
      content: `Passage ${i} explores dark forest cosmology, chains of suspicion, and technological explosion across ${'long narrative context '.repeat(18)}`,
      snippet: `Passage ${i} explores dark forest cosmology.`,
    }),
  );
  const t0 = performance.now();
  const perfOut = rerankRagHits('dark forest technological explosion', thirtyCandidates, {
    topK: 6,
    queryHints: ['黑暗森林 技术爆炸'],
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(perfOut.length, 6);
  assert.ok(elapsedMs < 25, `expected fast rerank on 30 candidates, took ${elapsedMs.toFixed(2)}ms`);
});
