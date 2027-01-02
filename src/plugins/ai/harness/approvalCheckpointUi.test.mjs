import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { z } from 'zod';
import {
  AgentCheckpointStore,
  CHECKPOINT_POLICY_VERSION,
  createMemoryCheckpointAdapter,
} from './checkpoint.ts';
import { createGuardedTool } from './toolLoopRunner.ts';
import {
  createToolApprovalRequest,
  verifyApprovalDecision,
} from './toolPolicy.ts';
import { createHarnessState } from './types.ts';

// Pre-transform the real `.tsx` UI files with Vite's Oxc transformer so Node's
// ESM runner can import `AgentApprovalCard.tsx` directly with real Plip UI primitives.
const badgeUrl = new URL('../../../components/common/Badge.tsx', import.meta.url).href;
const buttonUrl = new URL('../../../components/common/Button.tsx', import.meta.url).href;
const iconsUrl = new URL('../../../components/icons/IconfontIcons.tsx', import.meta.url).href;
const tsxUrls = [
  new URL('../components/AgentApprovalCard.tsx', import.meta.url).href,
  badgeUrl,
  buttonUrl,
  iconsUrl,
];
const transformedTsx = new Map();
for (const fileUrl of tsxUrls) {
  const filePath = fileURLToPath(fileUrl);
  const { code } = await transformWithOxc(readFileSync(filePath, 'utf8'), filePath, {
    lang: 'tsx',
    jsx: { runtime: 'automatic' },
  });
  transformedTsx.set(fileUrl, code);
}

const VIRTUAL_HOST_SDK_URL = 'plip-test:///hostSdk.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === '../../../core/plugins/hostSdk' ||
      specifier.endsWith('/core/plugins/hostSdk') ||
      specifier.endsWith('/core/plugins/hostSdk.ts')
    ) {
      return { url: VIRTUAL_HOST_SDK_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_HOST_SDK_URL) {
      return {
        format: 'module',
        source: [
          `export { Badge } from ${JSON.stringify(badgeUrl)};`,
          `export { Button } from ${JSON.stringify(buttonUrl)};`,
          `export { Check, CircleAlert, Clock, RotateCcw, X } from ${JSON.stringify(iconsUrl)};`,
          `export function useLocale() { return globalThis.__plipApprovalUiTestLocale ?? 'zh-CN'; }`,
        ].join('\n'),
        shortCircuit: true,
      };
    }
    const compiled = transformedTsx.get(url);
    if (compiled !== undefined) {
      return {
        format: 'module',
        source: compiled,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  AgentApprovalCard,
  AgentCheckpointResumeBanner,
  buildConversationRunId,
  buildResumePromptFromCheckpoint,
  clearConversationCheckpoints,
  createPendingApprovalController,
  extractConversationIdFromRunId,
  findRecoverableCheckpointForConversation,
  formatApprovalArgsPreview,
} = await import('../components/AgentApprovalCard.tsx');

function makeRequest(overrides = {}) {
  return createToolApprovalRequest({
    runId: 'conv:c1:run_1',
    toolCallId: 'tc_1',
    toolName: 'download_book_from_source',
    riskLevel: 'high-risk',
    args: { external_id: 'ext-42', title: '三体', format: 'epub' },
    now: 1_700_000_000_000,
    ttlMs: 60_000,
    ...overrides,
  });
}

test('createPendingApprovalController resolves approve/deny decisions and enforces single-settlement idempotency', async () => {
  let clock = 1_700_000_000_000;
  const snapshots = [];
  const controller = createPendingApprovalController({
    now: () => clock,
    onChange: (snap) => snapshots.push(snap.map((item) => item.request.ticketId)),
  });

  // 1. Approve flow
  const req1 = makeRequest({ ticketId: 'apr_approve_1', now: clock, ttlMs: 60_000 });
  const p1 = controller.requestApproval('tab-1', req1);
  assert.equal(controller.pendingCount('tab-1'), 1);
  assert.equal(controller.getPending('tab-1')?.request.ticketId, 'apr_approve_1');

  clock += 5_000;
  const entry1 = controller.getPending('tab-1');
  assert.equal(controller.approve('apr_approve_1'), true);
  const d1 = await p1;
  assert.equal(d1.approved, true);
  assert.equal(d1.ticketId, req1.ticketId);
  assert.equal(d1.canonicalArgsHash, req1.canonicalArgsHash);
  assert.equal(d1.decidedAt, clock);
  assert.deepEqual(verifyApprovalDecision(req1, d1, clock), { ok: true });
  assert.equal(controller.pendingCount('tab-1'), 0);

  // Duplicate / late resolves must be safe no-ops without firing onChange again.
  const snapCountAfterApprove = snapshots.length;
  assert.equal(controller.approve('apr_approve_1'), false);
  assert.equal(controller.deny('apr_approve_1', 'late deny'), false);
  assert.equal(entry1.resolve(false, 'late entry resolve'), false);
  assert.equal(snapshots.length, snapCountAfterApprove);

  // 2. Deny flow
  const req2 = makeRequest({ ticketId: 'apr_deny_1', now: clock, ttlMs: 60_000 });
  const p2 = controller.requestApproval('tab-1', req2);
  assert.equal(controller.deny('apr_deny_1', '暂不下载该书'), true);
  const d2 = await p2;
  assert.equal(d2.approved, false);
  assert.equal(d2.ticketId, req2.ticketId);
  assert.equal(d2.canonicalArgsHash, req2.canonicalArgsHash);
  assert.equal(d2.reason, '暂不下载该书');
  const verifiedDeny = verifyApprovalDecision(req2, d2, clock);
  assert.equal(verifiedDeny.ok, false);
  if (!verifiedDeny.ok) assert.equal(verifiedDeny.reason, 'denied');
  assert.equal(controller.pendingCount(), 0);

  controller.dispose();
});

test('createPendingApprovalController handles AbortSignal cancellation, expiry, tab close, and FIFO queuing cleanly', async () => {
  let clock = 1_700_000_000_000;
  const scheduled = new Map();
  let nextTimerId = 1;
  const clearedIds = [];

  const controller = createPendingApprovalController({
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => {
      clearedIds.push(id);
      scheduled.delete(id);
    },
  });

  // 1. In-flight AbortSignal cancellation settles immediately and cleans up timer.
  const ac = new AbortController();
  const reqAbort = makeRequest({ ticketId: 'apr_abort_1', now: clock, ttlMs: 60_000 });
  const pAbort = controller.requestApproval('tab-a', reqAbort, ac.signal);
  assert.equal(controller.pendingCount('tab-a'), 1);
  assert.equal(scheduled.size, 1);

  ac.abort(new Error('user stopped'));
  const dAbort = await pAbort;
  assert.equal(dAbort.approved, false);
  assert.equal(dAbort.reason, 'aborted');
  assert.equal(controller.pendingCount('tab-a'), 0);
  assert.equal(scheduled.size, 0);
  assert.equal(clearedIds.length, 1);

  // 2. Pre-aborted AbortSignal never adds pending state or timers.
  const preAborted = new AbortController();
  preAborted.abort();
  const reqPreAbort = makeRequest({ ticketId: 'apr_pre_abort', now: clock, ttlMs: 60_000 });
  const dPreAbort = await controller.requestApproval('tab-a', reqPreAbort, preAborted.signal);
  assert.equal(dPreAbort.approved, false);
  assert.equal(dPreAbort.reason, 'aborted');
  assert.equal(controller.pendingCount('tab-a'), 0);
  assert.equal(scheduled.size, 0);

  // 3. TTL expiry via timer callback auto-denies cleanly.
  const reqExp = makeRequest({ ticketId: 'apr_exp_1', now: clock, ttlMs: 10_000 });
  const pExp = controller.requestApproval('tab-a', reqExp);
  assert.equal(scheduled.size, 1);
  const [expEntry] = Array.from(scheduled.values());
  assert.equal(expEntry.ms, 10_000);
  clock += 10_001;
  expEntry.fn();
  const dExp = await pExp;
  assert.equal(dExp.approved, false);
  assert.equal(dExp.reason, 'expired');
  assert.equal(controller.pendingCount('tab-a'), 0);

  // 4. Attempting approve() after clock passed expiresAt still denies as expired.
  const reqLateClock = makeRequest({ ticketId: 'apr_late_clock', now: clock, ttlMs: 5_000 });
  const pLateClock = controller.requestApproval('tab-a', reqLateClock);
  clock += 6_000;
  controller.approve('apr_late_clock');
  const dLateClock = await pLateClock;
  assert.equal(dLateClock.approved, false);
  assert.equal(dLateClock.reason, 'expired');

  // 5. Multiple queued requests on same tab + isolated cancelTab.
  const reqQ1 = makeRequest({ ticketId: 'apr_q1', now: clock, ttlMs: 60_000 });
  const reqQ2 = makeRequest({ ticketId: 'apr_q2', now: clock, ttlMs: 60_000 });
  const reqOtherTab = makeRequest({ ticketId: 'apr_other', now: clock, ttlMs: 60_000 });
  const pQ1 = controller.requestApproval('tab-1', reqQ1);
  const pQ2 = controller.requestApproval('tab-1', reqQ2);
  const pOther = controller.requestApproval('tab-2', reqOtherTab);

  assert.equal(controller.pendingCount('tab-1'), 2);
  assert.equal(controller.getPending('tab-1')?.request.ticketId, 'apr_q1');
  assert.equal(controller.cancelTab('tab-1', 'tab_closed'), 2);

  const [dQ1, dQ2] = await Promise.all([pQ1, pQ2]);
  assert.equal(dQ1.approved, false);
  assert.equal(dQ1.reason, 'tab_closed');
  assert.equal(dQ2.approved, false);
  assert.equal(dQ2.reason, 'tab_closed');
  assert.equal(controller.pendingCount('tab-1'), 0);

  // tab-2 must remain untouched until decided.
  assert.equal(controller.pendingCount('tab-2'), 1);
  assert.equal(controller.approve('apr_other'), true);
  assert.equal((await pOther).approved, true);
  assert.equal(scheduled.size, 0);
});

test('createPendingApprovalController integrates cleanly with createGuardedTool for high-risk tools', async () => {
  const controller = createPendingApprovalController();
  const state = createHarnessState();
  const executedWriteKeys = new Set();
  let executions = 0;

  const dlTool = createGuardedTool(
    async ({ external_id }) => {
      executions += 1;
      return JSON.stringify({ ok: true, external_id });
    },
    {
      name: 'download_book_from_source',
      description: 'Download book',
      schema: z.object({ external_id: z.string() }),
    },
    {
      state,
      inFlightFingerprints: new Set(),
      emit: () => {},
      runId: 'conv:c9:run_1',
      approvalHandler: controller.createHandler('tab-live'),
      executedWriteKeys,
    },
  );

  // First call: user denies -> blocked without incrementing consecutiveToolErrors.
  const denyExecPromise = dlTool.execute({ external_id: 'b-deny' }, { toolCallId: 'c1', messages: [] });
  const pendingDeny = controller.getPending('tab-live');
  assert.ok(pendingDeny);
  controller.deny(pendingDeny.request.ticketId, '用户拒绝');
  const denyOut = JSON.parse(await denyExecPromise);
  assert.equal(denyOut.ok, false);
  assert.equal(denyOut.approval_denied, true);
  assert.equal(executions, 0);
  assert.equal(state.consecutiveToolErrors, 0);

  // Second call: user approves -> executes and records executedWriteKeys.
  const allowExecPromise = dlTool.execute({ external_id: 'b-ok' }, { toolCallId: 'c2', messages: [] });
  const pendingAllow = controller.getPending('tab-live');
  assert.ok(pendingAllow);
  controller.approve(pendingAllow.request.ticketId);
  const allowOut = JSON.parse(await allowExecPromise);
  assert.equal(allowOut.ok, true);
  assert.equal(allowOut.external_id, 'b-ok');
  assert.equal(executions, 1);
  assert.equal(executedWriteKeys.size, 1);

  controller.dispose();
});

test('formatApprovalArgsPreview redacts secrets/tokens/cookies/passwords, keeps book metadata, and truncates safely', () => {
  const circular = { label: 'loop' };
  circular.self = circular;

  const preview = formatApprovalArgsPreview(
    {
      title: '三体',
      author: '刘慈欣',
      api_key: 'sk-live-secret-9999',
      accessToken: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
      cookie: 'session_id=topsecretcookie; Path=/',
      password: 'my-super-password',
    },
    { maxEntries: 10 },
  );

  const byKey = new Map(preview.entries.map((entry) => [entry.key, entry]));
  assert.equal(byKey.get('title')?.value, '三体');
  assert.equal(byKey.get('title')?.redacted, false);
  // Book `author` must NOT falsely trigger `auth` redaction!
  assert.equal(byKey.get('author')?.value, '刘慈欣');
  assert.equal(byKey.get('author')?.redacted, false);

  for (const secretKey of ['api_key', 'accessToken', 'cookie', 'password']) {
    assert.equal(byKey.get(secretKey)?.value, '[REDACTED]');
    assert.equal(byKey.get(secretKey)?.redacted, true);
  }
  assert.equal(preview.text.includes('sk-live-secret'), false);
  assert.equal(preview.text.includes('eyJhbGci'), false);
  assert.equal(preview.text.includes('topsecretcookie'), false);
  assert.equal(preview.text.includes('my-super-password'), false);

  // Nested objects/arrays, Bearer values, data URIs, circular objects, and huge strings.
  const complex = formatApprovalArgsPreview(
    {
      headers: {
        Authorization: 'Bearer super-secret-bearer',
        'Set-Cookie': 'sid=abc',
        Accept: 'application/json',
      },
      rawHeader: 'Bearer hidden-token-value',
      cover: 'data:image/png;base64,AAAAABBBBBCCCCC',
      longText: 'A'.repeat(500),
      cyclic: circular,
      extra1: 'one',
      extra2: 'two',
    },
    { maxEntries: 5, maxValueChars: 60, maxTotalChars: 220 },
  );

  assert.equal(complex.truncated, true);
  assert.equal(complex.entries.length, 5);
  assert.ok(complex.text.length <= 220);
  assert.equal(complex.text.includes('super-secret-bearer'), false);
  assert.equal(complex.text.includes('sid=abc'), false);
  assert.equal(complex.text.includes('hidden-token-value'), false);
  assert.equal(complex.text.includes('AAAAABBBBBCCCCC'), false);

  const rawHeaderEntry = complex.entries.find((e) => e.key === 'rawHeader');
  assert.equal(rawHeaderEntry?.value, '[REDACTED]');
  assert.equal(rawHeaderEntry?.redacted, true);
  const coverEntry = complex.entries.find((e) => e.key === 'cover');
  assert.equal(coverEntry?.value, '[binary data omitted]');
  const longEntry = complex.entries.find((e) => e.key === 'longText');
  assert.ok((longEntry?.value.length ?? 0) <= 60);
  assert.ok(longEntry?.value.endsWith('…'));

  // Empty / undefined args
  assert.deepEqual(formatApprovalArgsPreview({ a: undefined }), {
    entries: [],
    text: '',
    truncated: false,
  });
});

test('buildResumePromptFromCheckpoint preserves executed-write idempotency guardrails and omits private data', () => {
  const publicCheckpoint = {
    runId: buildConversationRunId('conv_pub', 'run_1'),
    policyVersion: CHECKPOINT_POLICY_VERSION,
    status: 'failed',
    scopeBookId: 'book_1',
    isPrivateContext: false,
    userPrompt: '帮我下载《三体》并导出重点读书笔记',
    round: 3,
    appliedSteers: ['优先选择 EPUB 格式'],
    evidenceIds: ['ev_1', 'ev_2'],
    executedWriteKeys: [
      'download_book_from_source:{"external_id":"ext-1","token":"should-not-leak"}',
      'export_notes_via_plugin:{"book_id":"book_1","target":"notion"}',
    ],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
  };

  const publicPrompt = buildResumePromptFromCheckpoint(publicCheckpoint, { locale: 'zh-CN' });
  assert.ok(publicPrompt.includes('帮我下载《三体》并导出重点读书笔记'));
  assert.ok(publicPrompt.includes('优先选择 EPUB 格式'));
  assert.ok(publicPrompt.includes('不要重复执行已完成写入'));
  assert.ok(publicPrompt.includes('download_book_from_source'));
  assert.ok(publicPrompt.includes('export_notes_via_plugin'));
  // Never dump raw serialized JSON arguments from executedWriteKeys into the continuation prompt!
  assert.equal(publicPrompt.includes('should-not-leak'), false);
  assert.equal(publicPrompt.includes('ext-1'), false);

  // Private checkpoint MUST omit all prompt, steers, evidence IDs, scope, and raw args,
  // while keeping the executed-write idempotency guardrail.
  const privateCheckpoint = {
    runId: buildConversationRunId('conv_priv', 'run_2'),
    policyVersion: CHECKPOINT_POLICY_VERSION,
    status: 'paused',
    scopeBookId: 'priv_book_99',
    isPrivateContext: true,
    userPrompt: 'TOP_SECRET_PRIVATE_DIARY_CONTENT',
    appliedSteers: ['PRIVATE_STEER_DETAIL'],
    evidenceIds: ['priv_ev_secret_1'],
    executedWriteKeys: [
      'create_reading_note:{"quote":"PRIVATE_QUOTE_PAYLOAD"}',
    ],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
  };

  const privatePrompt = buildResumePromptFromCheckpoint(privateCheckpoint, { locale: 'zh-CN' });
  assert.ok(privatePrompt.includes('不要重复执行已完成写入'));
  assert.equal(privatePrompt.includes('TOP_SECRET_PRIVATE_DIARY_CONTENT'), false);
  assert.equal(privatePrompt.includes('PRIVATE_STEER_DETAIL'), false);
  assert.equal(privatePrompt.includes('priv_ev_secret_1'), false);
  assert.equal(privatePrompt.includes('priv_book_99'), false);
  assert.equal(privatePrompt.includes('PRIVATE_QUOTE_PAYLOAD'), false);
});

test('checkpoint recovery lookup enforces conversation matching, privacy isolation, completion clearing, and dismissal', () => {
  const store = new AgentCheckpointStore(createMemoryCheckpointAdapter());
  const now = 1_700_000_100_000;

  assert.equal(extractConversationIdFromRunId(buildConversationRunId('conv_abc', 'run_9')), 'conv_abc');
  assert.equal(extractConversationIdFromRunId('run_legacy_without_prefix'), null);

  // Non-private failed checkpoint is recoverable for its conversation.
  const failedRunId = buildConversationRunId('conv_1', 'run_1');
  store.save({
    runId: failedRunId,
    policyVersion: CHECKPOINT_POLICY_VERSION,
    status: 'failed',
    scopeBookId: 'book_pub',
    isPrivateContext: false,
    userPrompt: '总结第三章',
    round: 2,
    appliedSteers: [],
    evidenceIds: ['e1'],
    executedWriteKeys: [],
    createdAt: now - 5_000,
    updatedAt: now - 2_000,
  });

  const found = findRecoverableCheckpointForConversation(store, 'conv_1', { now });
  assert.equal(found?.runId, failedRunId);
  assert.equal(findRecoverableCheckpointForConversation(store, 'conv_other', { now }), null);

  // If the book later becomes private, checkpoint must NOT be surfaced.
  const blockedWhenPrivatized = findRecoverableCheckpointForConversation(store, 'conv_1', {
    now,
    isPrivateBook: (bookId) => bookId === 'book_pub',
  });
  assert.equal(blockedWhenPrivatized, null);

  // If a newer run completes for the same conversation, older failed checkpoint must not resurface.
  store.save({
    runId: buildConversationRunId('conv_1', 'run_2'),
    policyVersion: CHECKPOINT_POLICY_VERSION,
    status: 'completed',
    scopeBookId: 'book_pub',
    isPrivateContext: false,
    userPrompt: '新问题',
    round: 1,
    appliedSteers: [],
    evidenceIds: [],
    executedWriteKeys: [],
    finishReason: 'completed',
    createdAt: now - 1_000,
    updatedAt: now,
  });
  assert.equal(findRecoverableCheckpointForConversation(store, 'conv_1', { now }), null);

  // Private checkpoints are NEVER recoverable.
  store.save({
    runId: buildConversationRunId('conv_priv', 'run_1'),
    policyVersion: CHECKPOINT_POLICY_VERSION,
    status: 'paused',
    scopeBookId: 'book_priv',
    isPrivateContext: true,
    userPrompt: 'secret',
    round: 2,
    appliedSteers: [],
    evidenceIds: [],
    executedWriteKeys: [],
    createdAt: now - 2_000,
    updatedAt: now - 1_000,
  });
  assert.equal(findRecoverableCheckpointForConversation(store, 'conv_priv', { now }), null);

  // Zero-progress checkpoints (crashed before completing any step, write, or evidence)
  // must NOT surface a noisy "上次任务未完成" banner.
  store.save({
    runId: buildConversationRunId('conv_zero', 'run_1'),
    policyVersion: CHECKPOINT_POLICY_VERSION,
    status: 'running',
    scopeBookId: 'book_pub',
    isPrivateContext: false,
    userPrompt: '帮我看看最近的文章',
    round: 0,
    appliedSteers: [],
    evidenceIds: [],
    executedWriteKeys: [],
    createdAt: now - 2_000,
    updatedAt: now - 1_000,
  });
  assert.equal(findRecoverableCheckpointForConversation(store, 'conv_zero', { now }), null);

  // Explicitly cancelled runs must NEVER resurface a resume banner even if writes occurred.
  store.save({
    runId: buildConversationRunId('conv_cancel', 'run_1'),
    policyVersion: CHECKPOINT_POLICY_VERSION,
    status: 'cancelled',
    scopeBookId: 'book_pub',
    isPrivateContext: false,
    userPrompt: '手动停止的任务',
    round: 2,
    appliedSteers: [],
    evidenceIds: ['e1'],
    executedWriteKeys: ['create_reading_note:{}'],
    createdAt: now - 2_000,
    updatedAt: now - 1_000,
  });
  assert.equal(findRecoverableCheckpointForConversation(store, 'conv_cancel', { now }), null);

  // Clearing conversation checkpoints removes all entries for that conversation.
  const removed = clearConversationCheckpoints(store, 'conv_1');
  assert.equal(removed, 2);
  assert.equal(store.load(failedRunId), null);
});

test('AgentApprovalCard and AgentCheckpointResumeBanner render expected accessible markup without leaking secrets', () => {
  const req = makeRequest({
    toolName: 'export_notes_via_plugin',
    args: {
      book_title: '红楼梦',
      api_token: 'super-secret-token-xyz',
    },
    now: Date.now(),
    ttlMs: 90_000,
  });

  const cardHtml = renderToStaticMarkup(
    React.createElement(AgentApprovalCard, {
      request: req,
      queuedCount: 2,
      onApprove: () => {},
      onDeny: () => {},
    }),
  );

  assert.ok(cardHtml.includes('高风险操作确认'));
  assert.ok(cardHtml.includes('export_notes_via_plugin'));
  assert.ok(cardHtml.includes('红楼梦'));
  assert.ok(cardHtml.includes('[REDACTED]'));
  assert.equal(cardHtml.includes('super-secret-token-xyz'), false);
  assert.ok(cardHtml.includes('允许执行'));
  assert.ok(cardHtml.includes('拒绝'));
  assert.ok(cardHtml.includes('1/2'));

  const bannerHtml = renderToStaticMarkup(
    React.createElement(AgentCheckpointResumeBanner, {
      checkpoint: {
        runId: buildConversationRunId('conv_ui', 'run_1'),
        policyVersion: CHECKPOINT_POLICY_VERSION,
        status: 'paused',
        isPrivateContext: false,
        userPrompt: '继续分析章节结构',
        round: 3,
        appliedSteers: [],
        evidenceIds: [],
        executedWriteKeys: [],
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 5_000,
      },
      onResume: () => {},
      onDismiss: () => {},
    }),
  );

  assert.ok(bannerHtml.includes('上次任务未完成（已完成 3 步）'));
  assert.ok(bannerHtml.includes('从断点继续'));
  assert.ok(bannerHtml.includes('忽略'));
});

test('createPendingApprovalController supports allowForSession option while preserving backward compatibility', async () => {
  let clock = 1_700_000_000_000;
  const controller = createPendingApprovalController({ now: () => clock });

  // 1. approve(ticketId, { allowForSession: true }) sets allowForSession: true
  const reqSession = makeRequest({ ticketId: 'apr_session_1', now: clock, ttlMs: 60_000 });
  const pSession = controller.requestApproval('tab-1', reqSession);
  assert.equal(controller.approve('apr_session_1', { allowForSession: true }), true);
  const dSession = await pSession;
  assert.equal(dSession.approved, true);
  assert.equal(dSession.allowForSession, true);
  assert.deepEqual(verifyApprovalDecision(reqSession, dSession, clock), { ok: true });

  // 2. approve(ticketId) without options keeps allowForSession undefined
  const reqOnce = makeRequest({ ticketId: 'apr_once_1', now: clock, ttlMs: 60_000 });
  const pOnce = controller.requestApproval('tab-1', reqOnce);
  assert.equal(controller.approve('apr_once_1'), true);
  const dOnce = await pOnce;
  assert.equal(dOnce.approved, true);
  assert.equal(dOnce.allowForSession, undefined);
  assert.equal('allowForSession' in dOnce, false);
  assert.deepEqual(verifyApprovalDecision(reqOnce, dOnce, clock), { ok: true });

  // 3. approve(ticketId, { allowForSession: false }) keeps allowForSession undefined
  const reqFalse = makeRequest({ ticketId: 'apr_false_1', now: clock, ttlMs: 60_000 });
  const pFalse = controller.requestApproval('tab-1', reqFalse);
  assert.equal(controller.approve('apr_false_1', { allowForSession: false }), true);
  const dFalse = await pFalse;
  assert.equal(dFalse.approved, true);
  assert.equal(dFalse.allowForSession, undefined);

  // 4. entry.resolve supports options and ignores allowForSession when denied
  const reqEntryApprove = makeRequest({ ticketId: 'apr_entry_ok', now: clock, ttlMs: 60_000 });
  const pEntryApprove = controller.requestApproval('tab-1', reqEntryApprove);
  const entryApprove = controller.getPending('tab-1');
  assert.ok(entryApprove);
  assert.equal(entryApprove.resolve(true, undefined, { allowForSession: true }), true);
  const dEntryApprove = await pEntryApprove;
  assert.equal(dEntryApprove.approved, true);
  assert.equal(dEntryApprove.allowForSession, true);

  const reqEntryDeny = makeRequest({ ticketId: 'apr_entry_deny', now: clock, ttlMs: 60_000 });
  const pEntryDeny = controller.requestApproval('tab-1', reqEntryDeny);
  const entryDeny = controller.getPending('tab-1');
  assert.ok(entryDeny);
  assert.equal(entryDeny.resolve(false, 'manual deny', { allowForSession: true }), true);
  const dEntryDeny = await pEntryDeny;
  assert.equal(dEntryDeny.approved, false);
  assert.equal(dEntryDeny.allowForSession, undefined);

  // 5. Expired approve with allowForSession: true must still deny and omit allowForSession
  const reqExpired = makeRequest({ ticketId: 'apr_session_expired', now: clock, ttlMs: 5_000 });
  const pExpired = controller.requestApproval('tab-1', reqExpired);
  clock += 6_000;
  assert.equal(controller.approve('apr_session_expired', { allowForSession: true }), true);
  const dExpired = await pExpired;
  assert.equal(dExpired.approved, false);
  assert.equal(dExpired.reason, 'expired');
  assert.equal(dExpired.allowForSession, undefined);

  controller.dispose();
});

test('AgentApprovalCard renders session-allow button with 4-locale copy only when allowed', () => {
  const activeReq = makeRequest({
    toolName: 'download_book_from_source',
    riskLevel: 'high-risk',
    now: Date.now(),
    ttlMs: 90_000,
  });

  try {
    // Omitting onApproveForSession hides the session button.
    globalThis.__plipApprovalUiTestLocale = 'zh-CN';
    const withoutSessionHtml = renderToStaticMarkup(
      React.createElement(AgentApprovalCard, {
        request: activeReq,
        onApprove: () => {},
        onDeny: () => {},
      }),
    );
    assert.equal(withoutSessionHtml.includes('本次会话允许'), false);

    // Supplying onApproveForSession renders a soft sm button between Deny and Allow across all 4 locales.
    const expectedLocaleCopy = [
      ['zh-CN', '拒绝', '本次会话允许', '允许执行'],
      ['zh-TW', '拒絕', '本次工作階段允許', '允許執行'],
      ['en', 'Deny', 'Allow in session', 'Allow'],
      ['ja', '拒否', 'このセッションで許可', '実行を許可'],
    ];

    for (const [locale, denyText, sessionText, allowText] of expectedLocaleCopy) {
      globalThis.__plipApprovalUiTestLocale = locale;
      const html = renderToStaticMarkup(
        React.createElement(AgentApprovalCard, {
          request: activeReq,
          onApprove: () => {},
          onApproveForSession: () => {},
          onDeny: () => {},
        }),
      );
      assert.ok(html.includes(sessionText), `expected ${locale} session label "${sessionText}"`);
      assert.ok(html.includes('data-variant="soft"'), `expected soft button variant for ${locale}`);
      assert.ok(html.includes('data-size="sm"'), `expected sm button size for ${locale}`);
      const denyIdx = html.indexOf(denyText);
      const sessionIdx = html.indexOf(sessionText);
      const allowIdx = html.lastIndexOf(allowText);
      assert.ok(denyIdx >= 0 && sessionIdx > denyIdx && allowIdx > sessionIdx, `expected Deny < Session < Allow order for ${locale}`);
    }

    // Forbidden tools must NEVER render the session-allow button even when callback is provided.
    globalThis.__plipApprovalUiTestLocale = 'zh-CN';
    const forbiddenReq = makeRequest({
      toolName: 'danger_forbidden_tool',
      riskLevel: 'forbidden',
      now: Date.now(),
      ttlMs: 90_000,
    });
    const forbiddenHtml = renderToStaticMarkup(
      React.createElement(AgentApprovalCard, {
        request: forbiddenReq,
        onApprove: () => {},
        onApproveForSession: () => {},
        onDeny: () => {},
      }),
    );
    assert.equal(forbiddenHtml.includes('本次会话允许'), false);

    // Expired requests render the session-allow button in disabled state.
    const expiredReq = makeRequest({
      toolName: 'download_book_from_source',
      riskLevel: 'high-risk',
      now: Date.now() - 120_000,
      ttlMs: 60_000,
    });
    const expiredHtml = renderToStaticMarkup(
      React.createElement(AgentApprovalCard, {
        request: expiredReq,
        onApprove: () => {},
        onApproveForSession: () => {},
        onDeny: () => {},
      }),
    );
    assert.match(expiredHtml, /data-variant="soft"[^>]*disabled=""[^>]*><span>本次会话允许<\/span>/);
  } finally {
    delete globalThis.__plipApprovalUiTestLocale;
  }
});
