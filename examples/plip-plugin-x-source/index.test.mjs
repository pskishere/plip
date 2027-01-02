import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parsePlipUiSpec } from '../../src/core/plugins/declarativeUi.ts';
import { normalizeExternalKnowledgeResult, validateSourceManifest } from '../../src/core/plugins/sourceProtocol.ts';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const ENTRY_CODE = readFileSync(join(PLUGIN_DIR, 'index.js'), 'utf8');
const MANIFEST_JSON = JSON.parse(readFileSync(join(PLUGIN_DIR, 'manifest.json'), 'utf8'));

function loadPluginWithHost({ fetchHandler, settings = {}, hasSecret = false } = {}) {
  const storage = new Map();
  const requests = [];
  const logs = [];

  const host = {
    http: {
      async fetch(req) {
        requests.push(req);
        if (typeof fetchHandler === 'function') {
          return fetchHandler(req);
        }
        return { status: 404, url: req.url, headers: {}, bodyText: '{}' };
      },
    },
    settings: {
      async get(key) {
        return key in settings ? settings[key] : null;
      },
      async getAll() {
        return { ...settings };
      },
      async hasSecret(key) {
        return key === 'apiKey' ? Boolean(hasSecret) : false;
      },
    },
    storage: {
      async get(key) {
        return storage.has(key) ? storage.get(key) : null;
      },
      async set(key, value) {
        storage.set(key, String(value));
      },
      async remove(key) {
        storage.delete(key);
      },
    },
    log: {
      info: (msg) => logs.push(['info', msg]),
      warn: (msg) => logs.push(['warn', msg]),
      error: (msg) => logs.push(['error', msg]),
    },
  };

  const moduleObj = { exports: {} };
  const fn = vm.runInNewContext(
    `(function(host, module, exports) {\n"use strict";\n${ENTRY_CODE}\nreturn module.exports;\n})`,
    { URL, URLSearchParams, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise },
    { filename: 'community.x-source/index.js' },
  );
  const exportsObj = fn(host, moduleObj, moduleObj.exports);
  return { exportsObj, requests, storage, logs };
}

test('manifest.json passes Plip source manifest validation', () => {
  const res = validateSourceManifest(MANIFEST_JSON);
  assert.equal(res.ok, true);
  assert.equal(res.manifest.id, 'community.x-source');
  assert.deepEqual(res.manifest.capabilities, ['knowledge-source', 'declarative-ui']);
});

test('extracts full X Article Draft.js blocks + MARKDOWN entity into importable Markdown', async () => {
  const longParagraph = 'Agent harness engineering requires explicit tool risk policies, deterministic compaction, and verifiable citations across every step of execution. '.repeat(6);
  const { exportsObj, requests } = loadPluginWithHost({
    fetchHandler: async (req) => {
      if (req.url.includes('/2/thread/1900000000000000001')) {
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            code: 200,
            status: {
              type: 'status',
              id: '1900000000000000001',
              url: 'https://x.com/karpathy/status/1900000000000000001',
              text: 'Published a deep dive on agent harnesses.',
              created_timestamp: 1767225600,
              likes: 4200,
              bookmarks: 1850,
              reposts: 920,
              views: 310000,
              author: { name: 'Andrej Karpathy', screen_name: 'karpathy' },
              article: {
                id: 'art_1',
                title: 'Practical Agent Harness Engineering',
                preview_text: 'How to make coding and reading agents reliable.',
                content: {
                  blocks: [
                    { key: 'b1', type: 'header-one', text: 'Why Harnesses Matter', data: {}, inlineStyleRanges: [], entityRanges: [] },
                    { key: 'b2', type: 'unstyled', text: longParagraph, data: {}, inlineStyleRanges: [], entityRanges: [] },
                    { key: 'b3', type: 'unordered-list-item', text: 'Gate writes behind explicit user approval', data: {}, inlineStyleRanges: [], entityRanges: [] },
                    { key: 'b4', type: 'atomic', text: ' ', data: {}, inlineStyleRanges: [], entityRanges: [{ key: 0, offset: 0, length: 1 }] },
                  ],
                  entityMap: [
                    {
                      key: '0',
                      value: {
                        type: 'MARKDOWN',
                        mutability: 'Mutable',
                        data: { entityKey: '0', markdown: '```ts\nconst policy = { requiresApproval: true };\n```' },
                      },
                    },
                  ],
                },
              },
            },
            thread: [],
          }),
        };
      }
      return { status: 404, url: req.url, headers: {}, bodyText: '{}' };
    },
  });

  const raw = await exportsObj.searchKnowledge({
    query: 'https://x.com/karpathy/status/1900000000000000001',
    limit: 5,
    locale: 'zh-CN',
  });
  const normalized = normalizeExternalKnowledgeResult(raw, 5);
  assert.equal(requests.length, 1);
  assert.equal(normalized.items.length, 1);
  assert.match(normalized.items[0].title, /\[x-article\] Practical Agent Harness Engineering/);
  assert.match(normalized.items[0].content, /IMPORTABLE: YES \(suggested content_kind=x-article\)/);
  assert.match(normalized.items[0].content, /# Why Harnesses Matter/);
  assert.match(normalized.items[0].content, /requiresApproval: true/);
  assert.equal(normalized.items[0].url, 'https://x.com/karpathy/status/1900000000000000001');
});

test('unrolls same-author thread while ignoring replies from other users and distinguishes short tweets', async () => {
  const part1 = '1/ Let us break down why local-first knowledge tools outperform cloud-only readers when combined with hybrid FTS5 and vector search. '.repeat(2);
  const part2 = '2/ Keeping embeddings and annotations in SQLite means privacy boundaries are enforced locally without leaking private books to external APIs. '.repeat(2);
  const shortText = 'Just shipped a quick bugfix! Coffee time.';

  const { exportsObj } = loadPluginWithHost({
    fetchHandler: async (req) => {
      if (req.url.includes('/2/thread/1900000000000000002')) {
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            code: 200,
            status: {
              type: 'status',
              id: '1900000000000000002',
              url: 'https://x.com/alice/status/1900000000000000002',
              text: part1,
              likes: 640,
              author: { name: 'Alice', screen_name: 'alice' },
            },
            thread: [
              {
                type: 'status',
                id: '1900000000000000002',
                url: 'https://x.com/alice/status/1900000000000000002',
                text: part1,
                author: { name: 'Alice', screen_name: 'alice' },
              },
              {
                type: 'status',
                id: '1900000000000000099',
                text: 'Random reply from someone else that must be ignored',
                author: { name: 'Random', screen_name: 'random_reply' },
              },
              {
                type: 'status',
                id: '1900000000000000003',
                text: part2,
                author: { name: 'Alice', screen_name: 'alice' },
              },
            ],
          }),
        };
      }
      if (req.url.includes('/2/thread/1900000000000000004')) {
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            code: 200,
            status: {
              type: 'status',
              id: '1900000000000000004',
              url: 'https://x.com/bob/status/1900000000000000004',
              text: shortText,
              likes: 12,
              author: { name: 'Bob', screen_name: 'bob' },
            },
            thread: [],
          }),
        };
      }
      return { status: 404, url: req.url, headers: {}, bodyText: '{}' };
    },
  });

  const threadRes = await exportsObj.searchKnowledge({
    query: 'https://x.com/alice/status/1900000000000000002',
    limit: 5,
    locale: 'zh-CN',
  });
  assert.equal(threadRes.items.length, 1);
  assert.match(threadRes.items[0].title, /\[long-thread\]/);
  assert.match(threadRes.items[0].content, /IMPORTABLE: YES \(suggested content_kind=long-thread\)/);
  assert.match(threadRes.items[0].content, /### Part 2/);
  assert.equal(threadRes.items[0].content.includes('Random reply from someone else'), false);

  const shortRes = await exportsObj.searchKnowledge({
    query: 'https://x.com/bob/status/1900000000000000004',
    limit: 5,
    locale: 'zh-CN',
  });
  assert.equal(shortRes.items.length, 1);
  assert.match(shortRes.items[0].title, /\[short-tweet\]/);
  assert.match(shortRes.items[0].content, /IMPORTABLE: NO/);
});

test('expands t.co links to external article URLs and respects includeShortTweets=false on @handle lookup', async () => {
  const { exportsObj } = loadPluginWithHost({
    settings: { includeShortTweets: false },
    fetchHandler: async (req) => {
      if (req.url.includes('/2/profile/simonw/articles')) {
        return { status: 200, url: req.url, headers: {}, bodyText: JSON.stringify({ code: 200, results: [] }) };
      }
      if (req.url.includes('/2/profile/simonw/statuses')) {
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            code: 200,
            results: [
              {
                type: 'status',
                id: '201',
                url: 'https://x.com/simonw/status/201',
                text: 'Wrote up a full technical guide: https://t.co/abc123',
                likes: 320,
                author: { name: 'Simon Willison', screen_name: 'simonw' },
                raw_text: {
                  text: 'Wrote up a full technical guide: https://t.co/abc123',
                  facets: [
                    {
                      type: 'url',
                      original: 'https://t.co/abc123',
                      replacement: 'https://simonwillison.net/2026/Dec/agent-patterns/',
                      display: 'simonwillison.net/2026/Dec/agent-patterns/',
                    },
                  ],
                },
              },
              {
                type: 'status',
                id: '202',
                url: 'https://x.com/simonw/status/202',
                text: 'Short casual status update without links.',
                likes: 10,
                author: { name: 'Simon Willison', screen_name: 'simonw' },
              },
            ],
          }),
        };
      }
      return { status: 404, url: req.url, headers: {}, bodyText: '{}' };
    },
  });

  const res = await exportsObj.searchKnowledge({ query: '@simonw', limit: 10, locale: 'zh-CN' });
  assert.equal(res.items.length, 1);
  assert.match(res.items[0].title, /\[external-article\]/);
  assert.equal(res.items[0].url, 'https://simonwillison.net/2026/Dec/agent-patterns/');
  assert.match(res.items[0].content, /IMPORTABLE: YES \(suggested content_kind=web-article\)/);
});

test('supports optional X API v2 Bearer search and TwitterAPI-compat X-API-Key search with declarative auth', async () => {
  const { exportsObj: v2Plugin, requests: v2Requests } = loadPluginWithHost({
    settings: { searchMode: 'hybrid', minLikes: 50 },
    hasSecret: true,
    fetchHandler: async (req) => {
      if (req.url.startsWith('https://api.x.com/2/tweets/search/recent')) {
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            data: [
              {
                id: '301',
                author_id: 'u1',
                text: 'Short low-like tweet',
                public_metrics: { like_count: 5 },
              },
              {
                id: '302',
                author_id: 'u1',
                text: 'Truncated preview...',
                note_tweet: {
                  text: 'A comprehensive architecture breakdown of modern retrieval augmented generation systems, covering hybrid BM25 lexical scoring, reciprocal rank fusion, reranking thresholds, and deterministic citation checking. '.repeat(3),
                  entities: {
                    urls: [
                      {
                        url: 'https://t.co/xyz',
                        expanded_url: 'https://engineering.example.com/rag-guide',
                        unwound: { url: 'https://engineering.example.com/rag-guide', title: 'RAG Engineering Guide' },
                      },
                    ],
                  },
                },
                public_metrics: { like_count: 420, bookmark_count: 190 },
                created_at: '2026-12-30T10:00:00Z',
              },
            ],
            includes: {
              users: [{ id: 'u1', name: 'Dev Lead', username: 'devlead' }],
            },
          }),
        };
      }
      return { status: 404, url: req.url, headers: {}, bodyText: '{}' };
    },
  });

  const v2Res = await v2Plugin.searchKnowledge({ query: 'RAG architecture', limit: 5, locale: 'en' });
  assert.equal(v2Requests[0].auth.kind, 'bearer');
  assert.equal(v2Requests[0].auth.secretKey, 'apiKey');
  assert.equal(v2Res.items.length, 1);
  assert.match(v2Res.items[0].title, /\[long-thread\]/);
  assert.match(v2Res.items[0].content, /engineering\.example\.com\/rag-guide/);

  const { exportsObj: compatPlugin, requests: compatRequests } = loadPluginWithHost({
    settings: { searchMode: 'twitterapi-compat', minLikes: 100 },
    hasSecret: true,
    fetchHandler: async (req) => {
      if (req.url.startsWith('https://api.twitterapi.io/twitter/tweet/advanced_search')) {
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            tweets: [
              {
                id: '401',
                url: 'https://x.com/researcher/status/401',
                text: 'New paper on memory architectures https://t.co/paper',
                likeCount: 550,
                bookmarkCount: 220,
                author: { name: 'Researcher', userName: 'researcher' },
                entities: {
                  urls: [{ url: 'https://t.co/paper', expanded_url: 'https://arxiv.org/abs/2612.00001' }],
                },
              },
            ],
          }),
        };
      }
      return { status: 404, url: req.url, headers: {}, bodyText: '{}' };
    },
  });

  const compatRes = await compatPlugin.searchKnowledge({ query: 'memory architecture', limit: 5, locale: 'zh-CN' });
  assert.equal(compatRequests[0].auth.kind, 'header');
  assert.equal(compatRequests[0].auth.headerName, 'X-API-Key');
  assert.equal(compatRes.items.length, 1);
  assert.equal(compatRes.items[0].url, 'https://arxiv.org/abs/2612.00001');
});

test('renderCard returns validated PlipUiSpec and never emits import CTA when only short tweets exist', async () => {
  const { exportsObj } = loadPluginWithHost({
    fetchHandler: async (req) => {
      if (req.url.includes('/2/thread/501')) {
        return {
          status: 200,
          url: req.url,
          headers: {},
          bodyText: JSON.stringify({
            code: 200,
            status: {
              type: 'status',
              id: '501',
              url: 'https://x.com/shortuser/status/501',
              text: 'Hello world, quick short tweet!',
              author: { name: 'Short User', screen_name: 'shortuser' },
            },
            thread: [],
          }),
        };
      }
      return { status: 404, url: req.url, headers: {}, bodyText: '{}' };
    },
  });

  // 1. Empty state card
  const emptyCard = await exportsObj.renderCard({ surface: 'agent-tool', locale: 'zh-CN' });
  assert.equal(parsePlipUiSpec(emptyCard.spec).ok, true);

  // 2. Short-tweet-only card must NOT include an import CTA
  const shortCard = await exportsObj.renderCard({
    surface: 'agent-tool',
    query: 'https://x.com/shortuser/status/501',
    locale: 'zh-CN',
  });
  const parsed = parsePlipUiSpec(shortCard.spec);
  assert.equal(parsed.ok, true);
  const serialized = JSON.stringify(shortCard.spec);
  assert.equal(serialized.includes('导入首篇长文'), false);
  assert.match(serialized, /短推不入库/);
});
