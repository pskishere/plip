import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVIDENCE_SNAPSHOT_VERSION,
  EvidenceStore,
  normalizeEvidenceUrl,
} from './evidenceStore.ts';
import {
  computeEvidenceContentHash,
  verifyQuoteInPassage,
} from './ragEvidence.ts';
import { fuseRagResultSets } from './ragService.ts';

function makeHit(overrides = {}) {
  return {
    chunkId: 'b1_0_0',
    bookId: 'b1',
    bookTitle: 'The Three-Body Problem',
    chapterIndex: 0,
    chapterTitle: 'Chapter 1: Silent Spring',
    blockStart: 0,
    blockEnd: 2,
    content: 'The universe is a dark forest. Every civilization is an armed hunter stalking through the trees.',
    snippet: 'The universe is a dark forest.',
    score: 0.82,
    bm25Score: 11.4,
    vectorScore: null,
    matchMode: 'bm25',
    matchedTerms: ['dark', 'forest'],
    source: {
      blockIndex: 1,
      startOffset: 0,
      quote: 'The universe is a dark forest.',
    },
    ...overrides,
  };
}

test('computeEvidenceContentHash produces deterministic 16-hex digests across inputs', () => {
  const h1 = computeEvidenceContentHash('The universe is a dark forest.');
  const h2 = computeEvidenceContentHash('The universe is a dark forest.');
  const h3 = computeEvidenceContentHash('The universe is a dark forest!');
  const hCjk1 = computeEvidenceContentHash('宇宙就是一座黑暗森林。');
  const hCjk2 = computeEvidenceContentHash('宇宙就是一座黑暗森森。');
  const hEmpty = computeEvidenceContentHash('');

  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.match(hCjk1, /^[0-9a-f]{16}$/);
  assert.match(hEmpty, /^[0-9a-f]{16}$/);
  assert.notEqual(h1, h3);
  assert.notEqual(hCjk1, hCjk2);
  assert.notEqual(h1, hEmpty);
});

test('verifyQuoteInPassage conservatively normalizes whitespace and smart quotes without accepting fabrications', () => {
  const passage = 'He whispered,\n  “Don’t answer!   Don’t answer!”\u00A0before cutting the transmission.';

  assert.equal(
    verifyQuoteInPassage(passage, 'He whispered, "Don\'t answer! Don\'t answer!"'),
    true,
  );
  assert.equal(
    verifyQuoteInPassage(passage, '“Don’t answer! Don’t answer!” before cutting the transmission.'),
    true,
  );
  // Altered words or fabricated text must be rejected.
  assert.equal(verifyQuoteInPassage(passage, 'Do answer! Do answer!'), false);
  assert.equal(verifyQuoteInPassage(passage, 'He shouted, "Don\'t answer!"'), false);
  assert.equal(verifyQuoteInPassage(passage, ''), false);
  assert.equal(verifyQuoteInPassage(passage, '   '), false);
  assert.equal(verifyQuoteInPassage('', 'Don\'t answer!'), false);
});

test('EvidenceStore deduplicates book hits by chunkId and resolved passage anchor, and merges web sources', () => {
  const store = new EvidenceStore();
  assert.equal(store.getRevision(), 0);

  // 1. Add primary book hit with Rust-supplied SHA-256 contentHash.
  const hit1 = Object.assign(makeHit({ chunkId: 'b1_0_0', score: 0.78 }), {
    contentHash: '0123456789abcdef',
  });
  const ref1 = store.addBookHit(hit1);
  assert.equal(ref1, 1);
  assert.equal(store.getBookCount(), 1);
  assert.equal(store.getByRef('book', 1)?.contentHash, '0123456789abcdef');

  // 2. Duplicate by exact chunkId returns same refIndex and merges extra terms + higher score.
  const ref1DupChunk = store.addBookHit(
    makeHit({
      chunkId: 'b1_0_0',
      score: 0.86,
      matchedTerms: ['forest', 'hunter'],
    }),
  );
  assert.equal(ref1DupChunk, 1);
  assert.equal(store.getBookCount(), 1);
  assert.equal(store.getByRef('book', 1)?.score, 0.86);
  assert.deepEqual(store.getByRef('book', 1)?.hit.matchedTerms, ['dark', 'forest', 'hunter']);

  // 3. Different chunkId pointing to the SAME resolved passage anchor deduplicates to ref 1.
  const ref1DupAnchor = store.addBookHit(
    makeHit({
      chunkId: 'b1_0_1_overlap',
      blockStart: 1,
      blockEnd: 3,
      matchedTerms: ['civilization'],
      source: {
        blockIndex: 1,
        startOffset: 0,
        quote: 'The universe is a dark forest.',
      },
    }),
  );
  assert.equal(ref1DupAnchor, 1);
  assert.equal(store.getBookCount(), 1);
  assert.deepEqual(
    store.getByRef('book', 1)?.hit.matchedTerms,
    ['dark', 'forest', 'hunter', 'civilization'],
  );

  // 4. Distinct passage gets refIndex 2 and computes fallback contentHash when absent.
  const ref2 = store.addBookHit(
    makeHit({
      chunkId: 'b2_3_0',
      bookId: 'b2',
      bookTitle: 'Dune',
      chapterIndex: 3,
      blockStart: 5,
      blockEnd: 7,
      content: 'Fear is the mind-killer. Fear is the little-death.',
      snippet: 'Fear is the mind-killer.',
      source: { blockIndex: 5, startOffset: 0, quote: 'Fear is the mind-killer.' },
    }),
  );
  assert.equal(ref2, 2);
  assert.equal(store.getBookCount(), 2);
  assert.equal(
    store.getByRef('book', 2)?.contentHash,
    computeEvidenceContentHash('Fear is the mind-killer. Fear is the little-death.'),
  );
  assert.equal(store.getById('book:2')?.kind, 'book');
  assert.equal(store.getBookHits().length, 2);

  // 5. Web sources deduplicate by normalized URL (case, trailing slash, fragment) and merge richer metadata.
  assert.equal(
    normalizeEvidenceUrl('HTTPS://Example.COM/Article/#section-2/'),
    'https://example.com/article',
  );
  const wRef1 = store.addWebSource({
    url: 'https://example.com/article/#top',
    title: 'Short',
    snippet: 'Brief preview.',
    engine: 'brave',
    fetched: false,
  });
  assert.equal(wRef1, 1);

  const wRef1Again = store.addWebSource({
    url: 'HTTPS://EXAMPLE.COM/article',
    title: 'Full Canonical Article Title',
    snippet: 'Much longer and richer extracted snippet from the fetched page.',
    siteName: 'Example News',
    publishedAt: '2026-05-01',
    fetched: true,
  });
  assert.equal(wRef1Again, 1);
  assert.equal(store.getWebCount(), 1);
  const webRec = store.getByRef('web', 1);
  assert.equal(webRec?.title, 'Full Canonical Article Title');
  assert.equal(webRec?.fetched, true);
  assert.equal(webRec?.siteName, 'Example News');
  assert.equal(webRec?.engine, 'brave');
  assert.equal(store.getById('web:1')?.kind, 'web');
  assert.equal(store.getWebSources()[0]?.fetched, true);

  // 6. Knowledge snippets deduplicate by idKey and retain richer content.
  const k1 = store.addKnowledgeSnippet({
    idKey: 'dict:dark-forest',
    providerId: 'plugin.dict',
    title: 'Dark Forest',
    content: 'Short def.',
    bookId: 'b1',
  });
  const k1Merged = store.addKnowledgeSnippet({
    idKey: 'dict:dark-forest',
    providerId: 'plugin.dict',
    title: 'Dark Forest',
    content: 'Expanded dictionary explanation of the Dark Forest hypothesis.',
    bookId: 'b1',
  });
  assert.equal(k1Merged.id, k1.id);
  assert.equal(store.getKnowledgeCount(), 1);
  assert.match(store.getById(k1.id)?.kind === 'knowledge' ? store.getById(k1.id).content : '', /Expanded/);
});

test('EvidenceStore verifies book ref scope, anchor integrity, and direct quotes', () => {
  const store = new EvidenceStore();
  store.addBookHit(
    makeHit({
      chunkId: 'ok_1',
      bookId: 'allowed-book',
      blockStart: 2,
      blockEnd: 4,
      content: '“Weakness and ignorance are not barriers to survival, but arrogance is.”',
      snippet: 'Weakness and ignorance are not barriers to survival',
      source: {
        blockIndex: 3,
        startOffset: 0,
        quote: 'Weakness and ignorance are not barriers to survival',
      },
    }),
  );
  store.addBookHit(
    makeHit({
      chunkId: 'bad_anchor',
      bookId: 'allowed-book',
      blockStart: 2,
      blockEnd: 4,
      content: 'Actual passage text in blocks 2..4.',
      source: {
        blockIndex: 9,
        startOffset: 0,
        quote: 'Actual passage text',
      },
    }),
  );
  store.addBookHit(
    makeHit({
      chunkId: 'bad_quote',
      bookId: 'allowed-book',
      blockStart: 5,
      blockEnd: 6,
      content: 'Original chapter paragraph about orbital mechanics.',
      source: {
        blockIndex: 5,
        startOffset: 0,
        quote: 'Completely fabricated quote not in passage',
      },
    }),
  );

  const allowed = new Set(['allowed-book']);
  const otherScope = new Set(['another-book']);

  assert.deepEqual(store.verifyBookRef(1, allowed), { valid: true });
  assert.deepEqual(store.verifyBookRef(1, otherScope), {
    valid: false,
    reason: 'book_out_of_scope',
  });
  assert.deepEqual(store.verifyBookRef(99, allowed), {
    valid: false,
    reason: 'ref_not_found',
  });
  assert.deepEqual(store.verifyBookRef(0, allowed), {
    valid: false,
    reason: 'ref_not_found',
  });
  assert.deepEqual(store.verifyBookRef(2, allowed), {
    valid: false,
    reason: 'anchor_out_of_range',
  });
  assert.deepEqual(store.verifyBookRef(3, allowed), {
    valid: false,
    reason: 'anchor_quote_mismatch',
  });

  // Direct quote verification with smart quotes & whitespace normalization.
  assert.equal(
    store.verifyDirectQuoteForRef(
      1,
      '"Weakness and ignorance are not barriers to survival,   but arrogance is."',
    ),
    true,
  );
  assert.equal(
    store.verifyDirectQuoteForRef(1, 'Arrogance is the only barrier to victory.'),
    false,
  );
  assert.equal(store.verifyDirectQuoteForRef(99, 'Weakness'), false);
});

test('toCompactSnapshot serializes compact versioned metadata and never leaks full passages or private text', () => {
  const store = new EvidenceStore();
  const secretPassage = 'TOP_SECRET_PRIVATE_DIARY_BODY_DO_NOT_LEAK_'.repeat(30);
  const publicPassage = 'PUBLIC_BOOK_LONG_PASSAGE_CONTENT_'.repeat(25);
  const privateNote = 'PRIVATE_USER_ANNOTATION_SENSITIVE_TEXT';

  store.addBookHit(
    makeHit({
      chunkId: 'pub_1',
      bookId: 'pub-book',
      bookTitle: 'Public Novel',
      chapterIndex: 2,
      blockStart: 10,
      blockEnd: 12,
      content: publicPassage,
      snippet: publicPassage.slice(0, 120),
      source: { blockIndex: 10, startOffset: 0, quote: publicPassage.slice(0, 60) },
    }),
  );
  store.addBookHit(
    makeHit({
      chunkId: 'priv_1',
      bookId: 'priv-book',
      bookTitle: 'Secret Personal Diary',
      chapterIndex: 0,
      blockStart: 0,
      blockEnd: 1,
      content: secretPassage,
      snippet: secretPassage.slice(0, 120),
      source: { blockIndex: 0, startOffset: 0, quote: secretPassage.slice(0, 60) },
    }),
  );
  store.addWebSource({
    url: 'https://example.org/docs#intro',
    title: 'Reference Guide',
    snippet: 'VERY_LONG_WEB_SNIPPET_SHOULD_NOT_BE_IN_COMPACT_SNAPSHOT',
    fetched: true,
  });
  store.addKnowledgeSnippet({
    idKey: 'note:1',
    providerId: 'builtin.notes',
    title: 'My Private Note',
    content: privateNote,
    bookId: 'priv-book',
  });

  const snapshot = store.toCompactSnapshot({ privateBookIds: new Set(['priv-book']) });
  const serialized = JSON.stringify(snapshot);

  assert.equal(snapshot.version, EVIDENCE_SNAPSHOT_VERSION);
  assert.equal(snapshot.revision, store.getRevision());
  assert.equal(snapshot.bookCount, 2);
  assert.equal(snapshot.webCount, 1);
  assert.equal(snapshot.knowledgeCount, 1);
  assert.equal(snapshot.entries.length, 4);

  // Verify compact metadata fields exist.
  const pubEntry = snapshot.entries[0];
  assert.equal(pubEntry.kind, 'book');
  assert.equal(pubEntry.refIndex, 1);
  assert.equal(pubEntry.bookId, 'pub-book');
  assert.equal(pubEntry.chapterIndex, 2);
  assert.equal(pubEntry.blockStart, 10);
  assert.equal(pubEntry.blockEnd, 12);
  assert.match(pubEntry.contentHash, /^[0-9a-f]{16}$/);
  assert.equal(pubEntry.title, 'Public Novel');

  // Private book title & knowledge title redacted when privateBookIds passed.
  const privEntry = snapshot.entries[1];
  assert.equal(privEntry.title, '[private]');
  const knowledgeEntry = snapshot.entries[3];
  assert.equal(knowledgeEntry.title, '[private]');

  // Snapshot MUST NEVER contain passages, snippets, quotes, or private text.
  assert.equal(serialized.includes('TOP_SECRET_PRIVATE_DIARY_BODY'), false);
  assert.equal(serialized.includes('PUBLIC_BOOK_LONG_PASSAGE_CONTENT'), false);
  assert.equal(serialized.includes('VERY_LONG_WEB_SNIPPET'), false);
  assert.equal(serialized.includes('PRIVATE_USER_ANNOTATION_SENSITIVE_TEXT'), false);
  assert.equal(serialized.includes('Secret Personal Diary'), false);
  assert.ok(serialized.length < 1200, `snapshot should stay compact, got ${serialized.length} bytes`);
});

test('fuseRagResultSets applies weighted RRF (1.0 / 0.75), deduplicates overlaps, and prefers resolved sources', () => {
  // Primary query (default weight 1.0) vs cross-lingual alternate query (default weight 0.75).
  const hitPrimaryOnly = makeHit({
    chunkId: 'p_only',
    bookId: 'b1',
    chapterIndex: 0,
    blockStart: 0,
    blockEnd: 1,
    score: 0.72,
    matchedTerms: ['黑暗森林'],
    source: { blockIndex: 0, startOffset: 0, quote: 'Primary passage.' },
  });
  const hitConsensusPrimary = makeHit({
    chunkId: 'shared_a',
    bookId: 'b1',
    chapterIndex: 1,
    blockStart: 2,
    blockEnd: 4,
    score: 0.76,
    matchedTerms: ['猜疑链'],
    source: undefined, // Missing resolved source in primary hit
  });
  // Overlapping chunk in alternate query for the SAME passage as shared_a, WITH resolved source!
  const hitConsensusAltOverlap = makeHit({
    chunkId: 'shared_a_neighbor',
    bookId: 'b1',
    chapterIndex: 1,
    blockStart: 4,
    blockEnd: 6,
    score: 0.74,
    matchedTerms: ['chain of suspicion'],
    source: { blockIndex: 4, startOffset: 10, quote: 'Chain of suspicion between civilizations.' },
  });
  const hitAltOnlyHighNaiveScore = makeHit({
    chunkId: 'alt_only',
    bookId: 'b1',
    chapterIndex: 2,
    blockStart: 0,
    blockEnd: 1,
    score: 0.91,
    matchedTerms: ['fermi'],
    source: { blockIndex: 0, startOffset: 0, quote: 'Alternate-only passage.' },
  });

  const fused = fuseRagResultSets(
    [
      { hits: [hitPrimaryOnly, hitConsensusPrimary] },
      { hits: [hitAltOnlyHighNaiveScore, hitConsensusAltOverlap] },
    ],
    5,
  );

  // Overlapping shared_a + shared_a_neighbor must merge into 1 entry -> total 3 unique hits.
  assert.equal(fused.length, 3);

  // 1. Consensus hit (rank 1 in primary @1.0 + rank 1 in alt @0.75) beats all single-query hits!
  assert.equal(fused[0].chapterIndex, 1);
  // Preferred the overlapping hit that had a resolved `source` and merged matchedTerms from both queries.
  assert.equal(fused[0].chunkId, 'shared_a_neighbor');
  assert.equal(fused[0].source?.quote, 'Chain of suspicion between civilizations.');
  assert.deepEqual(fused[0].matchedTerms.sort(), ['chain of suspicion', '猜疑链']);
  assert.ok(fused[0].score <= 0.99 && fused[0].score > 0.76, `expected bounded consensus score, got ${fused[0].score}`);

  // 2. Primary rank 0 (1.0 / 61 = 0.01639) beats alternate rank 0 (0.75 / 61 = 0.01230),
  // even though alternate had a higher standalone score (0.91 vs 0.72)!
  assert.equal(fused[1].chunkId, 'p_only');
  assert.equal(fused[2].chunkId, 'alt_only');
  assert.equal(fused[1].score, 0.72);
  assert.equal(fused[2].score, 0.91);

  // Verify single-query internal overlaps do NOT double-count RRF.
  const singleSetOverlap = fuseRagResultSets(
    [
      {
        hits: [
          makeHit({ chunkId: 'x1', chapterIndex: 0, blockStart: 0, blockEnd: 2, score: 0.60, matchedTerms: ['a'] }),
          makeHit({ chunkId: 'x2', chapterIndex: 0, blockStart: 2, blockEnd: 4, score: 0.58, matchedTerms: ['b'] }),
          makeHit({ chunkId: 'y1', chapterIndex: 1, blockStart: 0, blockEnd: 1, score: 0.60, matchedTerms: ['c'] }),
        ],
      },
    ],
    2,
  );
  assert.equal(singleSetOverlap.length, 2);
  assert.equal(singleSetOverlap[0].chunkId, 'x1');
  assert.deepEqual(singleSetOverlap[0].matchedTerms, ['a', 'b']);
  assert.equal(singleSetOverlap[0].rawRrfScore, Math.round((1 / 61) * 1_000_000) / 1_000_000);
  assert.equal(singleSetOverlap[1].chunkId, 'y1');

  // Edge cases: empty sets or limit <= 0.
  assert.deepEqual(fuseRagResultSets([], 5), []);
  assert.deepEqual(fuseRagResultSets([{ hits: [hitPrimaryOnly] }], 0), []);
});
