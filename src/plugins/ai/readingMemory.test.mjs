import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeAgentTools,
  loadAgentToolContributions,
  registerAgentToolProvider,
} from '../../core/plugins/agentTools.ts';
import {
  queryKnowledgeProviders,
  registerKnowledgeProvider,
  resolveKnowledgeProviders,
} from '../../core/plugins/hostSlots.ts';
import { createPluginContext } from '../../core/plugins/pluginContext.ts';
import {
  READING_MEMORY_PLUGIN_ID,
  READING_MEMORY_PROVIDER_ID,
  READING_MEMORY_STORAGE_KEY,
  READING_MEMORY_TOOL_PROVIDER_ID,
  ReadingMemoryStore,
  createInMemoryStorageAdapter,
  createReadingMemoryKnowledgeProvider,
  createReadingMemoryToolProvider,
  normalizeMemoryKey,
  tokenizeMemoryText,
} from './readingMemory.ts';
import { registerAiPluginCore } from './registerCore.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_SNIPPET_KINDS = new Set(['note', 'glossary', 'vocabulary', 'study', 'custom']);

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
        (b) => b.id === bookIdOrQuery || b.title.toLowerCase() === q || b.title.toLowerCase().includes(q),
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

test('retain creates entries, deduplicates/reinforces on (kind, key), merges tags, and evicts lowest-utility entries at capacity', () => {
  let currentNow = 1_700_000_000_000;
  const storage = createInMemoryStorageAdapter();
  const store = new ReadingMemoryStore({
    storage,
    maxEntries: 3,
    now: () => currentNow,
  });

  // Invalid inputs are rejected cleanly.
  const blankTitle = store.retain({
    kind: 'fact',
    title: '   ',
    content: 'Some content',
  });
  assert.equal(blankTitle.stored, false);
  assert.equal(blankTitle.action, 'rejected');
  assert.equal(blankTitle.reason, 'invalid_input');

  const blankContent = store.retain({
    kind: 'fact',
    title: 'Valid title',
    content: '   ',
  });
  assert.equal(blankContent.stored, false);
  assert.equal(blankContent.reason, 'invalid_input');

  // Create entry 1.
  const r1 = store.retain({
    kind: 'theme',
    key: '  Stoicism: Dichotomy of Control  ',
    title: 'Dichotomy of Control',
    content: 'Focus energy solely on judgments and actions within your control.',
    bookId: 'book-stoic',
    bookTitle: 'Meditations',
    tags: ['Stoicism', 'Ethics', 'stoicism', 'Mindset'],
  });
  assert.equal(r1.stored, true);
  assert.equal(r1.action, 'created');
  assert.ok(r1.entry);
  assert.equal(r1.entry.key, 'stoicism:dichotomy-of-control');
  assert.deepEqual(r1.entry.tags, ['stoicism', 'ethics', 'mindset']);
  assert.equal(r1.entry.confidence, 0.75);
  assert.equal(r1.entry.mentions, 1);

  // Reinforce same (kind, key): increments mentions, boosts confidence, merges tags (max 8), preserves id & createdAt.
  currentNow += 5 * DAY_MS;
  const r1Again = store.retain({
    kind: 'theme',
    key: 'STOICISM:DICHOTOMY-OF-CONTROL',
    title: 'Dichotomy of Control',
    content: 'Distinguish what depends on us from external events we cannot command.',
    bookId: 'book-stoic',
    tags: ['discipline', 'clarity', 'focus', 'agency', 'virtue', 'extra-1', 'extra-2'],
    confidence: 0.85,
  });
  assert.equal(r1Again.stored, true);
  assert.equal(r1Again.action, 'updated');
  assert.ok(r1Again.entry);
  assert.equal(r1Again.entry.id, r1.entry.id);
  assert.equal(r1Again.entry.createdAt, r1.entry.createdAt);
  assert.equal(r1Again.entry.updatedAt, currentNow);
  assert.equal(r1Again.entry.mentions, 2);
  assert.equal(r1Again.entry.confidence, 0.9);
  assert.equal(r1Again.entry.tags.length, 8);
  assert.deepEqual(r1Again.entry.tags, [
    'stoicism',
    'ethics',
    'mindset',
    'discipline',
    'clarity',
    'focus',
    'agency',
    'virtue',
  ]);

  // Add a stale, low-confidence entry (should be evicted first when exceeding capacity 3).
  currentNow += 1 * DAY_MS;
  const staleLow = store.retain({
    kind: 'fact',
    key: 'misc:stale-note',
    title: 'Minor footnote',
    content: 'A passing historical footnote with low relevance.',
    confidence: 0.2,
  });
  assert.ok(staleLow.entry);

  // Advance 60 days and add a strong fresh entry.
  currentNow += 60 * DAY_MS;
  const strongFresh = store.retain({
    kind: 'preference',
    key: 'user:translation-style',
    title: 'Concise bilingual explanations',
    content: 'User prefers concise explanations keeping key original terminology in parentheses.',
    confidence: 0.95,
  });
  assert.ok(strongFresh.entry);

  // Adding a 4th entry triggers capacity eviction of the lowest-utility stale entry.
  currentNow += 1 * DAY_MS;
  const fourth = store.retain({
    kind: 'terminology',
    key: 'stoicism:amor-fati',
    title: 'Amor Fati',
    content: 'Embracing fate and turning obstacles into material for virtue.',
    bookId: 'book-stoic',
    confidence: 0.85,
  });
  assert.equal(fourth.stored, true);
  assert.deepEqual(fourth.evictedIds, [staleLow.entry.id]);

  const remainingKeys = store.list().map((e) => e.key);
  assert.equal(remainingKeys.length, 3);
  assert.equal(remainingKeys.includes('misc:stale-note'), false);
  assert.equal(remainingKeys.includes('stoicism:dichotomy-of-control'), true);
  assert.equal(remainingKeys.includes('user:translation-style'), true);
  assert.equal(remainingKeys.includes('stoicism:amor-fati'), true);
});

test('recall handles Chinese (2/3-grams), Japanese kana, English queries, honest bounded scores, and strict bookIds scoping', () => {
  let currentNow = 1_700_000_000_000;
  const store = new ReadingMemoryStore({
    storage: createInMemoryStorageAdapter(),
    now: () => currentNow,
  });

  store.retain({
    kind: 'terminology',
    key: 'three-body:dark-forest',
    title: '黑暗森林法则',
    content: '宇宙社会学公理推导出文明间猜疑链与技术爆炸，暴露坐标即遭打击。',
    bookId: 'book-zh',
    bookTitle: '三体 II：黑暗森林',
    tags: ['科幻', '宇宙社会学'],
  });

  store.retain({
    kind: 'terminology',
    key: 'jp:quantum-decoherence',
    title: 'デコヒーレンスと量子解釈',
    content: '量子系が環境と相互作用することで干渉性が失われる現象。カタカナ用語の整理。',
    bookId: 'book-jp',
    bookTitle: '量子力学入門',
    tags: ['量子力学', 'デコヒーレンス'],
  });

  store.retain({
    kind: 'fact',
    key: 'stoicism:dichotomy-of-control',
    title: 'Dichotomy of Control',
    content: 'Separate internal judgments from external outcomes.',
    bookId: 'book-en',
    bookTitle: 'Meditations',
    tags: ['stoicism', 'control'],
  });

  store.retain({
    kind: 'preference',
    key: 'user:translation-style',
    title: '阅读翻译风格偏好',
    content: '解释黑暗森林或 stoicism 等概念时，保留关键英文或日文原词，并给出简洁对照。',
    tags: ['偏好', '翻译风格'],
  });

  // Verify tokenizer emits Chinese 2+3-grams and Japanese kana 2-grams.
  const zhToks = tokenizeMemoryText('黑暗森林法则').tokens;
  assert.equal(zhToks.includes('黑暗'), true);
  assert.equal(zhToks.includes('黑暗森'), true);
  const jpToks = tokenizeMemoryText('デコヒーレンス').tokens;
  assert.equal(jpToks.includes('デコ'), true);
  assert.equal(jpToks.includes('ンス'), true);

  // Chinese query scoped to book-zh: matches book-zh + lexically matching global preference, never leaks book-en/book-jp.
  const zhScoped = store.recall('黑暗森林', { bookIds: ['book-zh'], limit: 6 });
  assert.equal(zhScoped.length, 2);
  assert.equal(zhScoped[0].entry.bookId, 'book-zh');
  assert.equal(zhScoped[1].entry.bookId, undefined);
  assert.equal(zhScoped[1].entry.kind, 'preference');
  for (const m of zhScoped) {
    assert.ok(m.score > 0 && m.score <= 0.99);
    assert.ok(m.matchedTerms.length > 0);
  }

  // Excluding global preferences returns only book-zh memory.
  const zhStrict = store.recall('黑暗森林', {
    bookIds: ['book-zh'],
    includeGlobalPreferences: false,
  });
  assert.deepEqual(
    zhStrict.map((m) => m.entry.key),
    ['three-body:dark-forest'],
  );

  // Japanese kana + kanji query matches book-jp cleanly.
  const jpMatches = store.recall('デコヒーレンス 量子', { bookIds: ['book-jp'] });
  assert.equal(jpMatches.length, 1);
  assert.equal(jpMatches[0].entry.key, 'jp:quantum-decoherence');
  assert.ok(jpMatches[0].score > 0 && jpMatches[0].score <= 0.99);

  // English query scoped to book-en returns book-en + matching global preference, never book-zh.
  const enScoped = store.recall('stoicism control', { bookIds: ['book-en'] });
  assert.equal(enScoped[0].entry.key, 'stoicism:dichotomy-of-control');
  assert.equal(enScoped.some((m) => m.entry.bookId === 'book-zh'), false);

  // Unrelated book scope never leaks book-en's memory!
  const crossLeakCheck = store.recall('Dichotomy of Control', { bookIds: ['book-zh'] });
  assert.equal(crossLeakCheck.some((m) => m.entry.bookId === 'book-en'), false);

  // Empty bookIds: [] strictly returns [].
  const emptyScope = store.recall('黑暗森林', { bookIds: [] });
  assert.deepEqual(emptyScope, []);

  // Kinds filter works cleanly.
  const prefOnly = store.recall('黑暗森林', { kinds: ['preference'] });
  assert.deepEqual(
    prefOnly.map((m) => m.entry.key),
    ['user:translation-style'],
  );
});

test('hard privacy invariant rejects isPrivate: true and private bookIds across retain, load, recall, list, and reflect', () => {
  const privateIds = new Set(['book-secret']);
  const storage = createInMemoryStorageAdapter();

  // Seed storage directly with a leaked private entry + a public entry to verify hydrate defense-in-depth.
  storage.setItem(
    READING_MEMORY_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'mem_leaked_priv',
          kind: 'fact',
          key: 'secret:diary',
          title: 'Private Diary Secret',
          content: 'Sensitive private diary content.',
          bookId: 'book-secret',
          tags: ['secret'],
          confidence: 0.9,
          mentions: 3,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
        {
          id: 'mem_pub_ok',
          kind: 'fact',
          key: 'public:astronomy',
          title: 'Orbital Mechanics',
          content: 'Kepler laws govern planetary orbits.',
          bookId: 'book-public',
          tags: ['astronomy'],
          confidence: 0.8,
          mentions: 1,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      ],
    }),
  );

  const store = new ReadingMemoryStore({
    storage,
    isPrivateBookId: (id) => privateIds.has(id),
  });

  // Private entry was dropped on hydrate.
  assert.deepEqual(
    store.list().map((e) => e.id),
    ['mem_pub_ok'],
  );

  // Direct isPrivate: true rejection.
  const privFlag = store.retain({
    kind: 'fact',
    title: 'Sensitive',
    content: 'Must never be stored.',
    isPrivate: true,
  });
  assert.deepEqual(privFlag, {
    stored: false,
    action: 'rejected',
    reason: 'private_context_rejected',
  });

  // Private bookId callback rejection.
  const privBook = store.retain({
    kind: 'summary',
    title: 'Secret Chapter Summary',
    content: 'Should be blocked by isPrivateBookId.',
    bookId: 'book-secret',
  });
  assert.deepEqual(privBook, {
    stored: false,
    action: 'rejected',
    reason: 'private_context_rejected',
  });

  // Even if a book becomes private AFTER retention, recall/list hide it and reflect purges it.
  store.retain({
    kind: 'fact',
    key: 'later:private',
    title: 'Later Private Fact',
    content: 'Unique token zetabeta.',
    bookId: 'book-later-private',
  });
  privateIds.add('book-later-private');

  assert.deepEqual(store.recall('zetabeta'), []);
  assert.equal(store.list().some((e) => e.bookId === 'book-later-private'), false);

  const reflectRes = store.reflect();
  assert.equal(reflectRes.prunedCount, 1);
  assert.equal(reflectRes.totalEntries, 1);
});

test('reflect consolidates near-duplicate entries (>= 0.8 Jaccard), decays very old low-mention memories, prunes, and produces compact digest', () => {
  let currentNow = 1_700_000_000_000;
  const storage = createInMemoryStorageAdapter();
  const store = new ReadingMemoryStore({
    storage,
    now: () => currentNow,
  });

  // Two near-duplicate entries with different keys in the same (kind, bookId).
  store.retain({
    kind: 'theme',
    key: 'stoic:control-v1',
    title: 'Stoic Dichotomy of Control',
    content: 'Focus effort only on internal judgments choices and actions rather than external events',
    bookId: 'book-1',
    bookTitle: 'Meditations',
    tags: ['stoicism'],
    confidence: 0.75,
  });
  currentNow += 1 * DAY_MS;
  store.retain({
    kind: 'theme',
    key: 'stoic:control-v2',
    title: 'Stoic Dichotomy of Control',
    content: 'Focus effort only on internal judgments choices and actions rather than external events.',
    bookId: 'book-1',
    bookTitle: 'Meditations',
    tags: ['ethics'],
    confidence: 0.8,
  });

  // Same text in a DIFFERENT book must NOT be merged across books!
  store.retain({
    kind: 'theme',
    key: 'enchi:control-v1',
    title: 'Stoic Dichotomy of Control',
    content: 'Focus effort only on internal judgments choices and actions rather than external events',
    bookId: 'book-2',
    bookTitle: 'Enchiridion',
    confidence: 0.75,
  });

  // Old single-mention entry to verify gentle confidence decay.
  store.retain({
    kind: 'fact',
    key: 'old:single-mention',
    title: 'Old single mention fact',
    content: 'Rarely referenced historical detail about Roman coinage.',
    bookId: 'book-1',
    confidence: 0.7,
  });

  // Advance 120 days and run reflect.
  const futureNow = currentNow + 120 * DAY_MS;
  const result = store.reflect({ now: futureNow });

  assert.equal(result.mergedCount, 1);
  assert.equal(result.prunedCount, 0);
  assert.equal(result.totalEntries, 3);
  assert.match(result.digest, /Reading memory: 3 entries/);
  assert.match(result.digest, /Stoic Dichotomy of Control/);

  const entries = store.list();
  const mergedBook1 = entries.find((e) => e.bookId === 'book-1' && e.kind === 'theme');
  assert.ok(mergedBook1);
  assert.equal(mergedBook1.mentions, 2);
  assert.deepEqual([...mergedBook1.tags].sort(), ['ethics', 'stoicism']);
  // Reinforced entry (mentions=2) is not decayed.
  assert.ok(mergedBook1.confidence >= 0.8);

  const decayedOld = entries.find((e) => e.key === 'old:single-mention');
  assert.ok(decayedOld);
  assert.ok(decayedOld.confidence < 0.7 && decayedOld.confidence >= 0.1);

  // Separate book entry stayed intact.
  assert.equal(entries.some((e) => e.bookId === 'book-2'), true);

  // Pruning via reflect({ maxEntries: 2 }) keeps highest utility entries.
  const pruned = store.reflect({ now: futureNow, maxEntries: 2 });
  assert.equal(pruned.prunedCount, 1);
  assert.equal(pruned.totalEntries, 2);
  assert.equal(store.list().some((e) => e.key === 'old:single-mention'), false);
});

test('forget works by id and normalized key, and persistence round-trips cleanly across store instances', () => {
  const storage = createInMemoryStorageAdapter();
  const storeA = new ReadingMemoryStore({ storage });

  const e1 = storeA.retain({
    kind: 'fact',
    key: 'book:alpha-fact',
    title: 'Alpha Fact',
    content: 'First persisted fact.',
  });
  const e2 = storeA.retain({
    kind: 'preference',
    key: 'user:tone',
    title: 'Preferred Tone',
    content: 'Clear structured Markdown.',
  });
  assert.ok(e1.entry && e2.entry);

  // Reload in a brand-new instance from the same storage adapter.
  const storeB = new ReadingMemoryStore({ storage });
  assert.equal(storeB.list().length, 2);

  // Forget e1 by id.
  assert.equal(storeB.forget(e1.entry.id), true);
  assert.equal(storeB.forget(e1.entry.id), false);

  // Forget e2 by unnormalized key.
  assert.equal(storeB.forget('  USER:TONE  '), true);
  assert.equal(storeB.forget('user:tone'), false);

  // Third instance confirms deletions persisted.
  const storeC = new ReadingMemoryStore({ storage });
  assert.deepEqual(storeC.list(), []);

  // Storage failure resilience: throwing storage adapter never crashes retain/recall/forget/clear.
  const brokenStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  };
  const resilient = new ReadingMemoryStore({ storage: brokenStorage });
  assert.equal(
    resilient.retain({ kind: 'fact', title: 'Offline', content: 'Works in memory.' }).stored,
    true,
  );
  assert.equal(resilient.recall('Offline').length, 1);
  resilient.clear();
  assert.equal(resilient.list().length, 0);
});

test('createReadingMemoryKnowledgeProvider returns properly shaped KnowledgeSnippet[] and enforces public-only privacy', async () => {
  const store = new ReadingMemoryStore({ storage: createInMemoryStorageAdapter() });
  store.retain({
    kind: 'terminology',
    key: 'sci-fi:sophon',
    title: 'Sophon',
    content: 'Proton unfolded into two dimensions and etched into an AI computer.',
    bookId: 'b1',
    bookTitle: 'The Three-Body Problem',
    tags: ['trisolaris', 'physics'],
  });
  store.retain({
    kind: 'summary',
    key: 'b1:ch1',
    title: 'Chapter 1 Summary',
    content: 'Sophon interference disrupts particle physics accelerators worldwide.',
    bookId: 'b1',
    bookTitle: 'The Three-Body Problem',
  });
  store.retain({
    kind: 'preference',
    key: 'user:citation',
    title: 'Citation Preference',
    content: 'Always cite chapter numbers when discussing Sophon or Trisolaris.',
  });

  const provider = createReadingMemoryKnowledgeProvider(store);
  assert.equal(provider.id, READING_MEMORY_PROVIDER_ID);
  assert.equal(provider.pluginId, READING_MEMORY_PLUGIN_ID);
  assert.equal(provider.label, '阅读记忆');
  assert.equal(provider.privacy, 'public-only');

  const unregister = registerKnowledgeProvider(provider);
  try {
    const publicSnippets = await queryKnowledgeProviders(
      { query: 'Sophon', bookIds: ['b1'], limit: 6, isPrivateContext: false },
      (id) => id === READING_MEMORY_PLUGIN_ID,
    );
    assert.equal(publicSnippets.length, 3);
    for (const snippet of publicSnippets) {
      assert.equal(snippet.providerId, READING_MEMORY_PROVIDER_ID);
      assert.equal(VALID_SNIPPET_KINDS.has(snippet.kind), true);
      assert.ok(snippet.id && snippet.title && snippet.content);
      assert.ok(typeof snippet.score === 'number' && snippet.score > 0 && snippet.score <= 0.99);
      assert.ok(snippet.metadata && typeof snippet.metadata.memoryKind === 'string');
    }
    assert.equal(publicSnippets.find((s) => s.title === 'Sophon')?.kind, 'glossary');
    assert.equal(publicSnippets.find((s) => s.title === 'Chapter 1 Summary')?.kind, 'note');
    assert.equal(publicSnippets.find((s) => s.title === 'Citation Preference')?.kind, 'custom');

    // Private context: provider is skipped by microkernel AND direct search returns [].
    const privateKernelSnippets = await queryKnowledgeProviders(
      { query: 'Sophon', isPrivateContext: true },
      (id) => id === READING_MEMORY_PLUGIN_ID,
    );
    assert.deepEqual(privateKernelSnippets, []);
    assert.deepEqual(await provider.search({ query: 'Sophon', isPrivateContext: true }), []);

    // Aborted signal returns [].
    const ac = new AbortController();
    ac.abort();
    assert.deepEqual(await provider.search({ query: 'Sophon', signal: ac.signal }), []);
  } finally {
    unregister();
  }
});

test('createReadingMemoryToolProvider enforces privacy for private books/contexts and supports remember + forget for public books', async () => {
  const publicBook = makeBook({ id: 'pub-1', title: 'Meditations', isPrivate: false });
  const privateBook = makeBook({ id: 'priv-1', title: 'Secret Journal', isPrivate: true });
  const store = new ReadingMemoryStore({
    storage: createInMemoryStorageAdapter(),
    isPrivateBookId: (id) => id === 'priv-1',
  });

  const provider = createReadingMemoryToolProvider(store);
  assert.equal(provider.id, READING_MEMORY_TOOL_PROVIDER_ID);
  assert.equal(provider.pluginId, READING_MEMORY_PLUGIN_ID);

  const contributions = await provider.load();
  assert.deepEqual(
    contributions.map((c) => c.name),
    ['remember_reading_insight', 'forget_reading_insight'],
  );
  for (const c of contributions) {
    assert.equal(c.privacy, 'public-only');
    assert.equal(c.riskLevel, 'write-reversible');
    assert.equal(c.requiresApproval, false);
  }

  // Verify composeAgentTools hides both tools in private context and exposes metadata in public context.
  const { host: publicHost, recordedActions } = makeToolHost({
    visibleBooks: [publicBook],
    books: [publicBook, privateBook],
  });
  const privateComposed = composeAgentTools({}, contributions, publicHost, {
    isPrivateContext: true,
  });
  assert.deepEqual(Object.keys(privateComposed.tools), []);

  const publicComposed = composeAgentTools({}, contributions, publicHost, {
    isPrivateContext: false,
  });
  assert.deepEqual(
    Object.keys(publicComposed.tools).sort(),
    ['forget_reading_insight', 'remember_reading_insight'],
  );
  assert.equal(publicComposed.meta.remember_reading_insight?.riskLevel, 'write-reversible');
  assert.equal(publicComposed.meta.remember_reading_insight?.requiresApproval, false);
  assert.equal(publicComposed.meta.forget_reading_insight?.riskLevel, 'write-reversible');
  assert.equal(publicComposed.meta.forget_reading_insight?.requiresApproval, false);

  const rememberTool = publicComposed.tools.remember_reading_insight;
  const forgetTool = publicComposed.tools.forget_reading_insight;

  // 1. Refuses target book flagged private in host.books / store.isPrivateBookId.
  const privTargetRes = JSON.parse(
    await rememberTool.execute({
      kind: 'fact',
      title: 'Private entry',
      content: 'Should not be saved.',
      book_id: 'priv-1',
    }),
  );
  assert.equal(privTargetRes.stored, false);
  assert.equal(privTargetRes.reason, 'private_book_excluded');
  assert.equal(store.list().length, 0);

  // 2. Refuses unknown/hidden book_id not in visibleBooks.
  const hiddenTargetRes = JSON.parse(
    await rememberTool.execute({
      kind: 'fact',
      title: 'Hidden book entry',
      content: 'Not in visible scope.',
      book_id: 'nonexistent-book',
    }),
  );
  assert.equal(hiddenTargetRes.stored, false);
  assert.equal(hiddenTargetRes.reason, 'book_not_visible');
  assert.equal(store.list().length, 0);

  // 3. Refuses when active book on host is private (`host.book.isPrivate === true`).
  const { host: activePrivateHost } = makeToolHost({
    visibleBooks: [privateBook],
    book: privateBook,
    resolveBook: () => privateBook,
  });
  const activePrivateTools = composeAgentTools({}, contributions, activePrivateHost, {
    isPrivateContext: false,
  }).tools;
  const activePrivRes = JSON.parse(
    await activePrivateTools.remember_reading_insight.execute({
      kind: 'preference',
      title: 'Any insight',
      content: 'Blocked because active book is private.',
    }),
  );
  assert.equal(activePrivRes.stored, false);
  assert.equal(activePrivRes.reason, 'private_book_excluded');
  assert.equal(store.list().length, 0);

  // 4. Succeeds for a public book (resolving by title) and records action.
  const pubRes = JSON.parse(
    await rememberTool.execute({
      kind: 'theme',
      key: 'stoicism:inner-citadel',
      title: 'The Inner Citadel',
      content: 'Retreat into rational mindfulness amid external turmoil.',
      book_id: 'Meditations',
      tags: ['Stoicism', 'Mindfulness'],
    }),
  );
  assert.equal(pubRes.stored, true);
  assert.equal(pubRes.action, 'created');
  assert.equal(pubRes.entry.book_id, 'pub-1');
  assert.equal(pubRes.entry.book_title, 'Meditations');
  assert.equal(recordedActions.length, 1);

  // 5. Succeeds for global preference without book_id.
  const prefRes = JSON.parse(
    await rememberTool.execute({
      kind: 'preference',
      key: 'user:summary-format',
      title: 'Bullet-point chapter summaries',
      content: 'Prefer 3-5 concise bullets followed by one reflection question.',
    }),
  );
  assert.equal(prefRes.stored, true);
  assert.equal(prefRes.entry.book_id, undefined);
  assert.equal(store.list().length, 2);

  // 6. forget_reading_insight removes saved memory by key and by id.
  const forgetByKey = JSON.parse(
    await forgetTool.execute({ id_or_key: 'stoicism:inner-citadel' }),
  );
  assert.equal(forgetByKey.forgotten, true);
  assert.equal(store.list().length, 1);

  const forgetById = JSON.parse(
    await forgetTool.execute({ id_or_key: prefRes.entry.id }),
  );
  assert.equal(forgetById.forgotten, true);
  assert.equal(store.list().length, 0);

  // 7. forget_reading_insight refuses in active private host context.
  const forgetInPrivate = JSON.parse(
    await activePrivateTools.forget_reading_insight.execute({ id_or_key: 'anything' }),
  );
  assert.equal(forgetInPrivate.forgotten, false);
  assert.equal(forgetInPrivate.reason, 'private_book_excluded');

  // Also test registerAgentToolProvider / loadAgentToolContributions round-trip.
  const unregisterTools = registerAgentToolProvider(provider);
  try {
    const loaded = await loadAgentToolContributions((id) => id === READING_MEMORY_PLUGIN_ID);
    assert.deepEqual(
      loaded.map((c) => `${c.pluginId}:${c.name}`),
      [
        `${READING_MEMORY_PLUGIN_ID}:remember_reading_insight`,
        `${READING_MEMORY_PLUGIN_ID}:forget_reading_insight`,
      ],
    );
  } finally {
    unregisterTools();
  }
});

test('registerAiPluginCore wires Reading Memory knowledge.provider and agent.tools into PlipPluginContext with clean disposal', async () => {
  const testPluginId = 'test.ai.reading-memory-wiring';
  const ctx = createPluginContext(testPluginId);
  try {
    registerAiPluginCore(ctx, {
      loadReaderDrawers: () => [],
      KnowledgeBaseSettingsComponent: () => null,
    });

    const publicProviders = resolveKnowledgeProviders(false, (id) => id === testPluginId);
    const providerIds = publicProviders.map((p) => p.id);
    assert.ok(providerIds.includes(READING_MEMORY_PROVIDER_ID));
    assert.ok(providerIds.includes('ai.library-wiki'));
    assert.equal(publicProviders.every((p) => p.privacy === 'public-only'), true);

    // Never exposed in private context.
    assert.deepEqual(resolveKnowledgeProviders(true, (id) => id === testPluginId), []);

    // Agent tools registered & clamped to public-only.
    const tools = await loadAgentToolContributions((id) => id === testPluginId);
    const toolNames = tools.map((t) => t.name);
    assert.ok(toolNames.includes('remember_reading_insight'));
    assert.ok(toolNames.includes('forget_reading_insight'));
    assert.ok(toolNames.includes('wiki_search_pages'));
    assert.ok(toolNames.includes('search_past_conversations'));
    assert.equal(tools.every((t) => t.privacy === 'public-only'), true);
  } finally {
    ctx.dispose();
  }

  // Disposal cleanly unregisters both slots.
  assert.deepEqual(resolveKnowledgeProviders(false, (id) => id === testPluginId), []);
  assert.deepEqual(await loadAgentToolContributions((id) => id === testPluginId), []);
  assert.equal(normalizeMemoryKey('Test: Key / Value!'), 'test:key/value');
});
