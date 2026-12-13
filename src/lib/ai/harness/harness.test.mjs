import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import {
  compactHistoryMessages,
  compactWorkingToolOutputs,
  trimToolOutput,
} from './compaction.ts';
import { selectToolsForTurn, verifyAgentResponse } from './hooks.ts';
import {
  cleanAssistantText,
  createAssistantTextCleaner,
  createGuardedTool,
  runPlipToolLoop,
} from './toolLoopRunner.ts';
import { createHarnessState, createSteeringChannel } from './types.ts';

const MOCK_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function textChunks(text) {
  return [
    { type: 'text-start', id: 't1' },
    ...text.match(/.{1,6}/gs).map((delta) => ({ type: 'text-delta', id: 't1', delta })),
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: MOCK_USAGE },
  ];
}

function toolCallChunks(calls) {
  return [
    ...calls.map((c, idx) => ({
      type: 'tool-call',
      toolCallId: c.id ?? `tc_${idx + 1}`,
      toolName: c.name,
      input: JSON.stringify(c.args ?? {}),
    })),
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: MOCK_USAGE },
  ];
}

function makeScriptedModel(handlers) {
  let step = 0;
  return new MockLanguageModelV4({
    doStream: async (options) => {
      const handler = handlers[step++];
      assert.ok(handler, `unexpected model doStream call #${step}`);
      const chunks = await handler(options);
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

test('unit: beforeToolSelection hides unusable book and note tools when library is empty', () => {
  const allTools = {
    list_library_books: () => '',
    rag_search_library: () => '',
    read_chapter_excerpt: () => '',
    search_my_notes: () => '',
    get_reading_analytics: () => '',
    update_reading_appearance: () => '',
  };
  const { selected, hidden } = selectToolsForTurn(allTools, {
    visibleBookCount: 0,
    annotationCount: 0,
    hasDailyStats: false,
  });

  assert.deepEqual(Object.keys(selected).sort(), ['list_library_books', 'update_reading_appearance']);
  assert.ok(hidden.includes('rag_search_library'));
  assert.ok(hidden.includes('search_my_notes'));
  assert.ok(hidden.includes('get_reading_analytics'));
});

test('unit: trimToolOutput preserves head and tail and working compaction folds stale rounds', () => {
  const huge = 'HEAD_MARKER ' + '中'.repeat(10_000) + ' TAIL_MARKER';
  const trimmed = trimToolOutput(huge, 1000);
  assert.equal(trimmed.trimmed, true);
  assert.ok(trimmed.text.startsWith('HEAD_MARKER '));
  assert.ok(trimmed.text.endsWith(' TAIL_MARKER'));
  assert.ok(trimmed.afterChars <= 1000);

  const slots = [
    { round: 0, toolName: 'rag_search_library', content: 'A'.repeat(2000) },
    { round: 1, toolName: 'read_chapter_excerpt', content: 'B'.repeat(2000) },
  ];
  const { foldedIndices } = compactWorkingToolOutputs(slots, 2, 2500);
  assert.equal(foldedIndices.has(0), true);
  assert.equal(foldedIndices.has(1), false);
});

test('e2e ToolLoopAgent: streams text cleanly, strips <think> tags, and compacts long history into instructions', async () => {
  let receivedSystem = '';
  let receivedToolsCount = -1;
  const streamedUpdates = [];

  const model = makeScriptedModel([
    ({ prompt, tools }) => {
      receivedSystem = prompt.find((m) => m.role === 'system')?.content ?? '';
      receivedToolsCount = tools?.length ?? 0;
      return textChunks('<think>内部推理过程</think>你好，这是最终的清晰回答。');
    },
  ]);

  const longHistory = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `历史第${i + 1}条：` + '书架阅读记录'.repeat(90),
  }));

  const state = createHarnessState({ maxRounds: 4 });
  const inFlight = new Set();
  const events = [];

  const allTools = {
    rag_search_library: createGuardedTool(
      async () => 'ok',
      { name: 'rag_search_library', description: 'search', schema: z.object({ query: z.string() }) },
      { state, inFlightFingerprints: inFlight, emit: (e) => events.push(e) }
    ),
    update_reading_appearance: createGuardedTool(
      async () => 'ok',
      { name: 'update_reading_appearance', description: 'style', schema: z.object({}) },
      { state, inFlightFingerprints: inFlight, emit: (e) => events.push(e) }
    ),
  };

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '把字号调大一点',
    history: longHistory,
    historyBudgetChars: 1400,
    allTools,
    toolSelectionContext: { visibleBookCount: 0, annotationCount: 0, hasDailyStats: false },
    state,
    inFlightFingerprints: inFlight,
    onEvent: (e) => events.push(e),
    onStreamText: (t) => streamedUpdates.push(t),
    getCitationCount: () => 0,
    hasToolContext: () => false,
    synthesizeFallback: async () => 'fallback',
  });

  assert.equal(result.finishReason, 'completed');
  assert.equal(result.answer, '你好，这是最终的清晰回答。');
  assert.ok(!result.answer.includes('<think>'));
  assert.ok(streamedUpdates.at(-1) === '你好，这是最终的清晰回答。');
  assert.ok(receivedSystem.includes('早期对话摘要'));
  // Empty library pruned `rag_search_library`, leaving only `update_reading_appearance`.
  assert.equal(receivedToolsCount, 1);
  assert.ok(events.some((e) => e.type === 'context_compacted' && e.scope === 'history'));
  assert.ok(events.some((e) => e.type === 'tools_selected' && e.hidden.includes('rag_search_library')));
});

test('e2e ToolLoopAgent: blocks both same-round and cross-round duplicate tool calls', async () => {
  let execCount = 0;
  let sawCrossRoundBlock = false;
  let sawSameRoundBlock = false;

  const state = createHarnessState({ maxRounds: 5 });
  const inFlight = new Set();
  const events = [];

  const allTools = {
    rag_search_library: createGuardedTool(
      async () => {
        execCount += 1;
        return '熵增定律原文片段';
      },
      {
        name: 'rag_search_library',
        description: 'search library',
        schema: z.object({ query: z.string(), top_k: z.number().optional() }),
      },
      { state, inFlightFingerprints: inFlight, emit: (e) => events.push(e) }
    ),
  };

  const model = makeScriptedModel([
    // Step 1: emits TWO identical calls in parallel within the same round.
    () =>
      toolCallChunks([
        { id: 'c1', name: 'rag_search_library', args: { query: 'entropy', top_k: 5 } },
        { id: 'c2', name: 'rag_search_library', args: { top_k: 5, query: 'entropy' } },
      ]),
    // Step 2: repeats the same call in the next round.
    ({ prompt }) => {
      const toolTexts = JSON.stringify(prompt);
      sawSameRoundBlock = toolTexts.includes('已拦截同轮重复调用');
      return toolCallChunks([
        { id: 'c3', name: 'rag_search_library', args: { query: 'entropy', top_k: 5 } },
      ]);
    },
    // Step 3: synthesizes final answer after seeing the cross-round duplicate nudge.
    ({ prompt }) => {
      const toolTexts = JSON.stringify(prompt);
      sawCrossRoundBlock = toolTexts.includes('已拦截重复调用');
      return textChunks('熵增代表孤立系统无序度增加 [1]。');
    },
  ]);

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '什么是熵增？',
    history: [],
    allTools,
    toolSelectionContext: { visibleBookCount: 1, annotationCount: 0, hasDailyStats: true },
    state,
    inFlightFingerprints: inFlight,
    onEvent: (e) => events.push(e),
    getCitationCount: () => 1,
    hasToolContext: () => true,
    synthesizeFallback: async () => 'fallback',
  });

  assert.equal(execCount, 1);
  assert.equal(sawSameRoundBlock, true);
  assert.equal(sawCrossRoundBlock, true);
  assert.equal(state.blockedCalls, 2);
  assert.equal(events.filter((e) => e.type === 'tool_blocked' && e.reason === 'duplicate').length, 2);
  assert.equal(result.finishReason, 'completed');
});

test('e2e ToolLoopAgent: in-turn SteeringChannel injects live user guidance via prepareStep without aborting RAG work', async () => {
  const steering = createSteeringChannel();
  let round2SawSteer = false;
  let round2KeptToolResult = false;

  const state = createHarnessState({ maxRounds: 5 });
  const inFlight = new Set();
  const events = [];

  const allTools = {
    rag_search_library: createGuardedTool(
      async () => {
        // User sends a live steering instruction while the tool is running.
        steering.push('只看第三章，用要点列出');
        return '[1] 第三章：系统复杂性与熵减';
      },
      { name: 'rag_search_library', description: 'search', schema: z.object({ query: z.string() }) },
      { state, inFlightFingerprints: inFlight, emit: (e) => events.push(e) }
    ),
  };

  const model = makeScriptedModel([
    () => toolCallChunks([{ id: 'c1', name: 'rag_search_library', args: { query: 'entropy' } }]),
    ({ prompt }) => {
      const dumped = JSON.stringify(prompt);
      round2SawSteer = dumped.includes('只看第三章，用要点列出');
      round2KeptToolResult = dumped.includes('系统复杂性与熵减');
      return textChunks('- 第三章重点：系统复杂性与熵减 [1]。');
    },
  ]);

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '总结全书关于熵减的观点',
    history: [],
    allTools,
    toolSelectionContext: { visibleBookCount: 2, annotationCount: 0, hasDailyStats: true },
    state,
    inFlightFingerprints: inFlight,
    steering,
    onEvent: (e) => events.push(e),
    getCitationCount: () => 1,
    hasToolContext: () => true,
    synthesizeFallback: async () => 'fallback',
  });

  assert.equal(round2SawSteer, true);
  assert.equal(round2KeptToolResult, true);
  assert.deepEqual(state.appliedSteers, ['只看第三章，用要点列出']);
  assert.ok(events.some((e) => e.type === 'steer_applied'));
  assert.equal(result.answer, '- 第三章重点：系统复杂性与熵减 [1]。');
});

test('e2e ToolLoopAgent: late steering during final text stream triggers follow-up adjustment without dropping input', async () => {
  const steering = createSteeringChannel();
  let sawLateSteer = false;

  const model = makeScriptedModel([
    () => {
      // Simulate user sending steering right as final text begins streaming.
      steering.push('请改用英文回答');
      return textChunks('这是中文初稿。');
    },
    ({ prompt }) => {
      sawLateSteer = JSON.stringify(prompt).includes('请改用英文回答');
      return textChunks('Here is the English answer.');
    },
  ]);

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '介绍一下这本书',
    history: [],
    allTools: {},
    toolSelectionContext: { visibleBookCount: 1, annotationCount: 0, hasDailyStats: true },
    steering,
    getCitationCount: () => 0,
    hasToolContext: () => false,
    synthesizeFallback: async () => 'fallback',
  });

  assert.equal(sawLateSteer, true);
  assert.equal(result.answer, 'Here is the English answer.');
  assert.equal(steering.peekCount(), 0);
});

test('e2e ToolLoopAgent: afterAgent verifier catches hallucinated citations and self-corrects once', async () => {
  let sawCorrection = false;
  const events = [];

  const model = makeScriptedModel([
    // Hallucinates [3] and [8] when only 1 citation exists.
    () => textChunks('书中提出三个论点 [1][3][8]。'),
    ({ prompt }) => {
      sawCorrection = JSON.stringify(prompt).includes('[3]、[8]');
      return textChunks('书中提出核心论点 [1]。');
    },
  ]);

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '总结论点',
    history: [],
    allTools: {},
    toolSelectionContext: { visibleBookCount: 1, annotationCount: 0, hasDailyStats: true },
    onEvent: (e) => events.push(e),
    getCitationCount: () => 1,
    hasToolContext: () => true,
    synthesizeFallback: async () => 'fallback',
  });

  assert.equal(sawCorrection, true);
  assert.equal(result.finishReason, 'verified_completed');
  assert.equal(result.answer, '书中提出核心论点 [1]。');
  assert.equal(result.state.verificationRetries, 1);
  assert.ok(events.some((e) => e.type === 'verification_retry'));
});

test('e2e ToolLoopAgent: consecutive tool error breaker stops loop and invokes fallback synthesis', async () => {
  const state = createHarnessState({ maxRounds: 6, maxConsecutiveToolErrors: 3 });
  const inFlight = new Set();
  let idx = 0;

  const allTools = {
    rag_search_library: createGuardedTool(
      async () => {
        throw new Error('sqlite busy');
      },
      { name: 'rag_search_library', description: 'search', schema: z.object({ query: z.string() }) },
      { state, inFlightFingerprints: inFlight, emit: () => {} }
    ),
  };

  const model = makeScriptedModel([
    () => toolCallChunks([{ id: 'e1', name: 'rag_search_library', args: { query: `q${++idx}` } }]),
    () => toolCallChunks([{ id: 'e2', name: 'rag_search_library', args: { query: `q${++idx}` } }]),
    () => toolCallChunks([{ id: 'e3', name: 'rag_search_library', args: { query: `q${++idx}` } }]),
  ]);

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '查书',
    history: [],
    allTools,
    toolSelectionContext: { visibleBookCount: 1, annotationCount: 0, hasDailyStats: true },
    state,
    inFlightFingerprints: inFlight,
    getCitationCount: () => 0,
    hasToolContext: () => true,
    synthesizeFallback: async (_hist, reason) => `fallback:${reason}`,
  });

  assert.equal(result.finishReason, 'error_limit');
  assert.equal(result.answer, 'fallback:error_limit');
  assert.equal(state.consecutiveToolErrors, 3);
});

test('e2e ToolLoopAgent: oversized tool output is head+tail trimmed before reaching step 2', async () => {
  const state = createHarnessState({ maxRounds: 4 });
  const inFlight = new Set();
  const events = [];
  let step2SawHead = false;
  let step2SawTail = false;
  let step2SawNotice = false;

  const allTools = {
    read_chapter_excerpt: createGuardedTool(
      async () => 'START_EXCERPT ' + '正文'.repeat(6000) + ' END_EXCERPT',
      { name: 'read_chapter_excerpt', description: 'read', schema: z.object({}) },
      { state, inFlightFingerprints: inFlight, emit: (e) => events.push(e), toolOutputMaxChars: 800 }
    ),
  };

  const model = makeScriptedModel([
    () => toolCallChunks([{ id: 'r1', name: 'read_chapter_excerpt', args: {} }]),
    ({ prompt }) => {
      const dumped = JSON.stringify(prompt);
      step2SawHead = dumped.includes('START_EXCERPT');
      step2SawTail = dumped.includes('END_EXCERPT');
      step2SawNotice = dumped.includes('已由 Harness 裁剪');
      return textChunks('已读完精简片段。');
    },
  ]);

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '读这一章',
    history: [],
    allTools,
    toolSelectionContext: { visibleBookCount: 1, annotationCount: 0, hasDailyStats: true },
    state,
    inFlightFingerprints: inFlight,
    onEvent: (e) => events.push(e),
    getCitationCount: () => 0,
    hasToolContext: () => true,
    synthesizeFallback: async () => 'fallback',
  });

  assert.equal(step2SawHead, true);
  assert.equal(step2SawTail, true);
  assert.equal(step2SawNotice, true);
  assert.equal(state.trimmedResults, 1);
  assert.ok(events.some((e) => e.type === 'tool_result_trimmed'));
  assert.equal(result.finishReason, 'completed');
});

test('e2e ToolLoopAgent: falls back to onUnsupportedTools when endpoint rejects tools on step 0', async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error('This model does not support tool calling');
    },
  });

  const result = await runPlipToolLoop({
    modelConfig: { model, maxRetries: 0 },
    systemGuidance: '系统提示',
    userPrompt: '总结本章',
    history: [],
    allTools: {},
    toolSelectionContext: { visibleBookCount: 1, annotationCount: 0, hasDailyStats: true },
    getCitationCount: () => 0,
    hasToolContext: () => false,
    synthesizeFallback: async () => 'fallback',
    onUnsupportedTools: async () => 'RAG 兜底回答成功。',
  });

  assert.equal(result.finishReason, 'fallback_synthesis');
  assert.equal(result.answer, 'RAG 兜底回答成功。');
});

test('e2e ToolLoopAgent: respects AbortSignal without triggering fallback', async () => {
  const controller = new AbortController();
  controller.abort(new DOMException('Cancelled', 'AbortError'));

  const model = makeScriptedModel([() => textChunks('should not run')]);

  await assert.rejects(
    () =>
      runPlipToolLoop({
        modelConfig: { model, maxRetries: 0 },
        systemGuidance: '系统提示',
        userPrompt: '取消测试',
        history: [],
        allTools: {},
        toolSelectionContext: { visibleBookCount: 1, annotationCount: 0, hasDailyStats: true },
        signal: controller.signal,
        getCitationCount: () => 0,
        hasToolContext: () => false,
        synthesizeFallback: async () => 'should-not-fallback',
      }),
    (err) => err instanceof Error && err.name === 'AbortError'
  );
});

test('unit: verifyAgentResponse ignores code block indices and markdown links', () => {
  const state = createHarnessState();
  const res = verifyAgentResponse(
    '参考[链接](https://example.com)和代码：\n```ts\nconst x = arr[9];\n```\n结论 [1]。',
    1,
    state
  );
  assert.equal(res.ok, true);

  const hist = compactHistoryMessages(
    [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    { budgetChars: 1000 }
  );
  assert.equal(hist.compacted, false);
  assert.equal(hist.recentTurns.length, 2);
});

test('unit: the incremental cleaner matches the whole-text cleaner on reasoning output', () => {
  const samples = [
    '<think>reasoning here</think>Hello world',
    '<think>a</think><think>b</think>Answer',
    '<think>unfinished reasoning',
    'Plain answer with no think block',
    '<think>mid</think>Visible<think>more</think>Tail',
  ];
  for (const sample of samples) {
    const cleaner = createAssistantTextCleaner();
    // Feed the sample in small pieces, as a token stream would arrive.
    let streamed = '';
    for (const piece of sample.match(/.{1,3}/gs) ?? []) {
      streamed = cleaner.push(piece);
    }
    assert.equal(cleaner.finish(), cleanAssistantText(sample), `mismatch for: ${sample}`);
    assert.equal(streamed, cleanAssistantText(sample).replace(/\s+$/, ''), `stream mismatch for: ${sample}`);
  }
});

test('unit: the incremental cleaner never reveals reasoning text while it streams', () => {
  const cleaner = createAssistantTextCleaner();
  assert.equal(cleaner.push('<think>secret plan'), '');
  assert.equal(cleaner.push(' more secret'), '');
  assert.equal(cleaner.push('</think>Visible'), 'Visible');
  assert.equal(cleaner.finish(), 'Visible');
});

test('unit: the incremental cleaner is linear in the number of streamed characters', () => {
  // A long answer must not cost O(n^2): the cleaner only scans what arrived.
  const cleaner = createAssistantTextCleaner();
  const chunk = 'x'.repeat(64);
  const start = process.hrtime.bigint();
  for (let i = 0; i < 2000; i += 1) cleaner.push(chunk);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  // The last few characters are held back because they could still become a
  // `<think` tag, so the visible text is at most a few characters short.
  assert.ok(
    Math.abs(64 * 2000 - cleaner.text().length) <= 8,
    `unexpected visible length: ${cleaner.text().length}`
  );
  assert.ok(elapsedMs < 1000, `cleaner took ${elapsedMs.toFixed(1)}ms for 2000 chunks`);
});
