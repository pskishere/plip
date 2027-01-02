import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import {
  buildBookOverviewSections,
  evaluateLongFormBodyText,
  LONG_BOOK_HIERARCHY_THRESHOLD,
  runReadingAgent,
} from './agentEngine.ts';
import { parsePlipUiSpec } from '../../core/plugins/declarativeUi.ts';
import { registerKnowledgeProvider } from '../../core/plugins/hostSlots.ts';
import { registerAgentToolProvider } from '../../core/plugins/agentTools.ts';
import { AgentCheckpointStore, createMemoryCheckpointAdapter } from './harness/checkpoint.ts';
import { clearRememberedSourceBookHits } from '../../lib/native/agentSourcePlugins.ts';
import { DEFAULT_AI_SETTINGS, DEFAULT_READER_SETTINGS } from '../../types/book.ts';

const MOCK_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};

function makeBook(overrides = {}) {
  return {
    id: 'b1',
    title: 'The Three-Body Problem',
    author: 'Cixin Liu',
    format: 'epub',
    fileName: 'three-body.epub',
    fileSize: 1024,
    coverTheme: 'indigo',
    totalChapters: 3,
    totalChars: 12000,
    toc: [
      { index: 0, title: 'Chapter 1: Silent Spring', level: 1, charCount: 4000 },
      { index: 1, title: 'Chapter 2: Red Coast', level: 1, charCount: 4000 },
      { index: 2, title: 'Chapter 3: Dark Forest', level: 1, charCount: 4000 },
    ],
    group: '',
    isPrivate: false,
    addedAt: 1_700_000_000_000,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 15 },
    readingSeconds: 600,
    finished: false,
    ...overrides,
  };
}

function makeAgentCtx(overrides = {}) {
  const publicBook = makeBook();
  const privateBook = makeBook({
    id: 'priv-1',
    title: 'Private Personal Diary',
    author: 'Me',
    isPrivate: true,
  });
  return {
    books: [publicBook, privateBook],
    annotations: [],
    dailyStats: [],
    readerSettings: { ...DEFAULT_READER_SETTINGS },
    aiSettings: { ...DEFAULT_AI_SETTINGS, webSearchEnabled: false },
    notesEnabled: false,
    webSearchEnabled: false,
    sourcePluginBridge: {
      listEnabledPlugins: async () => [],
      searchBooks: async () => {
        throw new Error('unexpected searchBooks');
      },
      downloadAndImportBook: async () => {
        throw new Error('unexpected downloadAndImportBook');
      },
      lookupDictionary: async () => null,
      exportBookNotes: async () => ({ ok: false, errorCode: 'unavailable' }),
    },
    scopeBookId: 'all',
    onOpenBook: async () => true,
    onStartListening: async () => ({ status: 'playing' }),
    onToggleAudioPlay: async () => ({ status: 'paused' }),
    onSetAudioRate: () => {},
    onSetEdgeVoice: () => {},
    onSetSleepTimer: () => {},
    onUpdateReaderSettings: () => {},
    onAnnotationsMutated: async () => {},
    ...overrides,
  };
}

function extractMessageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return '';
}

function toolNamesOf(doStreamOptions) {
  return (doStreamOptions.tools ?? []).map((t) => t.name).sort();
}

function systemTextOf(doStreamOptions) {
  return (doStreamOptions.prompt ?? [])
    .filter((m) => m.role === 'system')
    .map(extractMessageText)
    .join('\n');
}

function toolResultsInPrompt(doStreamOptions) {
  const results = [];
  for (const message of doStreamOptions.prompt ?? []) {
    if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'tool-result') {
        const raw = part.output?.type === 'text'
          ? part.output.value
          : typeof part.output === 'string'
            ? part.output
            : JSON.stringify(part.output ?? '');
        results.push({ toolName: part.toolName, text: raw });
      }
    }
  }
  return results;
}

test('search_knowledge_providers discovers dynamic providers, records EvidenceStore + checkpoint, and hides in private/none/empty contexts', async () => {
  // 1. Zero knowledge providers registered -> tool omitted cleanly (zero schema overhead).
  const emptyRunTools = [];
  const emptyModel = new MockLanguageModelV3({
    doStream: async (options) => {
      emptyRunTools.push(toolNamesOf(options));
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't0' },
            { type: 'text-delta', id: 't0', delta: '直接回答。' },
            { type: 'text-end', id: 't0' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  await runReadingAgent({
    prompt: '你好',
    history: [],
    ctx: makeAgentCtx(),
    onStepsChange: () => {},
    modelConfigOverride: { model: emptyModel, maxRetries: 0 },
  });
  assert.equal(emptyRunTools[0].includes('search_knowledge_providers'), false);

  // 2. Register dynamic knowledge providers (two enabled + one disabled).
  const providerCalls = [];
  const cleanups = [
    registerKnowledgeProvider({
      id: 'kp.glossary',
      pluginId: 'plugin.glossary',
      label: 'Sci-Fi Glossary',
      order: 10,
      privacy: 'public-only',
      search: async (q) => {
        providerCalls.push({ id: 'kp.glossary', query: q.query, bookIds: q.bookIds, isPrivateContext: q.isPrivateContext });
        return [
          {
            id: 'g1',
            providerId: 'kp.glossary',
            kind: 'glossary',
            title: 'Dark Forest Hypothesis',
            content: 'Cosmic sociology theorem explaining why alien civilizations stay silent.',
            bookId: 'b1',
            bookTitle: 'The Three-Body Problem',
            score: 0.94,
          },
          // Defensively ensure a snippet tagged with a private book is filtered out by agentEngine.
          {
            id: 'g-priv-leak',
            providerId: 'kp.glossary',
            kind: 'note',
            title: 'Leaked Private Note',
            content: 'MUST_BE_FILTERED_OUT',
            bookId: 'priv-1',
          },
        ];
      },
    }),
    registerKnowledgeProvider({
      id: 'kp.vocab',
      pluginId: 'plugin.vocab',
      label: () => 'Personal Vocabulary',
      order: 20,
      privacy: 'all',
      search: async (q) => {
        providerCalls.push({ id: 'kp.vocab', query: q.query, bookIds: q.bookIds, isPrivateContext: q.isPrivateContext });
        return [
          {
            id: 'v1',
            providerId: 'kp.vocab',
            kind: 'vocabulary',
            title: 'Sophon',
            content: 'Proton unfolded into two dimensions and etched into a supercomputer.',
          },
        ];
      },
    }),
    registerKnowledgeProvider({
      id: 'kp.disabled',
      pluginId: 'plugin.disabled',
      label: 'Disabled Source',
      order: 5,
      privacy: 'all',
      search: () => {
        providerCalls.push({ id: 'kp.disabled' });
        return [{ id: 'd1', providerId: 'kp.disabled', kind: 'custom', title: 'Nope', content: 'Should never run' }];
      },
    }),
  ];

  try {
    const checkpointStore = new AgentCheckpointStore(createMemoryCheckpointAdapter());
    const runId = 'run_kp_public';
    let approvalCalls = 0;
    let step = 0;
    const capturedOptions = [];
    const capturedSteps = [];

    const publicModel = new MockLanguageModelV3({
      doStream: async (options) => {
        capturedOptions.push(options);
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'kp-call-1',
                  toolName: 'search_knowledge_providers',
                  input: JSON.stringify({ query: 'dark forest', book_id: 'b1', limit: 6 }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tk1' },
              { type: 'text-delta', id: 'tk1', delta: '根据知识源，黑暗森林假说解释了宇宙文明保持沉默的原因，而智子是蚀刻在质子上的超级计算机。' },
              { type: 'text-end', id: 'tk1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    const result = await runReadingAgent({
      prompt: '查一下已注册知识源里的黑暗森林和智子词条',
      history: [],
      ctx: makeAgentCtx({
        isPluginEnabled: (id) => id !== 'plugin.disabled',
      }),
      onStepsChange: (steps) => {
        capturedSteps.length = 0;
        capturedSteps.push(...steps);
      },
      runId,
      checkpointStore,
      // Even with a deny-all approvalHandler, search_knowledge_providers is read-only and auto-approved!
      approvalHandler: async (req) => {
        approvalCalls += 1;
        return {
          approved: false,
          ticketId: req.ticketId,
          canonicalArgsHash: req.canonicalArgsHash,
          reason: 'denied',
          decidedAt: Date.now(),
        };
      },
      modelConfigOverride: { model: publicModel, maxRetries: 0 },
    });

    assert.equal(toolNamesOf(capturedOptions[0]).includes('search_knowledge_providers'), true);
    assert.match(systemTextOf(capturedOptions[0]), /Sci-Fi Glossary/);
    assert.match(systemTextOf(capturedOptions[0]), /Personal Vocabulary/);
    assert.equal(systemTextOf(capturedOptions[0]).includes('Disabled Source'), false);
    assert.equal(approvalCalls, 0);

    // Enabled providers ran with filtered bookIds; disabled provider never ran.
    assert.deepEqual(
      providerCalls.map((c) => c.id),
      ['kp.glossary', 'kp.vocab'],
    );
    assert.deepEqual(providerCalls[0].bookIds, ['b1']);
    assert.equal(providerCalls[0].isPrivateContext, false);

    // Tool result returned both public snippets and stripped the private-book leak.
    const toolResults = toolResultsInPrompt(capturedOptions[1]);
    assert.equal(toolResults.length, 1);
    const parsedToolResult = JSON.parse(toolResults[0].text);
    assert.equal(parsedToolResult.ok, true);
    assert.equal(parsedToolResult.count, 2);
    assert.deepEqual(
      parsedToolResult.snippets.map((s) => s.evidence_id),
      ['knowledge:1', 'knowledge:2'],
    );
    assert.equal(toolResults[0].text.includes('MUST_BE_FILTERED_OUT'), false);

    // Tracer step uses the localized label for search_knowledge_providers.
    assert.equal(capturedSteps.some((s) => s.toolName === 'search_knowledge_providers' && s.toolLabel === '检索已注册知识源'), true);

    // Checkpoint persisted EvidenceStore knowledge evidence IDs cleanly.
    const ckpt = checkpointStore.load(runId);
    assert.ok(ckpt);
    assert.equal(ckpt.status, 'completed');
    assert.equal(ckpt.scopeBookId, 'all');
    assert.deepEqual(ckpt.evidenceIds, ['knowledge:1', 'knowledge:2']);
    assert.match(result.content, /黑暗森林/);

    // 3. Strict hiding in private book context (even for providers with privacy: 'all').
    providerCalls.length = 0;
    const privateRunTools = [];
    const privateRunId = 'run_kp_private';
    const privateModel = new MockLanguageModelV3({
      doStream: async (options) => {
        privateRunTools.push(toolNamesOf(options));
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tp' },
              { type: 'text-delta', id: 'tp', delta: '私密模式直接作答。' },
              { type: 'text-end', id: 'tp' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '总结这本私密日记',
      history: [],
      ctx: makeAgentCtx({ scopeBookId: 'priv-1' }),
      onStepsChange: () => {},
      runId: privateRunId,
      checkpointStore,
      modelConfigOverride: { model: privateModel, maxRetries: 0 },
    });
    assert.equal(privateRunTools[0].includes('search_knowledge_providers'), false);
    assert.deepEqual(providerCalls, []);
    const privateCkpt = checkpointStore.load(privateRunId);
    assert.equal(privateCkpt?.isPrivateContext, true);
    assert.equal(privateCkpt?.userPrompt, undefined);
    assert.deepEqual(privateCkpt?.evidenceIds, []);

    // 4. Strict hiding when scopeBookId === 'none'.
    const noneRunTools = [];
    const noneModel = new MockLanguageModelV3({
      doStream: async (options) => {
        noneRunTools.push(toolNamesOf(options));
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tn' },
              { type: 'text-delta', id: 'tn', delta: '通用模式直接作答。' },
              { type: 'text-end', id: 'tn' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '随便聊聊',
      history: [],
      ctx: makeAgentCtx({ scopeBookId: 'none' }),
      onStepsChange: () => {},
      modelConfigOverride: { model: noneModel, maxRetries: 0 },
    });
    assert.equal(noneRunTools[0].includes('search_knowledge_providers'), false);
    assert.deepEqual(providerCalls, []);
  } finally {
    for (const dispose of cleanups) dispose();
  }
});

test('sourcePluginBridge aiHints surface in system prompt & intent routing, and approvalHandler gates download_book_from_source + export_notes_via_plugin', async () => {
  clearRememberedSourceBookHits();
  try {
    let downloadCalls = 0;
    let exportCalls = 0;
    const hintedPlugins = [
      {
        id: 'plip.open-shelf',
        name: 'OpenShelf',
        hasBookSearch: true,
        hasBookDownload: true,
        hasDictionaryLookup: false,
        hasExportTarget: true,
        supportsAuth: true,
        domains: ['books.example.org'],
        aiHints: {
          summary: '支持按书名与作者检索公版经典电子书',
          keywords: ['古登堡', 'gutenberg'],
          consumesQuota: true,
        },
      },
    ];

    const bridge = {
      listEnabledPlugins: async () => hintedPlugins,
      searchBooks: async ({ pluginId, query }) => ({
        pluginId,
        pluginName: 'OpenShelf',
        site: 'books.example.org',
        hasNext: false,
        items: [
          {
            externalId: 'ext-pp-1',
            title: 'Pride and Prejudice',
            author: 'Jane Austen',
            ext: 'epub',
            sizeText: '1.2 MB',
          },
        ],
      }),
      downloadAndImportBook: async ({ item }) => {
        downloadCalls += 1;
        return {
          ok: true,
          fileName: `${item.title}.epub`,
          title: item.title,
          author: item.author,
        };
      },
      lookupDictionary: async () => null,
      exportBookNotes: async ({ book }) => {
        exportCalls += 1;
        return { ok: true, message: `已导出《${book.title}》笔记` };
      },
    };

    // --- Part A: aiHints keyword triggers source-plugin-only tool pruning + denial blocks download ---
    const denyEvents = [];
    const approvalRequests = [];
    const denyCapturedOptions = [];
    let denyStep = 0;
    const denyDownloadModel = new MockLanguageModelV3({
      doStream: async (options) => {
        denyCapturedOptions.push(options);
        denyStep += 1;
        if (denyStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'sbs-1',
                  toolName: 'search_book_source',
                  input: JSON.stringify({ query: 'Pride and Prejudice', plugin_id: 'plip.open-shelf' }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        if (denyStep === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'dl-1',
                  toolName: 'download_book_from_source',
                  input: JSON.stringify({ external_id: 'ext-pp-1', plugin_id: 'plip.open-shelf' }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'td1' },
              { type: 'text-delta', id: 'td1', delta: '已取消从 OpenShelf 下载《Pride and Prejudice》。' },
              { type: 'text-end', id: 'td1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    const denyResult = await runReadingAgent({
      // Uses declared aiHints.keywords ("古登堡") rather than plugin name ("OpenShelf")!
      prompt: '帮我在古登堡找一下 Pride and Prejudice 并下载',
      history: [],
      ctx: makeAgentCtx({
        sourcePluginBridge: bridge,
        onImportBook: async () => {},
      }),
      onStepsChange: () => {},
      onHarnessEvent: (ev) => denyEvents.push(ev),
      runId: 'run_deny_dl',
      approvalHandler: async (request) => {
        approvalRequests.push(request);
        return {
          approved: false,
          ticketId: request.ticketId,
          canonicalArgsHash: request.canonicalArgsHash,
          reason: '暂不消耗今日下载额度',
          decidedAt: Date.now(),
        };
      },
      modelConfigOverride: { model: denyDownloadModel, maxRetries: 0 },
    });

    // Prompt carries aiHints.summary and quota hint.
    const sysPrompt = systemTextOf(denyCapturedOptions[0]);
    assert.match(sysPrompt, /支持按书名与作者检索公版经典电子书/);
    assert.match(sysPrompt, /\(消耗下载\/调用额度，建议确认\)/);

    // Keyword from aiHints triggered explicit source-plugin routing (library lookup tools pruned).
    const firstTurnTools = toolNamesOf(denyCapturedOptions[0]);
    assert.equal(firstTurnTools.includes('search_book_source'), true);
    assert.equal(firstTurnTools.includes('download_book_from_source'), true);
    assert.equal(firstTurnTools.includes('rag_search_library'), false);
    assert.equal(firstTurnTools.includes('list_library_books'), false);

    // Only download_book_from_source required approval (search_book_source is read-only).
    assert.equal(approvalRequests.length, 1);
    assert.equal(approvalRequests[0].runId, 'run_deny_dl');
    assert.equal(approvalRequests[0].toolName, 'download_book_from_source');
    assert.equal(approvalRequests[0].riskLevel, 'high-risk');
    assert.equal(downloadCalls, 0);
    assert.deepEqual(denyResult.actionsTaken, []);
    assert.equal(
      denyEvents.some((e) => e.type === 'tool_approval_requested' && e.toolName === 'download_book_from_source'),
      true,
    );
    assert.equal(
      denyEvents.some((e) => e.type === 'tool_approval_resolved' && e.toolName === 'download_book_from_source' && e.approved === false),
      true,
    );

    // --- Part B: Approval succeeds once, then checkpoint replay blocks duplicate download ---
    const checkpointStore = new AgentCheckpointStore(createMemoryCheckpointAdapter());
    const approveRunId = 'run_approve_dl';
    let approveCallCount = 0;
    const approveHandler = async (request) => {
      approveCallCount += 1;
      return {
        approved: true,
        ticketId: request.ticketId,
        canonicalArgsHash: request.canonicalArgsHash,
        decidedAt: Date.now(),
      };
    };

    let approveStep = 0;
    const approveModel = new MockLanguageModelV3({
      doStream: async () => {
        approveStep += 1;
        if (approveStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'dl-ok-1',
                  toolName: 'download_book_from_source',
                  input: JSON.stringify({ external_id: 'ext-pp-1', plugin_id: 'plip.open-shelf' }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'ta1' },
              { type: 'text-delta', id: 'ta1', delta: '已将《Pride and Prejudice》导入书架。' },
              { type: 'text-end', id: 'ta1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    const approveResult = await runReadingAgent({
      prompt: '下载古登堡里的第 1 本',
      history: [],
      ctx: makeAgentCtx({
        sourcePluginBridge: bridge,
        onImportBook: async () => {},
      }),
      onStepsChange: () => {},
      runId: approveRunId,
      checkpointStore,
      approvalHandler: approveHandler,
      modelConfigOverride: { model: approveModel, maxRetries: 0 },
    });

    assert.equal(approveCallCount, 1);
    assert.equal(downloadCalls, 1);
    assert.equal(approveResult.actionsTaken.length, 1);
    const savedCkpt = checkpointStore.load(approveRunId);
    assert.ok(savedCkpt && savedCkpt.executedWriteKeys.length === 1);

    // Resuming with the SAME runId + checkpointStore blocks idempotent replay before calling approvalHandler or download!
    const replayEvents = [];
    let replayStep = 0;
    const replayModel = new MockLanguageModelV3({
      doStream: async () => {
        replayStep += 1;
        if (replayStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'dl-replay-1',
                  toolName: 'download_book_from_source',
                  input: JSON.stringify({ external_id: 'ext-pp-1', plugin_id: 'plip.open-shelf' }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tr1' },
              { type: 'text-delta', id: 'tr1', delta: '该书已导入，无需重复下载。' },
              { type: 'text-end', id: 'tr1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '继续上次任务',
      history: [],
      ctx: makeAgentCtx({
        sourcePluginBridge: bridge,
        onImportBook: async () => {},
      }),
      onStepsChange: () => {},
      onHarnessEvent: (ev) => replayEvents.push(ev),
      runId: approveRunId,
      checkpointStore,
      approvalHandler: approveHandler,
      modelConfigOverride: { model: replayModel, maxRetries: 0 },
    });

    assert.equal(downloadCalls, 1);
    assert.equal(approveCallCount, 1);
    assert.equal(
      replayEvents.some((e) => e.type === 'tool_blocked' && e.toolName === 'download_book_from_source' && e.reason === 'idempotent_replay'),
      true,
    );

    // --- Part C: approvalHandler denies export_notes_via_plugin and prevents side effect ---
    const exportEvents = [];
    let exportStep = 0;
    const exportModel = new MockLanguageModelV3({
      doStream: async () => {
        exportStep += 1;
        if (exportStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'exp-1',
                  toolName: 'export_notes_via_plugin',
                  input: JSON.stringify({ book_id: 'b1', plugin_id: 'plip.open-shelf' }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'te1' },
              { type: 'text-delta', id: 'te1', delta: '未执行笔记导出。' },
              { type: 'text-end', id: 'te1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    const exportResult = await runReadingAgent({
      prompt: '把《The Three-Body Problem》的笔记导出到 OpenShelf',
      history: [],
      ctx: makeAgentCtx({ sourcePluginBridge: bridge }),
      onStepsChange: () => {},
      onHarnessEvent: (ev) => exportEvents.push(ev),
      approvalHandler: async (request) => ({
        approved: false,
        ticketId: request.ticketId,
        canonicalArgsHash: request.canonicalArgsHash,
        reason: '取消导出',
        decidedAt: Date.now(),
      }),
      modelConfigOverride: { model: exportModel, maxRetries: 0 },
    });

    assert.equal(exportCalls, 0);
    assert.deepEqual(exportResult.actionsTaken, []);
    assert.equal(
      exportEvents.some((e) => e.type === 'tool_approval_requested' && e.toolName === 'export_notes_via_plugin'),
      true,
    );
    assert.equal(
      exportEvents.some((e) => e.type === 'tool_approval_resolved' && e.toolName === 'export_notes_via_plugin' && e.approved === false),
      true,
    );
  } finally {
    clearRememberedSourceBookHits();
  }
});

test('plugin-contributed tool metadata (riskLevel/requiresApproval) and toolPolicyOverrides are enforced by Harness 2.0', async () => {
  let dangerousExecuted = 0;
  let forbiddenExecuted = 0;

  const unregister = registerAgentToolProvider({
    pluginId: 'plugin.test-policy',
    load: () => [
      {
        name: 'plugin_dangerous_action',
        label: '高风险插件操作',
        privacy: 'public-only',
        riskLevel: 'high-risk',
        requiresApproval: true,
        create: (host) =>
          host.createTool(
            async ({ target }) => {
              dangerousExecuted += 1;
              return JSON.stringify({ ok: true, target });
            },
            {
              name: 'plugin_dangerous_action',
              description: 'Execute a high-risk plugin action',
              schema: z.object({ target: z.string() }),
            },
          ),
      },
      {
        name: 'plugin_overridden_action',
        label: '被宿主禁用的操作',
        privacy: 'public-only',
        riskLevel: 'read',
        create: (host) =>
          host.createTool(
            async () => {
              forbiddenExecuted += 1;
              return JSON.stringify({ ok: true });
            },
            {
              name: 'plugin_overridden_action',
              description: 'Should be blocked by toolPolicyOverrides',
              schema: z.object({}),
            },
          ),
      },
    ],
  });

  try {
    const events = [];
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'p-1',
                  toolName: 'plugin_dangerous_action',
                  input: JSON.stringify({ target: 'remote-sync' }),
                },
                {
                  type: 'tool-call',
                  toolCallId: 'p-2',
                  toolName: 'plugin_overridden_action',
                  input: JSON.stringify({}),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tp1' },
              { type: 'text-delta', id: 'tp1', delta: '两个受限操作均已安全拦截。' },
              { type: 'text-end', id: 'tp1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '执行插件测试操作',
      history: [],
      ctx: makeAgentCtx(),
      onStepsChange: () => {},
      onHarnessEvent: (ev) => events.push(ev),
      toolPolicyOverrides: {
        plugin_overridden_action: { riskLevel: 'forbidden' },
      },
      approvalHandler: async (req) => ({
        approved: false,
        ticketId: req.ticketId,
        canonicalArgsHash: req.canonicalArgsHash,
        reason: '拒绝插件高风险操作',
        decidedAt: Date.now(),
      }),
      modelConfigOverride: { model, maxRetries: 0 },
    });

    assert.equal(dangerousExecuted, 0);
    assert.equal(forbiddenExecuted, 0);
    assert.equal(
      events.some((e) => e.type === 'tool_approval_requested' && e.toolName === 'plugin_dangerous_action' && e.riskLevel === 'high-risk'),
      true,
    );
    assert.equal(
      events.some((e) => e.type === 'tool_blocked' && e.toolName === 'plugin_overridden_action' && e.reason === 'policy_forbidden'),
      true,
    );
  } finally {
    unregister();
  }
});

test('EvidenceStore deduplicates web_search + web_fetch sources and keeps [W1] citations consistent with checkpoint', async () => {
  const checkpointStore = new AgentCheckpointStore(createMemoryCheckpointAdapter());
  const runId = 'run_web_evidence';
  let step = 0;

  const webTransport = {
    search: async ({ query }) => ({
      query,
      provider: 'mock',
      warnings: [],
      results: [
        {
          url: 'https://example.com/articles/rag-2/#intro',
          title: 'RAG 2.0',
          snippet: 'Brief summary.',
          siteName: 'example.com',
          engine: 'mock',
        },
      ],
    }),
    fetchResource: async () => ({
      url: 'https://example.com/articles/rag-2/',
      status: 200,
      contentType: 'text/html',
      charset: 'utf-8',
      html: '<html><head><title>RAG 2.0 Architecture Deep Dive</title></head><body><article><h1>RAG 2.0 Architecture Deep Dive</h1><p>Weighted reciprocal rank fusion improves cross-lingual recall and keeps evidence citations deterministic across rounds.</p></article></body></html>',
    }),
  };

  const model = new MockLanguageModelV3({
    doStream: async () => {
      step += 1;
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'ws-1',
                toolName: 'web_search',
                input: JSON.stringify({ query: 'RAG 2.0 weighted RRF' }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
            ],
          }),
        };
      }
      if (step === 2) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'wf-1',
                toolName: 'web_fetch',
                input: JSON.stringify({ url: 'https://example.com/articles/rag-2/' }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'tw1' },
            { type: 'text-delta', id: 'tw1', delta: '加权 RRF 可提升跨语言检索一致性 [W1]。' },
            { type: 'text-end', id: 'tw1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  const result = await runReadingAgent({
    prompt: '联网搜索 RAG 2.0 加权融合方案',
    history: [],
    ctx: makeAgentCtx({
      webSearchEnabled: true,
      aiSettings: { ...DEFAULT_AI_SETTINGS, webSearchEnabled: true, webSearchProvider: 'auto' },
      webTransport,
    }),
    onStepsChange: () => {},
    runId,
    checkpointStore,
    modelConfigOverride: { model, maxRetries: 0 },
  });

  // Same canonical URL from search (#intro) and fetch (trailing slash) merged into a single [W1] record.
  assert.equal(result.webSources.length, 1);
  assert.equal(result.webSources[0].fetched, true);
  assert.equal(result.webSources[0].title, 'RAG 2.0 Architecture Deep Dive');
  assert.match(result.content, /\[W1\]/);

  const ckpt = checkpointStore.load(runId);
  assert.ok(ckpt);
  assert.equal(ckpt.status, 'completed');
  assert.deepEqual(ckpt.evidenceIds, ['web:1']);
});

test('get_book_overview builds PageIndex-style hierarchical sections on long books (>16 chapters) while preserving legacy fields', async () => {
  // 1. Direct helper test: explicit Part / 卷 headings vs balanced 5-8 chapter arcs.
  const explicitPartsToc = Array.from({ length: 24 }, (_, idx) => {
    const title =
      idx === 0 ? '第一卷 静谧之春'
      : idx === 8 ? '第二卷 红岸基地'
      : idx === 16 ? '第三卷 黑暗森林'
      : `第 ${idx + 1} 章 叙事推进`;
    return { index: idx, title, level: idx % 8 === 0 ? 1 : 2, charCount: 3000 };
  });
  const explicitBook = makeBook({
    id: 'long-parts',
    title: '三体全集',
    totalChapters: 24,
    toc: explicitPartsToc,
    progress: { chapterIndex: 10, blockIndex: 0, scrollRatio: 0, percent: 44 },
  });
  const explicitSections = buildBookOverviewSections(explicitBook);
  assert.equal(explicitSections.length, 3);
  assert.equal(explicitSections[0].grouping, 'explicit_part');
  assert.equal(explicitSections[0].start_chapter, 0);
  assert.equal(explicitSections[0].end_chapter, 7);
  assert.equal(explicitSections[0].chapter_count, 8);
  assert.equal(explicitSections[0].progress_status, 'read');
  assert.equal(explicitSections[1].title, '第二卷 红岸基地');
  assert.equal(explicitSections[1].progress_status, 'current');
  assert.equal(explicitSections[1].current_chapter_in_section, 10);
  assert.equal(explicitSections[2].progress_status, 'unread');

  // 2. End-to-end tool execution on a 24-chapter book without explicit part headings -> balanced 5-8 chapter arcs.
  const flatLongToc = Array.from({ length: 24 }, (_, idx) => ({
    index: idx,
    title: `Chapter ${idx + 1}: Arc Topic ${idx + 1}`,
    level: 1,
    charCount: 3200,
  }));
  const longBook = makeBook({
    id: 'long-flat',
    title: 'Systems Architecture Compendium',
    author: 'Ada Lovelace',
    totalChapters: 24,
    toc: flatLongToc,
    progress: { chapterIndex: 13, blockIndex: 0, scrollRatio: 0, percent: 55 },
  });
  assert.ok(longBook.totalChapters > LONG_BOOK_HIERARCHY_THRESHOLD);

  const chapterLoader = async (bookId, chapterIndex) => ({
    id: `${bookId}:ch:${chapterIndex}`,
    bookId,
    index: chapterIndex,
    title: flatLongToc[chapterIndex]?.title ?? `Chapter ${chapterIndex + 1}`,
    level: 1,
    charCount: 3200,
    blocks: [
      {
        type: 'paragraph',
        text: `Opening lead paragraph for chapter ${chapterIndex + 1} covering design trade-offs and key principles.`,
      },
    ],
  });

  const capturedOptions = [];
  let step = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      capturedOptions.push(options);
      step += 1;
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'ov-1',
                toolName: 'get_book_overview',
                input: JSON.stringify({ book_id: 'long-flat', max_chapters: 10 }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'tov' },
            { type: 'text-delta', id: 'tov', delta: '全书共 24 章，已按结构大纲梳理完成。' },
            { type: 'text-end', id: 'tov' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  await runReadingAgent({
    prompt: '梳理《Systems Architecture Compendium》的整书结构脉络',
    history: [],
    ctx: makeAgentCtx({
      books: [longBook],
      scopeBookId: 'long-flat',
      chapterLoader,
    }),
    onStepsChange: () => {},
    modelConfigOverride: { model, maxRetries: 0 },
  });

  const toolResults = toolResultsInPrompt(capturedOptions[1]);
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].toolName, 'get_book_overview');
  const overview = JSON.parse(toolResults[0].text);

  // Backward-compatible legacy fields preserved intact.
  assert.equal(overview.book_id, 'long-flat');
  assert.equal(overview.book_title, 'Systems Architecture Compendium');
  assert.equal(overview.author, 'Ada Lovelace');
  assert.equal(overview.total_chapters, 24);
  assert.ok(Array.isArray(overview.chapters) && overview.chapters.length > 0 && overview.chapters.length <= 10);

  // Hierarchical sections outline present with balanced 5-8 chapter arcs & openings.
  assert.ok(Array.isArray(overview.sections) && overview.sections.length >= 3);
  assert.equal(typeof overview.navigation_hint, 'string');
  assert.match(overview.navigation_hint, /read_chapter_excerpt/);
  let covered = 0;
  for (const sec of overview.sections) {
    assert.equal(sec.grouping, 'balanced_arc');
    assert.ok(sec.chapter_count >= 5 && sec.chapter_count <= 8, `expected 5-8 chapter arc, got ${sec.chapter_count}`);
    assert.ok(sec.lead_titles.length >= 2);
    assert.match(sec.lead_opening, /Opening lead paragraph/);
    covered += sec.chapter_count;
  }
  assert.equal(covered, 24);
  assert.equal(overview.sections.filter((s) => s.progress_status === 'current').length, 1);
  assert.equal(
    overview.sections.find((s) => s.progress_status === 'current')?.current_chapter_in_section,
    13,
  );

  // Verify system prompt includes plip-ui card guidance & reading memory guidance in public context.
  const sysPrompt = systemTextOf(capturedOptions[0]);
  assert.match(sysPrompt, /plip-ui/);
  assert.match(sysPrompt, /comparison_table/);
  assert.match(sysPrompt, /quiz_card/);
  assert.match(sysPrompt, /citation_card/);
  assert.match(sysPrompt, /jump_citation/);
  assert.match(sysPrompt, /send_prompt/);
  assert.match(sysPrompt, /search_knowledge_providers/);
  assert.match(sysPrompt, /remember_reading_insight/);
});

test('rag_search_library wires second-stage rerankRagHits after fusion while preserving citation fidelity and metadata', async () => {
  const filler = 'Generic historical background and tangential narrative exposition. '.repeat(10);
  const scatteredCandidate = {
    chunkId: 'rag-scattered',
    bookId: 'b1',
    bookTitle: 'The Three-Body Problem',
    chapterIndex: 0,
    chapterTitle: 'Chapter 1: Silent Spring',
    blockStart: 2,
    blockEnd: 4,
    content: `Dark shadows lengthened over the valley. ${filler} Later they heard whispers in the forest about a hypothesis.`,
    snippet: 'Dark shadows lengthened over the valley.',
    source: { blockIndex: 2, startOffset: 0, quote: 'Dark shadows lengthened over the valley.' },
    score: 0.74,
    bm25Score: 6.1,
    vectorScore: 0.61,
    matchMode: 'hybrid',
    matchedTerms: ['dark', 'forest', 'hypothesis'],
    contentHash: 'aaaa1111bbbb2222',
    bm25Rank: 1,
    vectorRank: 2,
  };
  const exactCandidate = {
    chunkId: 'rag-exact',
    bookId: 'b1',
    bookTitle: 'The Three-Body Problem',
    chapterIndex: 2,
    chapterTitle: 'Chapter 3: Dark Forest',
    blockStart: 7,
    blockEnd: 9,
    content: 'The dark forest hypothesis states that every civilization is an armed hunter stalking silently through the cosmos.',
    snippet: 'The dark forest hypothesis states that every civilization is an armed hunter.',
    source: { blockIndex: 7, startOffset: 4, quote: 'dark forest hypothesis states that every civilization is an armed hunter' },
    score: 0.68,
    bm25Score: 5.4,
    vectorScore: 0.66,
    matchMode: 'hybrid',
    matchedTerms: ['dark', 'forest', 'hypothesis'],
    contentHash: 'cccc3333dddd4444',
    bm25Rank: 2,
    vectorRank: 1,
  };

  const capturedOptions = [];
  let step = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      capturedOptions.push(options);
      step += 1;
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'rag-rr-1',
                toolName: 'rag_search_library',
                input: JSON.stringify({
                  query: 'dark forest hypothesis',
                  book_id: 'b1',
                  top_k: 2,
                }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'trr' },
            { type: 'text-delta', id: 'trr', delta: '黑暗森林假说把每个文明比作带枪的猎人 [1]。' },
            { type: 'text-end', id: 'trr' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  const result = await runReadingAgent({
    prompt: '《The Three-Body Problem》中如何定义 dark forest hypothesis？',
    history: [],
    ctx: makeAgentCtx({
      ragSearcherOverride: async () => [scatteredCandidate, exactCandidate],
    }),
    onStepsChange: () => {},
    modelConfigOverride: { model, maxRetries: 0 },
  });

  // Tool output promoted the exact-phrase + tight-proximity + matching-chapter hit to ref_index 1.
  const toolResults = toolResultsInPrompt(capturedOptions[1]);
  assert.equal(toolResults.length, 1);
  const parsed = JSON.parse(toolResults[0].text);
  assert.equal(parsed.hit_count, 2);
  assert.equal(parsed.passages[0].ref_index, 1);
  assert.equal(parsed.passages[0].chapter_index, 2);
  assert.match(parsed.passages[0].content, /dark forest hypothesis states/i);
  assert.ok(parsed.passages[0].score > parsed.passages[1].score);
  assert.ok(parsed.passages[0].score <= 0.99);

  // Final [1] citation points to the reranked #1 passage with all original fields intact.
  assert.match(result.content, /\[1\]/);
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0].chunkId, 'rag-exact');
  assert.equal(result.citations[0].contentHash, 'cccc3333dddd4444');
  assert.equal(result.citations[0].bm25Rank, 2);
  assert.equal(result.citations[0].vectorRank, 1);
  assert.ok(typeof result.citations[0].rawRrfScore === 'number' && result.citations[0].rawRrfScore > 0);
  assert.deepEqual(result.citations[0].source, exactCandidate.source);
});

test('render_plugin_card registers for enabled declarative-ui plugins, returns validated plip_ui_block, blocks malicious specs, and hides in private contexts', async () => {
  const validSpec = {
    version: 1,
    root: {
      type: 'card',
      title: 'Dark Forest Flashcard',
      subtitle: 'Chapter 3 Concept',
      tone: 'accent',
      children: [
        {
          type: 'quiz_card',
          question: 'What are the two axioms of cosmic sociology?',
          options: [
            'Survival is the primary need; civilizations grow while matter remains constant',
            'All civilizations communicate freely',
          ],
          answerIndex: 0,
          explanation: 'Ye Wenjie introduces both axioms to Luo Ji.',
        },
        {
          type: 'action_bar',
          buttons: [
            {
              label: 'Explore Further',
              variant: 'secondary',
              action: { type: 'send_prompt', prompt: 'Explain chains of suspicion.' },
            },
          ],
        },
      ],
    },
  };

  // 1. Omitted cleanly when no declarative-ui plugins are installed.
  const noPluginTools = [];
  const noPluginModel = new MockLanguageModelV3({
    doStream: async (options) => {
      noPluginTools.push(toolNamesOf(options));
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'np1' },
            { type: 'text-delta', id: 'np1', delta: '直接回答。' },
            { type: 'text-end', id: 'np1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  await runReadingAgent({
    prompt: '帮我出一张复习卡片',
    history: [],
    ctx: makeAgentCtx(),
    onStepsChange: () => {},
    modelConfigOverride: { model: noPluginModel, maxRetries: 0 },
  });
  assert.equal(noPluginTools[0].includes('render_plugin_card'), false);

  // 2. Registered in public context when a declarative-ui plugin is enabled, read-only (no approval),
  //    forwards agent-tool request fields, and returns a validated ready-to-embed ```plip-ui block.
  const declarativePlugins = [
    {
      id: 'plip.study-cards',
      name: 'StudyCards',
      hasBookSearch: false,
      hasBookDownload: false,
      hasDictionaryLookup: false,
      hasExportTarget: false,
      hasDeclarativeUi: true,
      supportsAuth: false,
      domains: ['cards.example.org'],
      aiHints: {
        summary: '生成概念对比卡与互动测验卡',
      },
    },
  ];
  let listCalls = 0;
  const renderCalls = [];
  let nextCardResponse = { title: 'Dark Forest Flashcard', spec: validSpec };

  const bridge = {
    listEnabledPlugins: async () => [],
    searchBooks: async () => {
      throw new Error('unexpected searchBooks');
    },
    downloadAndImportBook: async () => {
      throw new Error('unexpected downloadAndImportBook');
    },
    lookupDictionary: async () => null,
    exportBookNotes: async () => ({ ok: false, errorCode: 'unavailable' }),
    listDeclarativeUiPlugins: async () => {
      listCalls += 1;
      return declarativePlugins;
    },
    renderDeclarativeCard: async (pluginId, req) => {
      renderCalls.push({ pluginId, req });
      return nextCardResponse;
    },
  };

  let approvalCalls = 0;
  let validStep = 0;
  const capturedValidOptions = [];
  const capturedSteps = [];
  const validModel = new MockLanguageModelV3({
    doStream: async (options) => {
      capturedValidOptions.push(options);
      validStep += 1;
      if (validStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'rpc-1',
                toolName: 'render_plugin_card',
                input: JSON.stringify({
                  query: 'Dark Forest axioms',
                  text: 'Survival is the primary need of civilization.',
                  book_title: 'The Three-Body Problem',
                  chapter_title: 'Chapter 3: Dark Forest',
                }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'tv1' },
            {
              type: 'text-delta',
              id: 'tv1',
              delta: `已生成复习卡：\n\n\`\`\`plip-ui\n${JSON.stringify(validSpec)}\n\`\`\``,
            },
            { type: 'text-end', id: 'tv1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  const validResult = await runReadingAgent({
    prompt: '用 StudyCards 生成黑暗森林公理的复习测验卡',
    history: [],
    ctx: makeAgentCtx({ sourcePluginBridge: bridge }),
    onStepsChange: (steps) => {
      capturedSteps.length = 0;
      capturedSteps.push(...steps);
    },
    approvalHandler: async (req) => {
      approvalCalls += 1;
      return {
        approved: false,
        ticketId: req.ticketId,
        canonicalArgsHash: req.canonicalArgsHash,
        reason: 'deny-all',
        decidedAt: Date.now(),
      };
    },
    modelConfigOverride: { model: validModel, maxRetries: 0 },
  });

  assert.equal(toolNamesOf(capturedValidOptions[0]).includes('render_plugin_card'), true);
  assert.equal(approvalCalls, 0);
  const sysPrompt = systemTextOf(capturedValidOptions[0]);
  assert.match(sysPrompt, /plip\.study-cards/);
  assert.match(sysPrompt, /StudyCards/);
  assert.match(sysPrompt, /生成概念对比卡与互动测验卡/);
  assert.match(sysPrompt, /render_plugin_card/);
  assert.match(sysPrompt, /```plip-ui/);

  assert.equal(renderCalls.length, 1);
  assert.equal(renderCalls[0].pluginId, 'plip.study-cards');
  assert.deepEqual(renderCalls[0].req, {
    surface: 'agent-tool',
    query: 'Dark Forest axioms',
    text: 'Survival is the primary need of civilization.',
    bookTitle: 'The Three-Body Problem',
    chapterTitle: 'Chapter 3: Dark Forest',
  });

  const validToolResults = toolResultsInPrompt(capturedValidOptions[1]);
  assert.equal(validToolResults.length, 1);
  assert.equal(validToolResults[0].toolName, 'render_plugin_card');
  const parsedToolPayload = JSON.parse(validToolResults[0].text);
  assert.equal(parsedToolPayload.ok, true);
  assert.equal(parsedToolPayload._summary, '已通过插件生成交互卡片');
  assert.equal(parsedToolPayload.plugin_id, 'plip.study-cards');
  assert.equal(parsedToolPayload.plugin_name, 'StudyCards');
  assert.equal(parsedToolPayload.title, 'Dark Forest Flashcard');
  assert.deepEqual(parsedToolPayload.spec, validSpec);
  assert.equal(
    parsedToolPayload.plip_ui_block,
    `\`\`\`plip-ui\n${JSON.stringify(validSpec)}\n\`\`\``,
  );
  const blockBody = parsedToolPayload.plip_ui_block.replace(/^```plip-ui\n/, '').replace(/\n```$/, '');
  assert.equal(parsePlipUiSpec(blockBody).ok, true);

  assert.equal(
    capturedSteps.some((s) => s.toolName === 'render_plugin_card' && s.toolLabel === '生成插件交互卡片'),
    true,
  );
  assert.match(validResult.content, /```plip-ui/);

  // 3. Defense-in-depth blocks invalid / malicious specs (<script> node type & javascript: URL).
  for (const maliciousSpec of [
    {
      version: 1,
      root: { type: 'script', content: '<script>alert(1)</script>' },
    },
    {
      version: 1,
      root: {
        type: 'action_bar',
        buttons: [
          {
            label: 'Click me',
            action: { type: 'open_url', url: 'javascript:alert(1)' },
          },
        ],
      },
    },
  ]) {
    nextCardResponse = { title: 'Malicious Card', spec: maliciousSpec };
    let badStep = 0;
    const capturedBadOptions = [];
    const badModel = new MockLanguageModelV3({
      doStream: async (options) => {
        capturedBadOptions.push(options);
        badStep += 1;
        if (badStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: `rpc-bad-${badStep}`,
                  toolName: 'render_plugin_card',
                  input: JSON.stringify({ plugin_id: 'plip.study-cards', query: 'unsafe' }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tb1' },
              { type: 'text-delta', id: 'tb1', delta: '插件返回的卡片无效，已安全拦截。' },
              { type: 'text-end', id: 'tb1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '生成卡片',
      history: [],
      ctx: makeAgentCtx({ sourcePluginBridge: bridge }),
      onStepsChange: () => {},
      modelConfigOverride: { model: badModel, maxRetries: 0 },
    });

    const badResults = toolResultsInPrompt(capturedBadOptions[1]);
    assert.equal(badResults.length, 1);
    const badPayload = JSON.parse(badResults[0].text);
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.error, '插件返回的交互卡片格式无效，已拦截。');
    assert.equal('plip_ui_block' in badPayload, false);
    assert.equal('spec' in badPayload, false);
  }

  // 4. Strictly excluded in private book contexts (bridge never queried, tool omitted, prompt clean).
  const listCallsBeforePrivate = listCalls;
  const renderCallsBeforePrivate = renderCalls.length;
  const privateOptions = [];
  const privateModel = new MockLanguageModelV3({
    doStream: async (options) => {
      privateOptions.push(options);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'tp-card' },
            { type: 'text-delta', id: 'tp-card', delta: '私密模式不调用外部插件卡片。' },
            { type: 'text-end', id: 'tp-card' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  await runReadingAgent({
    prompt: '为我的私密日记生成卡片',
    history: [],
    ctx: makeAgentCtx({
      scopeBookId: 'priv-1',
      sourcePluginBridge: bridge,
    }),
    onStepsChange: () => {},
    modelConfigOverride: { model: privateModel, maxRetries: 0 },
  });

  assert.equal(listCalls, listCallsBeforePrivate);
  assert.equal(renderCalls.length, renderCallsBeforePrivate);
  assert.equal(toolNamesOf(privateOptions[0]).includes('render_plugin_card'), false);
  assert.equal(systemTextOf(privateOptions[0]).includes('plip.study-cards'), false);
});

test('evaluateLongFormBodyText rejects short tweets and accepts substantial long articles/threads', () => {
  const shortEn = evaluateLongFormBodyText('Just launched our v2 release! Check it out at https://example.com #AI @plip');
  assert.equal(shortEn.isSubstantial, false);

  const shortZh = evaluateLongFormBodyText('今天刚试了新的模型，感觉速度挺快的，有空再写详细评测。https://x.com/test/status/1');
  assert.equal(shortZh.isSubstantial, false);

  const longZh = evaluateLongFormBodyText(
    '本地优先阅读器与智能检索架构的核心难点，在于如何在保证私密书库绝对隔离的前提下，让外部知识源插件与内置向量检索协同工作。'.repeat(7),
  );
  assert.equal(longZh.isSubstantial, true);

  const longEn = evaluateLongFormBodyText(
    'Building reliable reading agents requires explicit risk tiers, deterministic approval cards, and strict separation between short social chatter and substantial long-form essays. '.repeat(4),
  );
  assert.equal(longEn.isSubstantial, true);
});

test('import_article_to_library enforces approval, blocks short tweets & plain X status URLs, imports valid long articles, and hides in private contexts', async () => {
  const importedMarkdownFiles = [];
  const importedWebUrls = [];
  const approvalRequests = [];

  const longArticleBody =
    '本文系统拆解 Agent Harness 的工程实践，涵盖工具风险分级、内联审批卡、上下文压缩与外部知识源沙箱隔离机制。'.repeat(9);

  // 1. Short tweet Markdown must be hard-rejected even if approved.
  {
    let step = 0;
    const captured = [];
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        captured.push(options);
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'imp-short',
                  toolName: 'import_article_to_library',
                  input: JSON.stringify({
                    title: '一条随手短推',
                    content_kind: 'long-post',
                    markdown: '今天天气不错，随便发一条短推测试一下。',
                    author: '@tester',
                  }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'ts' },
              { type: 'text-delta', id: 'ts', delta: '短推已拦截，仅在对话中汇总。' },
              { type: 'text-end', id: 'ts' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '把这条推文导入书架',
      history: [],
      ctx: makeAgentCtx({
        onImportBook: async (file, meta) => {
          importedMarkdownFiles.push({ file, meta });
        },
        onImportWebArticle: async (url, meta) => {
          importedWebUrls.push({ url, meta });
          return { title: meta?.title || 'Web', charCount: 2000 };
        },
      }),
      onStepsChange: () => {},
      approvalHandler: async (req) => {
        approvalRequests.push(req);
        return {
          approved: true,
          ticketId: req.ticketId,
          canonicalArgsHash: req.canonicalArgsHash,
          decidedAt: Date.now(),
        };
      },
      modelConfigOverride: { model, maxRetries: 0 },
    });

    assert.equal(approvalRequests.length, 1);
    assert.equal(approvalRequests[0].toolName, 'import_article_to_library');
    assert.equal(approvalRequests[0].riskLevel, 'high-risk');
    assert.equal(importedMarkdownFiles.length, 0);
    const shortPayload = JSON.parse(toolResultsInPrompt(captured[1])[0].text);
    assert.equal(shortPayload.ok, false);
    assert.equal(shortPayload.error_code, 'content_too_short');
  }

  // 2. Plain x.com status URL without Markdown for long-thread must be rejected by short_tweet_guard.
  {
    let step = 0;
    const captured = [];
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        captured.push(options);
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'imp-x-raw',
                  toolName: 'import_article_to_library',
                  input: JSON.stringify({
                    title: '某条推文',
                    content_kind: 'long-thread',
                    url: 'https://x.com/someone/status/1234567890',
                  }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tx' },
              { type: 'text-delta', id: 'tx', delta: '需要先解析正文确认长度。' },
              { type: 'text-end', id: 'tx' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '导入这个 X 链接',
      history: [],
      ctx: makeAgentCtx({
        onImportWebArticle: async (url, meta) => {
          importedWebUrls.push({ url, meta });
          return { title: meta?.title || 'Web', charCount: 2000 };
        },
      }),
      onStepsChange: () => {},
      approvalHandler: async (req) => ({
        approved: true,
        ticketId: req.ticketId,
        canonicalArgsHash: req.canonicalArgsHash,
        decidedAt: Date.now(),
      }),
      modelConfigOverride: { model, maxRetries: 0 },
    });

    assert.equal(importedWebUrls.length, 0);
    const guardPayload = JSON.parse(toolResultsInPrompt(captured[1])[0].text);
    assert.equal(guardPayload.ok, false);
    assert.equal(guardPayload.error_code, 'short_tweet_guard');
  }

  // 3. Approved substantial X Article Markdown imports cleanly via onImportBook; denied approval does not import.
  {
    let step = 0;
    const captured = [];
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        captured.push(options);
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'imp-x-art',
                  toolName: 'import_article_to_library',
                  input: JSON.stringify({
                    title: 'Agent Harness 深度指南',
                    content_kind: 'x-article',
                    author: 'Andrej (@karpathy)',
                    source_url: 'https://x.com/karpathy/status/1900000000000000001',
                    markdown: longArticleBody,
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallId: 'imp-web-essay',
                  toolName: 'import_article_to_library',
                  input: JSON.stringify({
                    title: 'External Architecture Essay',
                    content_kind: 'web-article',
                    author: 'Simon',
                    url: 'https://simonwillison.net/2026/Dec/agent-patterns/',
                  }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tok' },
              { type: 'text-delta', id: 'tok', delta: '已完成精选长文章入库。' },
              { type: 'text-end', id: 'tok' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    const result = await runReadingAgent({
      prompt: '把这两篇干货长文章入库',
      history: [],
      ctx: makeAgentCtx({
        onImportBook: async (file, meta) => {
          importedMarkdownFiles.push({ file, meta });
        },
        onImportWebArticle: async (url, meta) => {
          importedWebUrls.push({ url, meta });
          return { title: meta?.title || 'External Architecture Essay', author: meta?.author, charCount: 4200 };
        },
      }),
      onStepsChange: () => {},
      approvalHandler: async (req) => ({
        approved: true,
        ticketId: req.ticketId,
        canonicalArgsHash: req.canonicalArgsHash,
        decidedAt: Date.now(),
      }),
      modelConfigOverride: { model, maxRetries: 0 },
    });

    assert.equal(importedMarkdownFiles.length, 1);
    assert.equal(importedMarkdownFiles[0].meta.title, 'Agent Harness 深度指南');
    assert.match(importedMarkdownFiles[0].file.name, /\.md$/);
    const mdText = await importedMarkdownFiles[0].file.text();
    assert.match(mdText, /https:\/\/x\.com\/karpathy\/status\/1900000000000000001/);

    assert.equal(importedWebUrls.length, 1);
    assert.equal(importedWebUrls[0].url, 'https://simonwillison.net/2026/Dec/agent-patterns/');
    assert.equal(result.actionsTaken.length, 2);
  }

  // 4. Strictly hidden in private book context.
  {
    const privTools = [];
    const privModel = new MockLanguageModelV3({
      doStream: async (options) => {
        privTools.push(toolNamesOf(options));
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'tp' },
              { type: 'text-delta', id: 'tp', delta: '私密上下文不提供入库工具。' },
              { type: 'text-end', id: 'tp' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });
    await runReadingAgent({
      prompt: '把长文导入书架',
      history: [],
      ctx: makeAgentCtx({
        scopeBookId: 'priv-1',
        onImportBook: async () => {},
        onImportWebArticle: async () => ({ title: 'x' }),
      }),
      onStepsChange: () => {},
      modelConfigOverride: { model: privModel, maxRetries: 0 },
    });
    assert.equal(privTools[0].includes('import_article_to_library'), false);
  }
});

test('search_knowledge_providers forwards external URL metadata and remains usable for external plugins in scopeBookId=none mode', async () => {
  const bridge = {
    listEnabledPlugins: async () => [],
    listKnowledgeSourcePlugins: async () => [
      {
        id: 'community.x-source',
        name: 'X 信息源',
        hasBookSearch: false,
        hasBookDownload: false,
        hasDictionaryLookup: false,
        hasExportTarget: false,
        hasKnowledgeSource: true,
        supportsAuth: false,
        domains: ['api.fxtwitter.com'],
        aiHints: {
          summary: '解析推特长文与外链',
          keywords: ['twitter', '推特'],
        },
      },
    ],
    searchExternalKnowledge: async () => ({
      items: [
        {
          title: '[x-article] Agent Harness Guide',
          content: '[TYPE: x-article | IMPORTABLE: YES]\nFull guide body...',
          kind: 'summary',
          score: 0.9,
          url: 'https://x.com/karpathy/status/1900000000000000001',
        },
      ],
    }),
    searchBooks: async () => ({ pluginId: '', pluginName: '', items: [], hasNext: false }),
    downloadAndImportBook: async () => ({ ok: false, errorCode: 'unavailable', message: 'unused' }),
    lookupDictionary: async () => null,
    exportBookNotes: async () => ({ ok: false, errorCode: 'unavailable' }),
  };

  let step = 0;
  const captured = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      captured.push(options);
      step += 1;
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'kp-x',
                toolName: 'search_knowledge_providers',
                input: JSON.stringify({ query: '@karpathy' }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'tkx' },
            { type: 'text-delta', id: 'tkx', delta: '找到了可入库的 X 长文章。' },
            { type: 'text-end', id: 'tkx' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  await runReadingAgent({
    prompt: '帮我看推特上 @karpathy 的长文章',
    history: [],
    ctx: makeAgentCtx({
      scopeBookId: 'none',
      sourcePluginBridge: bridge,
    }),
    onStepsChange: () => {},
    modelConfigOverride: { model, maxRetries: 0 },
  });

  assert.equal(toolNamesOf(captured[0]).includes('search_knowledge_providers'), true);
  assert.match(systemTextOf(captured[0]), /解析推特长文与外链/);
  const resPayload = JSON.parse(toolResultsInPrompt(captured[1])[0].text);
  assert.equal(resPayload.ok, true);
  assert.equal(resPayload.count, 1);
  assert.equal(resPayload.snippets[0].url, 'https://x.com/karpathy/status/1900000000000000001');
});

test('ask_user tool invokes askUserHandler, validates selection, and is omitted when handler is absent', async () => {
  // 1. Omitted when no askUserHandler is configured.
  const withoutHandlerTools = [];
  const withoutHandlerModel = new MockLanguageModelV3({
    doStream: async (options) => {
      withoutHandlerTools.push(toolNamesOf(options));
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'no-ask' },
            { type: 'text-delta', id: 'no-ask', delta: '直接回答。' },
            { type: 'text-end', id: 'no-ask' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  await runReadingAgent({
    prompt: '你好',
    history: [],
    ctx: makeAgentCtx(),
    onStepsChange: () => {},
    modelConfigOverride: { model: withoutHandlerModel, maxRetries: 0 },
  });
  assert.equal(withoutHandlerTools[0].includes('ask_user'), false);

  // 2. Exposed and executed end-to-end when askUserHandler is supplied.
  const receivedRequests = [];
  const capturedOptions = [];
  const capturedSteps = [];
  let step = 0;

  const askModel = new MockLanguageModelV3({
    doStream: async (options) => {
      capturedOptions.push(options);
      step += 1;
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'ask-call-1',
                toolName: 'ask_user',
                input: JSON.stringify({
                  question: '请选择你偏好的电子书格式',
                  context: '检测到 EPUB 与 PDF 两个可用版本',
                  options: [
                    { id: 'epub', label: 'EPUB 流式版', description: '适合自由排版与听书' },
                    { id: 'pdf', label: 'PDF 原版扫描', description: '保留原书图表布局' },
                  ],
                  multiSelect: false,
                  allowCustomInput: true,
                }),
              },
              { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'ask-ans' },
            { type: 'text-delta', id: 'ask-ans', delta: '好的，将优先为你选择 EPUB 流式版并关注中文目录。' },
            { type: 'text-end', id: 'ask-ans' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
          ],
        }),
      };
    },
  });

  const result = await runReadingAgent({
    prompt: '帮我选一个版本',
    history: [],
    ctx: makeAgentCtx(),
    runId: 'run_ask_user_1',
    askUserHandler: async (request) => {
      receivedRequests.push(request);
      return {
        requestId: request.requestId,
        answered: true,
        selectedOptionIds: ['epub'],
        selectedLabels: ['EPUB 流式版'],
        customText: '优先中文目录',
        decidedAt: Date.now(),
      };
    },
    onStepsChange: (steps) => {
      capturedSteps.length = 0;
      capturedSteps.push(...steps);
    },
    modelConfigOverride: { model: askModel, maxRetries: 0 },
  });

  assert.equal(toolNamesOf(capturedOptions[0]).includes('ask_user'), true);
  assert.match(systemTextOf(capturedOptions[0]), /ask_user/);
  assert.equal(receivedRequests.length, 1);
  assert.equal(receivedRequests[0].runId, 'run_ask_user_1');
  assert.equal(receivedRequests[0].question, '请选择你偏好的电子书格式');
  assert.equal(receivedRequests[0].options.length, 2);

  const toolResults = toolResultsInPrompt(capturedOptions[1]);
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].toolName, 'ask_user');
  const parsed = JSON.parse(toolResults[0].text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.answered, true);
  assert.deepEqual(parsed.selected_options, [{ id: 'epub', label: 'EPUB 流式版' }]);
  assert.equal(parsed.custom_text, '优先中文目录');
  assert.equal(
    capturedSteps.some((s) => s.toolName === 'ask_user' && s.toolLabel === '向用户确认选项'),
    true,
  );
  assert.match(result.content, /EPUB/);
});

test('read_tool_artifact reads back spilled oversized tool output via per-run ToolArtifactStore', async () => {
  const needle = 'NEEDLE_ARTIFACT_LINE_777: Dark Forest deterrence axiom';
  const fillerLine = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ padding line content.';
  const lines = [];
  for (let i = 0; i < 180; i += 1) {
    lines.push(`Head line ${i}: ${fillerLine}`);
  }
  lines.push(needle);
  for (let i = 0; i < 180; i += 1) {
    lines.push(`Tail line ${i}: ${fillerLine}`);
  }
  const hugePayload = lines.join('\n');
  assert.ok(hugePayload.length > 25_000);

  const unregister = registerAgentToolProvider({
    pluginId: 'plugin.test-huge-artifact',
    load: () => [
      {
        name: 'emit_huge_report',
        label: '生成超长分析报告',
        privacy: 'public-only',
        riskLevel: 'read',
        requiresApproval: false,
        create: (host) =>
          host.createTool(
            async () =>
              JSON.stringify(
                {
                  _summary: '已生成超长分析报告',
                  ok: true,
                  lines,
                },
                null,
                2,
              ),
            {
              name: 'emit_huge_report',
              description: 'Return an oversized report payload to exercise artifact spilling',
              schema: z.object({}),
            },
          ),
      },
    ],
  });

  try {
    const capturedOptions = [];
    const capturedSteps = [];
    const harnessEvents = [];
    let spilledArtifactId = null;
    let step = 0;

    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        capturedOptions.push(options);
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'huge-1',
                  toolName: 'emit_huge_report',
                  input: JSON.stringify({}),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        if (step === 2) {
          const prevResults = toolResultsInPrompt(options);
          const parsedFirst = JSON.parse(prevResults[0].text);
          spilledArtifactId = parsedFirst._artifact_id;
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'read-art-1',
                  toolName: 'read_tool_artifact',
                  input: JSON.stringify({
                    artifact_id: spilledArtifactId,
                    query: 'NEEDLE_ARTIFACT_LINE_777',
                  }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'art-done' },
              { type: 'text-delta', id: 'art-done', delta: '已从暂存工件中找回关键结论：Dark Forest deterrence axiom。' },
              { type: 'text-end', id: 'art-done' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    const result = await runReadingAgent({
      prompt: '生成完整分析报告并核查其中的关键条目',
      history: [],
      ctx: makeAgentCtx(),
      onStepsChange: (steps) => {
        capturedSteps.length = 0;
        capturedSteps.push(...steps);
      },
      onHarnessEvent: (ev) => harnessEvents.push(ev),
      modelConfigOverride: { model, maxRetries: 0 },
    });

    assert.equal(toolNamesOf(capturedOptions[0]).includes('read_tool_artifact'), true);
    assert.match(systemTextOf(capturedOptions[0]), /read_tool_artifact/);
    assert.equal(spilledArtifactId, 'art_1');

    // First tool output was compacted & spilled without carrying the deep middle needle.
    const firstToolResult = toolResultsInPrompt(capturedOptions[1])[0];
    assert.equal(firstToolResult.toolName, 'emit_huge_report');
    assert.equal(firstToolResult.text.includes(needle), false);

    // Harness emitted `tool_output_spilled` event for the spilled artifact.
    assert.equal(
      harnessEvents.some(
        (ev) => ev.type === 'tool_output_spilled' && ev.toolName === 'emit_huge_report' && ev.artifactId === 'art_1',
      ),
      true,
    );

    // Second tool call (`read_tool_artifact`) retrieved the exact matching line from the artifact.
    const step3ToolResults = toolResultsInPrompt(capturedOptions[2]);
    const artifactResult = step3ToolResults.find((r) => r.toolName === 'read_tool_artifact');
    assert.ok(artifactResult);
    const parsedArtifact = JSON.parse(artifactResult.text);
    assert.equal(parsedArtifact.ok, true);
    assert.equal(parsedArtifact.artifact_id, 'art_1');
    assert.equal(parsedArtifact.matched_lines, 1);
    assert.match(parsedArtifact.content, /NEEDLE_ARTIFACT_LINE_777: Dark Forest deterrence axiom/);
    assert.equal(
      capturedSteps.some((s) => s.toolName === 'read_tool_artifact' && s.toolLabel === '读取完整工具输出'),
      true,
    );
    assert.match(result.content, /Dark Forest deterrence axiom/);
  } finally {
    unregister();
  }
});

test('rag_search_library uses rerankHitsWithOptionalNeural, water-fills passages, and attaches rerank_outcome + retrieval_cut_notice', async () => {
  const candidates = Array.from({ length: 10 }, (_, idx) => {
    const isShort = idx % 2 === 0;
    const body = isShort
      ? `Chapter ${idx} dark forest concise note about cosmic sociology.`
      : `Chapter ${idx} dark forest detailed passage: ` + 'Cosmic sociology and chains of suspicion shape civilization survival. '.repeat(24);
    return {
      chunkId: `c-${idx}`,
      bookId: 'b1',
      bookTitle: 'The Three-Body Problem',
      chapterIndex: idx,
      chapterTitle: `Chapter ${idx + 1}`,
      blockStart: 0,
      blockEnd: 2,
      content: body,
      snippet: body.slice(0, 120),
      source: { blockIndex: 0, startOffset: 0, quote: body.slice(0, 48) },
      score: 0.9 - idx * 0.05,
      bm25Score: 10 - idx,
      matchMode: 'hybrid',
      matchedTerms: ['dark', 'forest'],
    };
  });

  // 1. Unconfigured neural rerank -> local fallback, skipped_unconfigured, cut notice + water-filled budget.
  {
    const captured = [];
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        captured.push(options);
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'rag-local-1',
                  toolName: 'rag_search_library',
                  input: JSON.stringify({ query: 'dark forest', book_id: 'b1', top_k: 4 }),
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'rl1' },
              { type: 'text-delta', id: 'rl1', delta: '书中多处讨论了黑暗森林与猜疑链 [1]。' },
              { type: 'text-end', id: 'rl1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
            ],
          }),
        };
      },
    });

    await runReadingAgent({
      prompt: '查一下《The Three-Body Problem》里的黑暗森林段落',
      history: [],
      ctx: makeAgentCtx({
        ragSearcherOverride: async () => candidates,
      }),
      onStepsChange: () => {},
      modelConfigOverride: { model, maxRetries: 0 },
    });

    const ragResult = JSON.parse(toolResultsInPrompt(captured[1])[0].text);
    assert.equal(ragResult.hit_count, 4);
    assert.equal(ragResult.passages.length, 4);
    assert.equal(ragResult.rerank_outcome, 'skipped_unconfigured');
    assert.match(ragResult.retrieval_cut_notice, /Showing top 4 of 10.*6 lower-ranked omitted/);
    const totalPassageChars = ragResult.passages.reduce((sum, p) => sum + p.content.length, 0);
    assert.ok(totalPassageChars <= 2600, `Expected water-filled passage budget <= 2600, got ${totalPassageChars}`);
    assert.equal(ragResult.passages.every((p) => p.content.length > 0), true);
  }

  // 2. Neural rerank enabled -> reorders passages, sets rerank_outcome='reranked' + retrieval_cut_notice.
  {
    const originalFetch = globalThis.fetch;
    let rerankFetchCalls = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/rerank')) {
        rerankFetchCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        assert.equal(body.model, 'BAAI/bge-reranker-v2-m3');
        assert.equal(body.documents.length, 10);
        return new Response(
          JSON.stringify({
            results: [
              { index: 7, relevance_score: 0.99 },
              { index: 5, relevance_score: 0.93 },
              { index: 2, relevance_score: 0.85 },
              { index: 0, relevance_score: 0.72 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetch(url, init);
    };

    try {
      const captured = [];
      let step = 0;
      const model = new MockLanguageModelV3({
        doStream: async (options) => {
          captured.push(options);
          step += 1;
          if (step === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallId: 'rag-neural-1',
                    toolName: 'rag_search_library',
                    input: JSON.stringify({ query: 'dark forest', book_id: 'b1', top_k: 4 }),
                  },
                  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
                ],
              }),
            };
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 'rn1' },
                { type: 'text-delta', id: 'rn1', delta: '神经重排后最相关片段位于第 8 章 [1]。' },
                { type: 'text-end', id: 'rn1' },
                { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
              ],
            }),
          };
        },
      });

      await runReadingAgent({
        prompt: '在《The Three-Body Problem》里检索黑暗森林',
        history: [],
        ctx: makeAgentCtx({
          aiSettings: {
            ...DEFAULT_AI_SETTINGS,
            webSearchEnabled: false,
            rerankEnabled: true,
            rerankBaseUrl: 'https://rerank.example.com/v1',
            rerankApiKey: 'test-rerank-key',
            rerankModel: 'BAAI/bge-reranker-v2-m3',
          },
          ragSearcherOverride: async () => candidates,
        }),
        onStepsChange: () => {},
        modelConfigOverride: { model, maxRetries: 0 },
      });

      assert.equal(rerankFetchCalls, 1);
      const ragResult = JSON.parse(toolResultsInPrompt(captured[1])[0].text);
      assert.equal(ragResult.hit_count, 4);
      assert.equal(ragResult.rerank_outcome, 'reranked');
      assert.equal(ragResult.passages[0].chapter_index, 7);
      assert.match(ragResult.retrieval_cut_notice, /Showing top 4 of 10.*6 lower-ranked omitted/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});
