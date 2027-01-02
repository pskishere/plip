import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeAgentTools,
} from '../../../core/plugins/agentTools.ts';
import {
  queryKnowledgeProviders,
  registerKnowledgeProvider,
} from '../../../core/plugins/hostSlots.ts';
import {
  WIKI_BOOST_FACTOR,
  WIKI_PAGE_KINDS,
  WIKI_STORAGE_KEY,
} from './types.ts';
import {
  LibraryWikiStore,
  createInMemoryWikiStorageAdapter,
  extractWikiLinks,
  normalizeWikiSlug,
} from './wikiStore.ts';
import {
  DEFAULT_CITATION_BATCH_CHAR_LIMIT,
  buildCandidateSlugPrompt,
  buildChunkCitationPrompt,
  buildLongBookSummaryPrompts,
  buildTaxonomyPlanPrompt,
  createChunkHandleTable,
  ingestBookIntoWiki,
  parseWikiJsonResponse,
  partitionHandledChunksForCitation,
} from './wikiIngest.ts';
import {
  LIBRARY_WIKI_PROVIDER_ID,
  LIBRARY_WIKI_PROVIDER_PRIORITY,
  LIBRARY_WIKI_TOOL_PROVIDER_ID,
  createLibraryWikiAgentToolContributions,
  createLibraryWikiKnowledgeProvider,
  createLibraryWikiToolProvider,
} from './wikiTools.ts';

function makeBook(overrides = {}) {
  return {
    id: 'book-pub-1',
    title: 'Meditations',
    author: 'Marcus Aurelius',
    format: 'epub',
    fileName: 'meditations.epub',
    fileSize: 2048,
    coverTheme: 'sepia',
    totalChapters: 12,
    totalChars: 60000,
    toc: [],
    group: '',
    isPrivate: false,
    addedAt: 1_700_000_000_000,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 10 },
    readingSeconds: 1200,
    finished: false,
    ...overrides,
  };
}

function makeToolHost(overrides = {}) {
  const recordedActions = [];
  const visibleBooks = overrides.visibleBooks ?? [makeBook()];
  const resolveBook =
    overrides.resolveBook
    ?? ((bookIdOrQuery) => {
      const q = bookIdOrQuery?.trim().toLowerCase();
      if (!q) return visibleBooks[0];
      return visibleBooks.find(
        (b) =>
          b.id === bookIdOrQuery
          || b.title.toLowerCase() === q
          || b.title.toLowerCase().includes(q),
      );
    });

  const host = {
    visibleBooks,
    visibleNotes: [],
    resolveBook,
    getBookChapter: async () => undefined,
    saveAnnotation: async () => {},
    onAnnotationsMutated: async () => {},
    recordAction: (summary) => recordedActions.push(summary),
    createTool: (fn, spec) => ({
      name: spec.name,
      description: spec.description,
      schema: spec.schema,
      execute: async (rawArgs) => {
        const parsed = spec.schema.parse(rawArgs);
        return fn(parsed);
      },
    }),
    ...overrides,
  };

  return { host, recordedActions };
}

test('normalizeWikiSlug enforces kind prefixes and Unicode/CJK-safe hyphenation', () => {
  assert.deepEqual(WIKI_PAGE_KINDS, ['summary', 'entity', 'concept', 'theme']);
  assert.equal(WIKI_BOOST_FACTOR, 1.3);

  assert.equal(normalizeWikiSlug('Marcus Aurelius', 'entity'), 'entity/marcus-aurelius');
  assert.equal(normalizeWikiSlug('entity/Marcus Aurelius (Emperor)'), 'entity/marcus-aurelius-emperor');
  assert.equal(normalizeWikiSlug('Entity / Marcus Aurelius#biography'), 'entity/marcus-aurelius');
  assert.equal(normalizeWikiSlug('Dichotomy of Control', 'concept'), 'concept/dichotomy-of-control');
  assert.equal(normalizeWikiSlug('summary/《沉思录》核心摘要'), 'summary/沉思录-核心摘要');
  assert.equal(normalizeWikiSlug('第一性原理 (First Principles)', 'concept'), 'concept/第一性原理-first-principles');
  assert.equal(normalizeWikiSlug('theme/もののあわれ・無常'), 'theme/もののあわれ-無常');
  // Explicit kind overrides mismatched prefix.
  assert.equal(normalizeWikiSlug('entity/stoicism', 'theme'), 'theme/stoicism');
  // Missing kind defaults to concept/.
  assert.equal(normalizeWikiSlug('Amor Fati'), 'concept/amor-fati');
  // Neutralizes path traversal / punctuation-only inputs.
  assert.equal(normalizeWikiSlug('entity/../../etc/passwd'), 'entity/etc-passwd');
  assert.equal(normalizeWikiSlug('   ///   '), '');
});

test('extractWikiLinks parses [[slug|label]] and [[slug]] while ignoring fenced and inline code blocks', () => {
  const markdown = [
    'Stoicism was shaped by [[entity/Marcus Aurelius|Marcus]] and [[concept/dichotomy-of-control]].',
    'Inline code like `[[entity/ignored-inline|Nope]]` and ``[[theme/ignored-double]]`` must be skipped.',
    '```markdown',
    'Inside backtick fence: [[entity/ignored-fenced]] and [[summary/not-a-link|Label]]',
    '```',
    '~~~',
    'Inside tilde fence: [[concept/ignored-tilde]]',
    '~~~',
    'Re-referencing [[entity/marcus-aurelius]] deduplicates cleanly, and [[theme/三体文明|Trisolaris]] works with CJK.',
  ].join('\n');

  const links = extractWikiLinks(markdown);
  assert.deepEqual(links, [
    { slug: 'entity/marcus-aurelius', label: 'Marcus' },
    { slug: 'concept/dichotomy-of-control' },
    { slug: 'theme/三体文明', label: 'Trisolaris' },
  ]);
});

test('LibraryWikiStore supports upsert, Slug Continuity, revision snapshots, replaceTextInPage, rollback, and backlinks', () => {
  let now = 1_700_000_000_000;
  const storage = createInMemoryWikiStorageAdapter();
  const store = new LibraryWikiStore({
    storage,
    maxRevisionsPerPage: 3,
    now: () => now,
  });

  // 1. Create concept page.
  const c1 = store.upsertPage({
    slug: 'concept/dichotomy-of-control',
    kind: 'concept',
    title: 'Dichotomy of Control',
    summary: 'Separating what is up to us from external circumstances.',
    content: 'Core principle of Stoicism championed by [[entity/marcus-aurelius|Marcus Aurelius]].',
    aliases: ['控制二分法'],
    categoryPath: ['Philosophy', 'Stoicism'],
    sourceRefs: [
      {
        bookId: 'book-1',
        bookTitle: 'Meditations',
        chapterIndex: 1,
        blockStart: 2,
        blockEnd: 4,
        chunkId: 'ch1-b2',
        quote: 'You have power over your mind - not outside events.',
      },
    ],
  });
  assert.equal(c1.stored, true);
  assert.equal(c1.action, 'created');
  assert.equal(c1.page?.slug, 'concept/dichotomy-of-control');
  assert.equal(c1.page?.revision, 1);
  assert.equal(c1.page?.revisions.length, 0);
  assert.deepEqual(c1.page?.outgoingLinks, ['entity/marcus-aurelius']);

  // 2. Create entity page linking back to concept page.
  now += 1000;
  const e1 = store.upsertPage({
    slug: 'entity/marcus-aurelius',
    kind: 'entity',
    title: 'Marcus Aurelius',
    summary: 'Roman emperor and Stoic philosopher.',
    content: 'Practiced [[concept/dichotomy-of-control|控制二分法]] daily.',
    aliases: ['Antoninus', '马可·奥勒留'],
    categoryPath: ['Philosophy', 'Stoicism'],
    sourceRefs: [
      { bookId: 'book-1', bookTitle: 'Meditations', chapterIndex: 0, blockStart: 0, blockEnd: 3 },
    ],
  });
  assert.equal(e1.stored, true);
  assert.equal(e1.page?.slug, 'entity/marcus-aurelius');

  // Bidirectional link graph.
  const marcusBacklinks = store.getBacklinks('entity/marcus-aurelius');
  assert.deepEqual(marcusBacklinks.map((p) => p.slug), ['concept/dichotomy-of-control']);
  const conceptBacklinks = store.getBacklinks('concept/dichotomy-of-control');
  assert.deepEqual(conceptBacklinks.map((p) => p.slug), ['entity/marcus-aurelius']);

  // 3. Slug Continuity: upserting by alias "马可·奥勒留" reuses `entity/marcus-aurelius` and snapshots r1!
  now += 2000;
  const e2 = store.upsertPage({
    kind: 'entity',
    title: '马可·奥勒留',
    summary: '罗马帝国皇帝与斯多葛派哲学家。',
    content: '每日践行[[concept/dichotomy-of-control|控制二分法]]与[[theme/stoic-duty|义务]]。',
    aliases: ['Marcus Antoninus'],
    sourceRefs: [
      { bookId: 'book-1', bookTitle: 'Meditations', chapterIndex: 0, blockStart: 0, blockEnd: 3 }, // duplicate ref deduped
      { bookId: 'book-2', bookTitle: 'Letters from a Stoic', chapterIndex: 3, blockStart: 1, blockEnd: 2 },
    ],
    reason: 'merge_chinese_notes',
  });
  assert.equal(e2.stored, true);
  assert.equal(e2.action, 'updated');
  assert.equal(e2.page?.slug, 'entity/marcus-aurelius');
  assert.equal(e2.page?.revision, 2);
  assert.equal(e2.page?.revisions.length, 1);
  assert.equal(e2.page?.revisions[0].revision, 1);
  assert.equal(e2.page?.revisions[0].title, 'Marcus Aurelius');
  assert.equal(e2.page?.revisions[0].reason, 'merge_chinese_notes');
  assert.equal(e2.page?.sourceRefs.length, 2);
  assert.ok(e2.page?.aliases.includes('Marcus Aurelius'));
  assert.ok(e2.page?.aliases.includes('Antoninus'));
  assert.ok(e2.page?.aliases.includes('Marcus Antoninus'));

  // 4. replaceTextInPage / updatePageText snapshots r2 before mutating.
  now += 3000;
  const missing = store.replaceTextInPage('entity/marcus-aurelius', 'NOT_PRESENT', 'X');
  assert.equal(missing.updated, false);
  assert.equal(missing.reason, 'text_not_found');

  const edited = store.updatePageText(
    'entity/marcus-aurelius',
    '[[theme/stoic-duty|义务]]',
    '[[concept/amor-fati|命运之爱]]',
    'refine_link',
  );
  assert.equal(edited.updated, true);
  assert.equal(edited.page?.revision, 3);
  assert.equal(edited.page?.revisions.length, 2);
  assert.deepEqual(edited.page?.outgoingLinks, ['concept/dichotomy-of-control', 'concept/amor-fati']);

  // 5. Rollback to r1 restores original title/content/sourceRefs AND snapshots r3 before rolling back!
  now += 4000;
  const rolled = store.rollbackPage('entity/marcus-aurelius', 1);
  assert.equal(rolled.rolledBack, true);
  assert.equal(rolled.page?.revision, 4);
  assert.equal(rolled.page?.title, 'Marcus Aurelius');
  assert.equal(rolled.page?.sourceRefs.length, 1);
  assert.deepEqual(rolled.page?.outgoingLinks, ['concept/dichotomy-of-control']);
  // maxRevisionsPerPage = 3 -> revisions contain r1, r2, r3 (snapshot saved prior to rollback!).
  assert.deepEqual(rolled.page?.revisions.map((r) => r.revision), [1, 2, 3]);
  assert.equal(rolled.page?.revisions[2].reason, 'rollback_to_r1');

  // 6. Revision cap enforcement (maxRevisionsPerPage = 3).
  now += 5000;
  const r5 = store.replaceTextInPage('entity/marcus-aurelius', 'daily.', 'every morning.', 'cap_check');
  assert.equal(r5.updated, true);
  assert.equal(r5.page?.revision, 5);
  assert.equal(r5.page?.revisions.length, 3);
  assert.deepEqual(r5.page?.revisions.map((r) => r.revision), [2, 3, 4]);

  // 7. Persistence reload.
  const reloaded = new LibraryWikiStore({ storage, maxRevisionsPerPage: 3 });
  assert.equal(reloaded.getPage('entity/marcus-aurelius')?.revision, 5);
  assert.equal(reloaded.listIndex({ category: 'Philosophy' }).length, 2);

  // 8. Delete page.
  assert.equal(store.deletePage('concept/dichotomy-of-control'), true);
  assert.equal(store.getPage('concept/dichotomy-of-control'), undefined);
  assert.equal(store.getBacklinks('entity/marcus-aurelius').length, 0);
});

test('flagIssue and resolveIssue track contradictions, gaps, and review items', () => {
  let now = 1_700_000_000_000;
  const store = new LibraryWikiStore({
    storage: createInMemoryWikiStorageAdapter(),
    now: () => now,
  });

  store.upsertPage({
    slug: 'concept/stoic-detachment',
    kind: 'concept',
    title: 'Stoic Detachment',
    content: 'Engaging with duty without emotional turbulence.',
  });

  now += 1000;
  const flagged = store.flagIssue('concept/stoic-detachment', {
    kind: 'contradiction',
    description: 'Chapter 4 emphasizes civic warmth, conflicting with an overly cold reading.',
    relatedSlugs: ['entity/Marcus Aurelius'],
  });
  assert.equal(flagged.flagged, true);
  assert.ok(flagged.issue);
  assert.equal(flagged.issue.status, 'open');
  assert.deepEqual(flagged.issue.relatedSlugs, ['entity/marcus-aurelius']);

  const indexBefore = store.listIndex();
  assert.equal(indexBefore[0].openIssueCount, 1);

  now += 2000;
  const resolved = store.resolveIssue('concept/stoic-detachment', flagged.issue.id);
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.issue?.status, 'resolved');
  assert.equal(resolved.issue?.resolvedAt, now);

  const indexAfter = store.listIndex();
  assert.equal(indexAfter[0].openIssueCount, 0);
});

test('multilingual search (CJK, Japanese Kana, English) applies WIKI_BOOST_FACTOR capped at 0.99', () => {
  const store = new LibraryWikiStore({ storage: createInMemoryWikiStorageAdapter() });

  store.upsertPage({
    slug: 'concept/第一性原理',
    kind: 'concept',
    title: '第一性原理',
    summary: '回归最基础的物理或逻辑公理进行推导。',
    content: '与类比思维相对，第一性原理拆解问题到不可再分的基本事实。',
    aliases: ['First Principles'],
    categoryPath: ['思维方法', '推理'],
    sourceRefs: [{ bookId: 'book-zh', bookTitle: '深度思考', chapterIndex: 2, blockStart: 0, blockEnd: 5 }],
  });

  store.upsertPage({
    slug: 'theme/もののあわれ',
    kind: 'theme',
    title: 'もののあわれ',
    summary: '日本古典文学における無常観と繊細な情趣。',
    content: '源氏物語に代表される、移ろいゆくものへの深い共感と哀愁。',
    aliases: ['物の哀れ', 'Mono no aware'],
    categoryPath: ['文学', '日本美学'],
    sourceRefs: [{ bookId: 'book-ja', bookTitle: '源氏物語入門', chapterIndex: 0, blockStart: 1, blockEnd: 4 }],
  });

  // Chinese search + boost check.
  const zhBoosted = store.search('第一性原理 推理', { applyWikiBoost: true });
  const zhRaw = store.search('第一性原理 推理', { applyWikiBoost: false });
  assert.equal(zhBoosted.length, 1);
  assert.equal(zhBoosted[0].page.slug, 'concept/第一性原理');
  assert.equal(zhBoosted[0].boosted, true);
  assert.equal(zhRaw[0].boosted, false);
  assert.ok(zhBoosted[0].score <= 0.99);
  assert.ok(zhBoosted[0].score > zhRaw[0].score);
  assert.equal(
    zhBoosted[0].score,
    Math.round(Math.min(0.99, zhRaw[0].rawScore * WIKI_BOOST_FACTOR) * 1000) / 1000,
  );

  // Japanese Kana search.
  const jaHits = store.search('もののあわれ 無常観');
  assert.equal(jaHits.length, 1);
  assert.equal(jaHits[0].page.slug, 'theme/もののあわれ');

  // English alias search + bookIds filter.
  const enHits = store.search('First Principles', { bookIds: ['book-zh'] });
  assert.equal(enHits.length, 1);
  assert.equal(enHits[0].page.slug, 'concept/第一性原理');

  const wrongBookHits = store.search('First Principles', { bookIds: ['book-ja'] });
  assert.equal(wrongBookHits.length, 0);
});

test('exportObsidianMarkdown emits YAML frontmatter, wikilinks, and Sources citations', () => {
  const fixedTime = Date.parse('2027-01-02T09:25:16.000Z');
  const store = new LibraryWikiStore({
    storage: createInMemoryWikiStorageAdapter(),
    now: () => fixedTime,
  });

  store.upsertPage({
    slug: 'concept/amor-fati',
    kind: 'concept',
    title: 'Amor Fati',
    summary: 'Loving and utilizing every event fate delivers.',
    content: 'Closely paired with [[concept/dichotomy-of-control|控制二分法]] in [[entity/marcus-aurelius|Meditations]].',
    aliases: ['命运之爱', 'Love of Fate'],
    categoryPath: ['Philosophy', 'Stoicism'],
    sourceRefs: [
      {
        bookId: 'book-meditations',
        bookTitle: 'Meditations',
        chapterIndex: 3,
        blockStart: 10,
        blockEnd: 12,
        chunkId: 'ch3-b10',
        quote: 'The impediment to action advances action.',
      },
    ],
  });

  const files = store.exportObsidianMarkdown();
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'concept/amor-fati.md');

  const md = files[0].markdown;
  assert.ok(md.startsWith('---\n'));
  assert.ok(md.includes('slug: "concept/amor-fati"'));
  assert.ok(md.includes('kind: "concept"'));
  assert.ok(md.includes('aliases:\n  - "命运之爱"\n  - "Love of Fate"'));
  assert.ok(md.includes('category:\n  - "Philosophy"\n  - "Stoicism"'));
  assert.ok(md.includes('books:\n  - "book-meditations"'));
  assert.ok(md.includes('revision: 1'));
  assert.ok(md.includes('updatedAt: "2027-01-02T09:25:16.000Z"'));
  assert.ok(md.includes('[[concept/dichotomy-of-control|控制二分法]]'));
  assert.ok(md.includes('## Sources'));
  assert.ok(md.includes('**Meditations** (`book-meditations`), Chapter 4 (blocks 10-12) [ch3-b10]: "The impediment to action advances action."'));
});

test('chunk handle table, KV-cache prompts, and two-pass ingestBookIntoWiki drop fabricated handles and preserve Slug Continuity', async () => {
  const store = new LibraryWikiStore({ storage: createInMemoryWikiStorageAdapter() });

  // Seed an existing page so Pass 0 + upsert verify Slug Continuity.
  store.upsertPage({
    slug: 'entity/marcus-aurelius',
    kind: 'entity',
    title: 'Marcus Aurelius',
    summary: 'Stoic Roman emperor.',
    content: 'Author of Meditations.',
    aliases: ['马可·奥勒留'],
    categoryPath: ['Philosophy', 'Stoicism'],
    sourceRefs: [{ bookId: 'book-prior', bookTitle: 'History of Rome', chapterIndex: 0, blockStart: 0, blockEnd: 1 }],
  });

  // Verify Short Handle Table directly.
  const chunks = [
    {
      chunkId: 'm-ch1-0',
      chapterIndex: 0,
      chapterTitle: 'Book I',
      blockStart: 0,
      blockEnd: 2,
      text: 'Marcus Aurelius reflects on gratitude and self-governance learned from his teachers.',
    },
    {
      chunkId: 'm-ch2-1',
      chapterIndex: 1,
      chapterTitle: 'Book II',
      blockStart: 5,
      blockEnd: 8,
      text: 'Focus solely on judgments within your control; external harm cannot touch the ruling center.',
    },
  ];

  const table = createChunkHandleTable(chunks, { id: 'book-meditations', title: 'Meditations' });
  assert.equal(table.entries[0].handle, 'c000');
  assert.equal(table.entries[1].handle, 'c001');
  assert.equal(table.resolveHandle('c000')?.chunkId, 'm-ch1-0');
  assert.equal(table.resolveHandle('c999'), null);
  assert.equal(table.resolveHandles(['c000', 'c999', 'c001', 'c000']).length, 2);

  // Verify KV-cache prefix stability of Map-Reduce long-book summary prompts.
  const mapReduce = buildLongBookSummaryPrompts({
    bookTitle: 'Meditations',
    language: 'en',
    availablePages: [
      { slug: 'theme/duty', title: 'Duty', kind: 'theme' },
      { slug: 'concept/dichotomy-of-control', title: 'Dichotomy of Control', kind: 'concept' },
    ],
    segments: ['Segment 1 text...', 'Segment 2 text...'],
  });
  assert.equal(mapReduce.mapPrompts.length, 2);
  assert.ok(mapReduce.mapPrompts[0].startsWith(mapReduce.sharedPrefix));
  assert.ok(mapReduce.mapPrompts[1].startsWith(mapReduce.sharedPrefix));
  assert.ok(
    mapReduce.mapPrompts[0].indexOf('<available_pages>')
      < mapReduce.mapPrompts[0].indexOf('<document_segment'),
  );
  // Pages are sorted alphabetically by slug for deterministic prefix caching.
  assert.ok(
    mapReduce.sharedPrefix.indexOf('concept/dichotomy-of-control')
      < mapReduce.sharedPrefix.indexOf('theme/duty'),
  );
  const reduced = mapReduce.reducePrompt(['Summary 1', 'Summary 2']);
  assert.ok(reduced.startsWith(mapReduce.sharedPrefix));
  assert.ok(reduced.includes('<segment_summaries>'));

  // Verify citation batching enforces 12,000-char limit.
  const bigChunks = Array.from({ length: 6 }, (_, i) => ({
    chunkId: `big-${i}`,
    chapterIndex: i,
    blockStart: 0,
    blockEnd: 5,
    text: `Chunk ${i}: ` + 'A'.repeat(3500),
  }));
  const bigTable = createChunkHandleTable(bigChunks, { id: 'big-book', title: 'Big Book' });
  const batches = partitionHandledChunksForCitation(bigTable.entries, DEFAULT_CITATION_BATCH_CHAR_LIMIT);
  assert.ok(batches.length >= 2);
  for (const batch of batches) {
    const prompt = buildChunkCitationPrompt({
      candidates: [{ slug: 'summary/big-book', kind: 'summary', title: 'Big Book', summary: 'Overview' }],
      handledChunks: batch,
      language: 'en',
    });
    const chunksStart = prompt.indexOf('<chunks>');
    const chunksEnd = prompt.indexOf('</chunks>');
    assert.ok(chunksEnd - chunksStart <= DEFAULT_CITATION_BATCH_CHAR_LIMIT + 100);
  }

  // Verify safe JSON parser strips fences and preamble.
  assert.deepEqual(parseWikiJsonResponse('Here you go:\n```json\n{"ok":true}\n```'), { ok: true });
  assert.equal(parseWikiJsonResponse('not json at all'), null);

  // Full two-pass ingestBookIntoWiki with mock LLM.
  const seenPrompts = [];
  const ingestResult = await ingestBookIntoWiki({
    book: { id: 'book-meditations', title: 'Meditations', author: 'Marcus Aurelius', isPrivate: false },
    chunks,
    store,
    language: 'en',
    generateJson: async (prompt) => {
      seenPrompts.push(prompt);
      if (prompt.includes('<existing_slugs>')) {
        // Verify existing slug was injected into Pass 0 prompt for Slug Continuity.
        assert.ok(prompt.includes('entity/marcus-aurelius'));
        return [
          '```json',
          JSON.stringify({
            pages: [
              {
                slug: 'entity/marcus-aurelius',
                kind: 'entity',
                title: 'Marcus Aurelius',
                summary: 'Stoic philosopher-emperor reflecting on inner governance.',
                content: 'Refines [[concept/dichotomy-of-control|Dichotomy of Control]] through personal notebooks.',
                aliases: ['Marcus'],
              },
              {
                slug: 'concept/dichotomy-of-control',
                kind: 'concept',
                title: 'Dichotomy of Control',
                summary: 'Distinguishing inner judgment from external events.',
                content: 'Practiced by [[entity/marcus-aurelius|Marcus Aurelius]] to keep equanimity.',
                aliases: ['Inner Citadel'],
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      if (prompt.includes('<chunks>')) {
        // Deliberately include fabricated handle `c999` alongside real `c000` / `c001`.
        return JSON.stringify({
          citations: [
            { slug: 'entity/marcus-aurelius', handles: ['c000', 'c999'] },
            { slug: 'concept/dichotomy-of-control', handles: ['c001', 'c777'] },
          ],
        });
      }
      if (prompt.includes('<wiki_items>')) {
        // Return 3-level category to verify max-2-level clamping.
        return JSON.stringify({
          assignments: [
            { slug: 'entity/marcus-aurelius', categoryPath: ['Philosophy', 'Stoicism', 'TooDeep'] },
            { slug: 'concept/dichotomy-of-control', categoryPath: ['Philosophy', 'Stoicism'] },
          ],
        });
      }
      return '{}';
    },
  });

  assert.equal(seenPrompts.length, 3);
  assert.equal(ingestResult.stored, true);
  assert.equal(ingestResult.groundedPageCount, 2);
  assert.equal(ingestResult.citationBatches, 1);
  assert.equal(ingestResult.pass1FallbackUsed, false);
  assert.equal(ingestResult.taxonomyApplied, true);
  assert.deepEqual([...ingestResult.droppedFabricatedHandles].sort(), ['c777', 'c999']);
  assert.deepEqual(ingestResult.upsertedSlugs, [
    'entity/marcus-aurelius',
    'concept/dichotomy-of-control',
  ]);

  // Verify Slug Continuity updated existing page (revision 2) and merged book-prior + book-meditations!
  const marcus = store.getPage('entity/marcus-aurelius');
  assert.ok(marcus);
  assert.equal(marcus.revision, 2);
  assert.deepEqual(marcus.categoryPath, ['Philosophy', 'Stoicism']);
  assert.equal(marcus.sourceRefs.length, 2);
  assert.ok(marcus.sourceRefs.some((r) => r.bookId === 'book-prior'));
  assert.ok(marcus.sourceRefs.some((r) => r.bookId === 'book-meditations' && r.chunkId === 'm-ch1-0'));

  // Verify fabricated handles never leaked into sourceRefs.
  const dichotomy = store.getPage('concept/dichotomy-of-control');
  assert.ok(dichotomy);
  assert.equal(dichotomy.sourceRefs.length, 1);
  assert.equal(dichotomy.sourceRefs[0].chunkId, 'm-ch2-1');
  assert.equal(dichotomy.sourceRefs[0].chapterIndex, 1);
  assert.equal(dichotomy.sourceRefs[0].blockStart, 5);

  // Verify standalone prompt builders include required tags.
  const pass0Sample = buildCandidateSlugPrompt({ content: 'sample', previousSlugs: ['entity/b', 'entity/a'] });
  assert.ok(pass0Sample.indexOf('entity/a') < pass0Sample.indexOf('entity/b'));
  const taxSample = buildTaxonomyPlanPrompt({
    existingCategories: [['Science', 'Physics']],
    items: [{ slug: 'concept/entropy', kind: 'concept', title: 'Entropy', summary: 'Disorder measure' }],
  });
  assert.ok(taxSample.includes('Science / Physics'));
});

test('ingestBookIntoWiki falls back gracefully to real chunk grounding when Pass 1 LLM fails', async () => {
  const store = new LibraryWikiStore({ storage: createInMemoryWikiStorageAdapter() });
  const chunks = [
    {
      chunkId: 'c-0',
      chapterIndex: 0,
      blockStart: 0,
      blockEnd: 2,
      text: 'The Dark Forest theory explains why cosmic civilizations stay silent.',
    },
  ];

  const result = await ingestBookIntoWiki({
    book: { id: 'book-threebody', title: 'The Dark Forest', isPrivate: false },
    chunks,
    store,
    language: 'en',
    generateJson: async (prompt) => {
      if (prompt.includes('<existing_slugs>')) {
        return JSON.stringify({
          pages: [
            {
              slug: 'concept/dark-forest',
              kind: 'concept',
              title: 'Dark Forest Theory',
              summary: 'Cosmic deterrence hypothesis.',
              content: 'Civilizations hide in the cosmos.',
              aliases: ['黑暗森林法则'],
            },
          ],
        });
      }
      if (prompt.includes('<chunks>')) {
        throw new Error('simulated_pass1_timeout');
      }
      return '{}';
    },
  });

  assert.equal(result.stored, true);
  assert.equal(result.pass1FallbackUsed, true);
  assert.equal(result.groundedPageCount, 1);
  const page = store.getPage('concept/dark-forest');
  assert.ok(page);
  assert.equal(page.sourceRefs.length, 1);
  assert.equal(page.sourceRefs[0].chunkId, 'c-0');
});

test('HARD PRIVACY INVARIANT: private books are rejected on write/ingest and invisible across every read/search/export API', async () => {
  const privateBookIds = new Set(['book-secret']);
  const storage = createInMemoryWikiStorageAdapter();
  const store = new LibraryWikiStore({
    storage,
    isPrivateBookId: (id) => privateBookIds.has(id),
  });

  // 1. Direct write rejections.
  const rPrivateFlag = store.upsertPage({
    slug: 'entity/secret-diary',
    kind: 'entity',
    title: 'Secret Diary',
    content: 'Confidential journal notes.',
    isPrivate: true,
  });
  assert.equal(rPrivateFlag.stored, false);
  assert.equal(rPrivateFlag.reason, 'private_book_rejected');

  const rPrivateRef = store.upsertPage({
    slug: 'concept/secret-concept',
    kind: 'concept',
    title: 'Secret Concept',
    content: 'Derived from private shelf.',
    sourceRefs: [{ bookId: 'book-secret', chapterIndex: 0, blockStart: 0, blockEnd: 1 }],
  });
  assert.equal(rPrivateRef.stored, false);
  assert.equal(rPrivateRef.reason, 'private_book_rejected');

  // 2. Ingestion rejects private books BEFORE calling generateJson.
  let llmCalls = 0;
  const ingestFlagged = await ingestBookIntoWiki({
    book: { id: 'book-any', title: 'Private Journal', isPrivate: true },
    chunks: [{ chapterIndex: 0, blockStart: 0, blockEnd: 1, text: 'Secret text' }],
    store,
    generateJson: async () => {
      llmCalls += 1;
      return '{}';
    },
  });
  assert.equal(ingestFlagged.stored, false);
  assert.equal(ingestFlagged.reason, 'private_book_rejected');
  assert.equal(llmCalls, 0);

  const ingestByPredicate = await ingestBookIntoWiki({
    book: { id: 'book-secret', title: 'Private By Shelf', isPrivate: false },
    chunks: [{ chapterIndex: 0, blockStart: 0, blockEnd: 1, text: 'Secret text' }],
    store,
    generateJson: async () => {
      llmCalls += 1;
      return '{}';
    },
  });
  assert.equal(ingestByPredicate.stored, false);
  assert.equal(ingestByPredicate.reason, 'private_book_rejected');
  assert.equal(llmCalls, 0);

  // 3. Store two public pages (one referencing book-later-private, one referencing book-public).
  store.upsertPage({
    slug: 'concept/public-idea',
    kind: 'concept',
    title: 'Public Idea',
    content: 'Public knowledge referencing [[entity/later-private|Later Private]].',
    sourceRefs: [{ bookId: 'book-public', bookTitle: 'Public Book', chapterIndex: 0, blockStart: 0, blockEnd: 2 }],
  });
  store.upsertPage({
    slug: 'entity/later-private',
    kind: 'entity',
    title: 'Later Private',
    content: 'Confidential zephyr chronicle linking to [[concept/public-idea|Public Idea]].',
    sourceRefs: [{ bookId: 'book-later-private', bookTitle: 'Soon Private', chapterIndex: 0, blockStart: 0, blockEnd: 2 }],
  });
  assert.equal(store.getBacklinks('concept/public-idea').length, 1);

  // 4. Flip `book-later-private` to private dynamically: ZERO leaks across every read/write/export method!
  privateBookIds.add('book-later-private');

  assert.equal(store.getPage('entity/later-private'), undefined);
  assert.equal(store.search('zephyr chronicle').length, 0);
  assert.equal(
    store.search('Later Private').some((m) => m.page.slug === 'entity/later-private'),
    false,
  );
  assert.equal(store.search('Public', { bookIds: ['book-later-private'] }).length, 0);
  assert.deepEqual(store.listPages().map((p) => p.slug), ['concept/public-idea']);
  assert.deepEqual(store.listIndex().map((p) => p.slug), ['concept/public-idea']);
  assert.equal(store.listIndex({ bookId: 'book-later-private' }).length, 0);
  assert.equal(store.getBacklinks('concept/public-idea').length, 0);
  assert.equal(store.getBacklinks('entity/later-private').length, 0);

  const exported = store.exportObsidianMarkdown();
  assert.deepEqual(exported.map((f) => f.path), ['concept/public-idea.md']);

  assert.equal(
    store.updatePageText('entity/later-private', 'Confidential', 'Changed').reason,
    'private_book_rejected',
  );
  assert.equal(
    store.flagIssue('entity/later-private', { kind: 'gap', description: 'test' }).reason,
    'private_book_rejected',
  );
  assert.equal(
    store.flagIssue('concept/public-idea', { kind: 'gap', description: 'private flag', isPrivate: true }).reason,
    'private_book_rejected',
  );

  // 5. Reloading from storage drops any persisted page referencing a private book.
  assert.ok(storage.getItem(WIKI_STORAGE_KEY)?.includes('book-later-private'));
  const reloadedStore = new LibraryWikiStore({
    storage,
    isPrivateBookId: (id) => privateBookIds.has(id),
  });
  assert.equal(reloadedStore.getPage('entity/later-private'), undefined);
  assert.deepEqual(reloadedStore.listPages().map((p) => p.slug), ['concept/public-idea']);
});

test('KnowledgeProviderContribution and agent tools integrate with Plip microkernel and enforce privacy isolation', async () => {
  const privateBook = makeBook({ id: 'book-priv-9', title: 'Private Notes', isPrivate: true });
  const publicBook = makeBook({ id: 'book-pub-1', title: 'Meditations', isPrivate: false });

  const store = new LibraryWikiStore({
    storage: createInMemoryWikiStorageAdapter(),
    isPrivateBookId: (id) => id === privateBook.id,
  });

  store.upsertPage({
    slug: 'concept/stoic-virtue',
    kind: 'concept',
    title: 'Stoic Virtue',
    summary: 'Wisdom, courage, justice, and temperance as the sole good.',
    content: 'Marcus Aurelius treats virtue as sufficient for eudaimonia. See [[theme/inner-citadel|Inner Citadel]].',
    categoryPath: ['Philosophy', 'Stoicism'],
    sourceRefs: [
      {
        bookId: publicBook.id,
        bookTitle: publicBook.title,
        chapterIndex: 2,
        blockStart: 1,
        blockEnd: 4,
      },
    ],
  });

  store.upsertPage({
    slug: 'theme/inner-citadel',
    kind: 'theme',
    title: 'Inner Citadel',
    summary: 'The mind fortified against external fortune.',
    content: 'Cultivated through daily reflection and [[concept/stoic-virtue|Stoic Virtue]].',
    categoryPath: ['Philosophy', 'Stoicism'],
    sourceRefs: [
      {
        bookId: publicBook.id,
        bookTitle: publicBook.title,
        chapterIndex: 4,
        blockStart: 0,
        blockEnd: 2,
      },
    ],
  });

  // 1. KnowledgeProviderContribution checks.
  const provider = createLibraryWikiKnowledgeProvider(store);
  assert.equal(provider.id, LIBRARY_WIKI_PROVIDER_ID);
  assert.equal(provider.priority, LIBRARY_WIKI_PROVIDER_PRIORITY);
  assert.equal(provider.order, 65);
  assert.equal(provider.sourceKind, 'wiki');
  assert.equal(provider.privacy, 'public-only');

  const unregister = registerKnowledgeProvider(provider);
  try {
    const publicSnippets = await queryKnowledgeProviders({
      query: 'Stoic Virtue Inner Citadel',
      bookIds: [publicBook.id],
      limit: 5,
      isPrivateContext: false,
    });
    const wikiSnippets = publicSnippets.filter((s) => s.providerId === LIBRARY_WIKI_PROVIDER_ID);
    assert.equal(wikiSnippets.length, 2);

    const conceptSnippet = wikiSnippets.find((s) => s.id === 'concept/stoic-virtue');
    const themeSnippet = wikiSnippets.find((s) => s.id === 'theme/inner-citadel');
    assert.ok(conceptSnippet);
    assert.ok(themeSnippet);
    assert.equal(conceptSnippet.kind, 'glossary');
    assert.equal(themeSnippet.kind, 'study');
    assert.equal(conceptSnippet.bookId, publicBook.id);
    assert.equal(conceptSnippet.bookTitle, publicBook.title);
    assert.equal(conceptSnippet.chapterIndex, 2);
    assert.equal(conceptSnippet.metadata?.sourceKind, 'wiki');

    // Private context returns strictly [].
    const privateDirect = provider.search({
      query: 'Stoic Virtue',
      isPrivateContext: true,
    });
    assert.deepEqual(privateDirect, []);

    const privateViaRegistry = await queryKnowledgeProviders({
      query: 'Stoic Virtue',
      isPrivateContext: true,
    });
    assert.equal(
      privateViaRegistry.filter((s) => s.providerId === LIBRARY_WIKI_PROVIDER_ID).length,
      0,
    );
  } finally {
    unregister();
  }

  // 2. Agent Tool Provider checks.
  const toolProvider = createLibraryWikiToolProvider(store);
  assert.equal(toolProvider.id, LIBRARY_WIKI_TOOL_PROVIDER_ID);
  const contributions = createLibraryWikiAgentToolContributions(store);
  assert.deepEqual(
    contributions.map((c) => c.name),
    ['wiki_search_pages', 'wiki_read_page', 'wiki_write_page', 'wiki_flag_issue', 'wiki_list_index'],
  );

  // Compose tools in public context -> all 5 tools present.
  const { host: publicHost, recordedActions } = makeToolHost({
    visibleBooks: [publicBook],
    books: [publicBook, privateBook],
  });
  const composedPublic = composeAgentTools({}, contributions, publicHost, {
    isPrivateContext: false,
  });
  assert.equal(Object.keys(composedPublic.tools).length, 5);

  // Compose tools in private context -> all 5 tools stripped by privacy='public-only'.
  const composedPrivate = composeAgentTools({}, contributions, publicHost, {
    isPrivateContext: true,
  });
  assert.equal(Object.keys(composedPrivate.tools).length, 0);

  // Exercise all 5 tools in public context.
  const searchRes = JSON.parse(
    await composedPublic.tools.wiki_search_pages.execute({ query: 'Stoic Virtue' }),
  );
  assert.equal(searchRes.total, 2);

  const readRes = JSON.parse(
    await composedPublic.tools.wiki_read_page.execute({
      slug: 'concept/stoic-virtue',
      include_backlinks: true,
    }),
  );
  assert.equal(readRes.found, true);
  assert.equal(readRes.page.backlinks.length, 1);
  assert.equal(readRes.page.backlinks[0].slug, 'theme/inner-citadel');

  const writeRes = JSON.parse(
    await composedPublic.tools.wiki_write_page.execute({
      slug: 'entity/epictetus',
      kind: 'entity',
      title: 'Epictetus',
      summary: 'Stoic teacher who influenced Marcus Aurelius.',
      content: 'Taught [[concept/stoic-virtue|Stoic Virtue]] and inner freedom.',
      book_id: publicBook.id,
      chapter_index: 0,
      block_start: 3,
      block_end: 5,
    }),
  );
  assert.equal(writeRes.stored, true);
  assert.equal(writeRes.action, 'created');
  assert.equal(writeRes.page.slug, 'entity/epictetus');

  const editRes = JSON.parse(
    await composedPublic.tools.wiki_write_page.execute({
      slug: 'entity/epictetus',
      find_text: 'inner freedom',
      replace_text: 'rational agency',
      reason: 'clarify_term',
    }),
  );
  assert.equal(editRes.stored, true);
  assert.equal(editRes.action, 'replaced_text');
  assert.equal(editRes.page.revision, 2);

  const flagRes = JSON.parse(
    await composedPublic.tools.wiki_flag_issue.execute({
      slug: 'entity/epictetus',
      kind: 'gap',
      description: 'Add Discourses chapter citations.',
      related_slugs: ['concept/stoic-virtue'],
    }),
  );
  assert.equal(flagRes.flagged, true);
  assert.equal(flagRes.issue.status, 'open');

  const indexRes = JSON.parse(
    await composedPublic.tools.wiki_list_index.execute({ kind: 'entity' }),
  );
  assert.equal(indexRes.total, 1);
  assert.equal(indexRes.entries[0].slug, 'entity/epictetus');
  assert.equal(indexRes.entries[0].open_issues, 1);
  assert.ok(recordedActions.length >= 3);

  // Direct tool invocations targeting a private book or private host context are strictly blocked!
  const writePrivBook = JSON.parse(
    await composedPublic.tools.wiki_write_page.execute({
      slug: 'entity/leaked',
      kind: 'entity',
      title: 'Leaked',
      content: 'Should not write.',
      book_id: privateBook.id,
    }),
  );
  assert.equal(writePrivBook.stored, false);
  assert.equal(writePrivBook.reason, 'private_book_excluded');
  assert.equal(store.getPage('entity/leaked'), undefined);

  const { host: privateHost } = makeToolHost({
    isPrivateContext: true,
    book: privateBook,
    visibleBooks: [privateBook],
  });
  const directPrivateTools = Object.fromEntries(
    contributions.map((c) => [c.name, c.create(privateHost)]),
  );

  assert.equal(
    JSON.parse(await directPrivateTools.wiki_search_pages.execute({ query: 'Stoic' })).reason,
    'private_book_excluded',
  );
  assert.equal(
    JSON.parse(await directPrivateTools.wiki_read_page.execute({ slug: 'concept/stoic-virtue' })).reason,
    'private_book_excluded',
  );
  assert.equal(
    JSON.parse(
      await directPrivateTools.wiki_write_page.execute({
        kind: 'concept',
        title: 'Nope',
        content: 'Nope',
      }),
    ).reason,
    'private_book_excluded',
  );
  assert.equal(
    JSON.parse(
      await directPrivateTools.wiki_flag_issue.execute({
        slug: 'concept/stoic-virtue',
        kind: 'gap',
        description: 'Blocked',
      }),
    ).reason,
    'private_book_excluded',
  );
  assert.equal(
    JSON.parse(await directPrivateTools.wiki_list_index.execute({})).reason,
    'private_book_excluded',
  );
});
