import React, { useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  Check,
  CircleAlert,
  Clock,
  RotateCcw,
  useLocale,
  X,
} from '../../../core/plugins/hostSdk';
import {
  DEFAULT_PLIP_TOOL_POLICIES,
  type ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
} from '../harness/toolPolicy';
import type { AgentCheckpointRecord, AgentCheckpointStore } from '../harness/checkpoint';

export interface LocalizedTextMap {
  'zh-CN': string;
  'zh-TW': string;
  en: string;
  ja: string;
}

export function pickText(locale: string, map: LocalizedTextMap): string {
  if (locale === 'zh-CN') return map['zh-CN'];
  if (locale === 'zh-TW') return map['zh-TW'];
  if (locale === 'ja') return map.ja;
  if (locale === 'en') return map.en;
  if (locale.startsWith('zh-Hant') || locale.startsWith('zh-TW') || locale.startsWith('zh-HK')) {
    return map['zh-TW'];
  }
  if (locale.startsWith('zh')) return map['zh-CN'];
  if (locale.startsWith('ja')) return map.ja;
  return map.en;
}

// ============================================================================
// Pure Testable Helpers: Argument Preview Redaction & Truncation
// ============================================================================

export interface ApprovalArgPreviewEntry {
  key: string;
  value: string;
  redacted: boolean;
}

export interface ApprovalArgsPreviewOptions {
  maxEntries?: number;
  maxValueChars?: number;
  maxTotalChars?: number;
}

export interface ApprovalArgsPreviewResult {
  entries: ApprovalArgPreviewEntry[];
  text: string;
  truncated: boolean;
}

const REDACTED_PLACEHOLDER = '[REDACTED]';
const MAX_PREVIEW_DEPTH = 3;

const SENSITIVE_KEY_WORDS = new Set([
  'secret',
  'secrets',
  'token',
  'tokens',
  'cookie',
  'cookies',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'passphrase',
  'auth',
  'authorization',
  'bearer',
  'credential',
  'credentials',
  'apikey',
  'privatekey',
  'accesskey',
  'sessionid',
  'sessionkey',
  'csrf',
  'xsrf',
  'signature',
  'oauth',
  'jwt',
]);

const SENSITIVE_KEY_PAIRS = new Set([
  'api:key',
  'private:key',
  'access:key',
  'secret:key',
  'signing:key',
  'client:secret',
  'session:id',
  'session:key',
  'auth:header',
  'set:cookie',
]);

const SENSITIVE_VALUE_RE = /^\s*(?:Bearer\s+\S+|Basic\s+[A-Za-z0-9+/=]{8,})/i;
const DATA_URI_BASE64_RE = /^\s*data:[^;]+;base64,/i;

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveArgKey(key: string): boolean {
  const words = splitKeyWords(key);
  for (let i = 0; i < words.length; i += 1) {
    if (SENSITIVE_KEY_WORDS.has(words[i])) return true;
    if (i + 1 < words.length && SENSITIVE_KEY_PAIRS.has(`${words[i]}:${words[i + 1]}`)) {
      return true;
    }
  }
  return false;
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function truncateText(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const safeMax = Math.max(4, maxChars);
  if (raw.length <= safeMax) return { text: raw, truncated: false };
  return { text: `${raw.slice(0, safeMax - 1).trimEnd()}…`, truncated: true };
}

function sanitizeNestedValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  maxLeafChars: number,
  state: { truncated: boolean; redacted: boolean }
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (SENSITIVE_VALUE_RE.test(value)) {
      state.redacted = true;
      return REDACTED_PLACEHOLDER;
    }
    if (DATA_URI_BASE64_RE.test(value)) {
      state.truncated = true;
      return '[binary data omitted]';
    }
    const clean = collapseWhitespace(value);
    const clipped = truncateText(clean, maxLeafChars);
    if (clipped.truncated) state.truncated = true;
    return clipped.text;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return String(value);

  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_PREVIEW_DEPTH) {
    state.truncated = true;
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const cap = 4;
      const out = value
        .slice(0, cap)
        .map((item) => sanitizeNestedValue(item, depth + 1, seen, maxLeafChars, state));
      if (value.length > cap) {
        state.truncated = true;
        out.push(`+${value.length - cap} more`);
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    const cap = 6;
    for (const [k, v] of entries.slice(0, cap)) {
      if (isSensitiveArgKey(k)) {
        state.redacted = true;
        out[k] = REDACTED_PLACEHOLDER;
      } else {
        out[k] = sanitizeNestedValue(v, depth + 1, seen, maxLeafChars, state);
      }
    }
    if (entries.length > cap) {
      state.truncated = true;
      out['…'] = `+${entries.length - cap} more`;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Formats tool invocation arguments into a concise, secret-redacted, length-bounded
 * preview safe for inline approval UI rendering.
 */
export function formatApprovalArgsPreview(
  args: Record<string, unknown> | null | undefined,
  options?: ApprovalArgsPreviewOptions
): ApprovalArgsPreviewResult {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { entries: [], text: '', truncated: false };
  }

  const maxEntries = Math.max(1, options?.maxEntries ?? 6);
  const maxValueChars = Math.max(8, options?.maxValueChars ?? 80);
  const maxTotalChars = Math.max(24, options?.maxTotalChars ?? 320);

  const rawEntries = Object.entries(args).filter(([, value]) => value !== undefined);
  if (rawEntries.length === 0) {
    return { entries: [], text: '', truncated: false };
  }

  let truncated = rawEntries.length > maxEntries;
  const previewEntries: ApprovalArgPreviewEntry[] = [];

  for (const [key, rawValue] of rawEntries.slice(0, maxEntries)) {
    if (isSensitiveArgKey(key)) {
      previewEntries.push({ key, value: REDACTED_PLACEHOLDER, redacted: true });
      continue;
    }

    if (typeof rawValue === 'string') {
      if (SENSITIVE_VALUE_RE.test(rawValue)) {
        previewEntries.push({ key, value: REDACTED_PLACEHOLDER, redacted: true });
        continue;
      }
      if (DATA_URI_BASE64_RE.test(rawValue)) {
        truncated = true;
        previewEntries.push({ key, value: '[binary data omitted]', redacted: false });
        continue;
      }
      const clean = collapseWhitespace(rawValue);
      const clipped = truncateText(clean, maxValueChars);
      if (clipped.truncated) truncated = true;
      previewEntries.push({ key, value: clipped.text, redacted: false });
      continue;
    }

    if (typeof rawValue === 'number' || typeof rawValue === 'boolean' || rawValue === null) {
      previewEntries.push({ key, value: String(rawValue), redacted: false });
      continue;
    }

    const nestedState = { truncated: false, redacted: false };
    const sanitized = sanitizeNestedValue(rawValue, 0, new WeakSet<object>(), maxValueChars, nestedState);
    if (nestedState.truncated) truncated = true;
    let serialized: string;
    try {
      serialized = JSON.stringify(sanitized);
    } catch {
      serialized = String(sanitized);
    }
    const clipped = truncateText(serialized, maxValueChars);
    if (clipped.truncated) truncated = true;
    previewEntries.push({
      key,
      value: clipped.text,
      redacted: nestedState.redacted,
    });
  }

  const joined = previewEntries.map((item) => `${item.key}: ${item.value}`).join(' · ');
  const totalClipped = truncateText(joined, maxTotalChars);
  if (totalClipped.truncated) truncated = true;

  return {
    entries: previewEntries,
    text: totalClipped.text,
    truncated,
  };
}

// ============================================================================
// Pure Testable Helpers: Pending Tool Approval State Controller
// ============================================================================

export interface PendingApprovalEntry {
  tabId: string;
  runId: string;
  request: ToolApprovalRequest;
  resolve: (
    approved: boolean,
    reason?: string,
    options?: { allowForSession?: boolean }
  ) => boolean;
}

export interface PendingApprovalControllerOptions {
  now?: () => number;
  onChange?: (snapshot: readonly PendingApprovalEntry[]) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface PendingApprovalController {
  createHandler(tabId: string): ToolApprovalHandler;
  requestApproval(
    tabId: string,
    request: ToolApprovalRequest,
    signal?: AbortSignal
  ): Promise<ToolApprovalDecision>;
  approve(ticketId: string, options?: { allowForSession?: boolean }): boolean;
  deny(ticketId: string, reason?: string): boolean;
  cancelTab(tabId: string, reason?: string): number;
  getPending(tabId?: string): PendingApprovalEntry | null;
  listPending(tabId?: string): PendingApprovalEntry[];
  pendingCount(tabId?: string): number;
  dispose(reason?: string): void;
}

const DEFAULT_DENY_REASON = '用户已拒绝该高风险操作，未执行任何变更。';
const MAX_SAFE_TIMER_MS = 2_147_483_647;

interface InternalPendingApproval {
  entry: PendingApprovalEntry;
  settle: (
    approved: boolean,
    reason?: string,
    options?: { allowForSession?: boolean }
  ) => boolean;
}

/**
 * Pure, DOM-free state controller bridging Harness 2.0's `ToolApprovalHandler`
 * with multi-tab UI approval cards. Guarantees single-settlement idempotency,
 * immediate AbortSignal cancellation cleanup, per-tab cancellation, and TTL expiry.
 */
export function createPendingApprovalController(
  options?: PendingApprovalControllerOptions
): PendingApprovalController {
  const now = options?.now ?? (() => Date.now());
  const setTimer = options?.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = options?.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));
  const pending = new Map<string, InternalPendingApproval>();

  const snapshot = (): PendingApprovalEntry[] =>
    Array.from(pending.values(), (item) => item.entry);

  const emitChange = () => {
    options?.onChange?.(snapshot());
  };

  const makeDecision = (
    request: ToolApprovalRequest,
    approved: boolean,
    reason?: string,
    allowForSession?: boolean
  ): ToolApprovalDecision => ({
    approved,
    ticketId: request.ticketId,
    canonicalArgsHash: request.canonicalArgsHash,
    ...(reason ? { reason } : {}),
    ...(approved && allowForSession === true ? { allowForSession: true } : {}),
    decidedAt: now(),
  });

  const requestApproval = (
    tabId: string,
    request: ToolApprovalRequest,
    signal?: AbortSignal
  ): Promise<ToolApprovalDecision> => {
    if (signal?.aborted) {
      return Promise.resolve(makeDecision(request, false, 'aborted'));
    }
    const currentNow = now();
    if (!Number.isFinite(request.expiresAt) || request.expiresAt <= currentNow) {
      return Promise.resolve(makeDecision(request, false, 'expired'));
    }

    // If a duplicate ticketId somehow arrives, settle the old one safely before replacing.
    const existing = pending.get(request.ticketId);
    if (existing) {
      existing.settle(false, 'replaced');
    }

    return new Promise<ToolApprovalDecision>((resolvePromise) => {
      let settled = false;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;

      const onAbort = () => {
        settle(false, 'aborted');
      };

      const settle = (
        approved: boolean,
        reason?: string,
        settleOptions?: { allowForSession?: boolean }
      ): boolean => {
        if (settled) return false;
        settled = true;

        pending.delete(request.ticketId);
        if (expiryTimer !== null) {
          clearTimer(expiryTimer);
          expiryTimer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }

        let effectiveApproved = approved;
        let effectiveReason = reason;
        if (effectiveApproved && now() > request.expiresAt) {
          effectiveApproved = false;
          effectiveReason = 'expired';
        } else if (!effectiveApproved && !effectiveReason) {
          effectiveReason = DEFAULT_DENY_REASON;
        }

        const effectiveAllowForSession =
          effectiveApproved && settleOptions?.allowForSession === true
            ? true
            : undefined;

        emitChange();
        resolvePromise(
          makeDecision(request, effectiveApproved, effectiveReason, effectiveAllowForSession)
        );
        return true;
      };

      const entry: PendingApprovalEntry = {
        tabId,
        runId: request.runId,
        request,
        resolve: settle,
      };

      pending.set(request.ticketId, { entry, settle });

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const ttlMs = Math.min(MAX_SAFE_TIMER_MS, Math.max(0, request.expiresAt - currentNow));
      expiryTimer = setTimer(() => {
        settle(false, 'expired');
      }, ttlMs);
      if (
        expiryTimer &&
        typeof expiryTimer === 'object' &&
        'unref' in expiryTimer &&
        typeof (expiryTimer as { unref?: unknown }).unref === 'function'
      ) {
        (expiryTimer as { unref: () => void }).unref();
      }

      emitChange();
    });
  };

  const approve = (ticketId: string, approveOptions?: { allowForSession?: boolean }): boolean => {
    const item = pending.get(ticketId);
    if (!item) return false;
    return item.settle(true, undefined, approveOptions);
  };

  const deny = (ticketId: string, reason?: string): boolean => {
    const item = pending.get(ticketId);
    if (!item) return false;
    return item.settle(false, reason ?? DEFAULT_DENY_REASON);
  };

  const cancelTab = (tabId: string, reason = 'tab_closed'): number => {
    const targets = Array.from(pending.values()).filter((item) => item.entry.tabId === tabId);
    let count = 0;
    for (const item of targets) {
      if (item.settle(false, reason)) count += 1;
    }
    return count;
  };

  const listPending = (tabId?: string): PendingApprovalEntry[] => {
    if (tabId === undefined) return snapshot();
    return snapshot().filter((entry) => entry.tabId === tabId);
  };

  const getPending = (tabId?: string): PendingApprovalEntry | null =>
    listPending(tabId)[0] ?? null;

  const pendingCount = (tabId?: string): number => listPending(tabId).length;

  const dispose = (reason = 'disposed'): void => {
    for (const item of Array.from(pending.values())) {
      item.settle(false, reason);
    }
  };

  const createHandler = (tabId: string): ToolApprovalHandler =>
    (request, signal) => requestApproval(tabId, request, signal);

  return {
    createHandler,
    requestApproval,
    approve,
    deny,
    cancelTab,
    getPending,
    listPending,
    pendingCount,
    dispose,
  };
}

// ============================================================================
// Pure Testable Helpers: Checkpoint Recovery & Continuation Prompt
// ============================================================================

export const CHECKPOINT_RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CONV_RUN_PREFIX = 'conv:';
const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

export function buildConversationRunId(conversationId: string, suffix: string): string {
  return `${CONV_RUN_PREFIX}${conversationId}:${suffix}`;
}

export function extractConversationIdFromRunId(runId: string): string | null {
  if (!runId.startsWith(CONV_RUN_PREFIX)) return null;
  const rest = runId.slice(CONV_RUN_PREFIX.length);
  const sep = rest.lastIndexOf(':');
  if (sep <= 0) return null;
  return rest.slice(0, sep);
}

/**
 * Extracts only safe tool-name prefixes from `executedWriteKeys` (`toolName:{...}`),
 * never exposing serialized write arguments.
 */
export function extractExecutedWriteToolNames(executedWriteKeys: readonly string[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const rawKey of executedWriteKeys) {
    if (typeof rawKey !== 'string') continue;
    const colonIdx = rawKey.indexOf(':');
    const candidate = (colonIdx > 0 ? rawKey.slice(0, colonIdx) : rawKey).trim();
    if (!SAFE_TOOL_NAME_RE.test(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    names.push(candidate);
  }
  return names;
}

export function getCheckpointCompletedSteps(checkpoint: AgentCheckpointRecord): number {
  return Math.max(
    0,
    Math.floor(checkpoint.round || 0),
    checkpoint.executedWriteKeys.length
  );
}

export function hasRecoverableCheckpointProgress(checkpoint: AgentCheckpointRecord): boolean {
  return (
    getCheckpointCompletedSteps(checkpoint) > 0 ||
    checkpoint.executedWriteKeys.length > 0 ||
    checkpoint.evidenceIds.length > 0
  );
}

export function findRecoverableCheckpointForConversation(
  store: AgentCheckpointStore,
  conversationId: string | null | undefined,
  options?: {
    now?: number;
    maxAgeMs?: number;
    isPrivateBook?: (bookId: string) => boolean;
  }
): AgentCheckpointRecord | null {
  if (!conversationId) return null;
  const recent = store.listRecent(30);
  const maxAgeMs = options?.maxAgeMs ?? CHECKPOINT_RESUME_MAX_AGE_MS;

  for (const record of recent) {
    if (extractConversationIdFromRunId(record.runId) !== conversationId) continue;
    // The newest run for this conversation determines recoverability: once a later run
    // completes or is explicitly cancelled without pause, older checkpoints must not resurface.
    if (record.isPrivateContext) return null;
    if (record.scopeBookId && options?.isPrivateBook?.(record.scopeBookId)) return null;
    if (!record.userPrompt?.trim()) return null;
    if (!store.canResume(record, { maxAgeMs, now: options?.now })) return null;
    if (!hasRecoverableCheckpointProgress(record)) return null;
    return record;
  }
  return null;
}

export function clearConversationCheckpoints(
  store: AgentCheckpointStore,
  conversationId: string | null | undefined
): number {
  if (!conversationId) return 0;
  let removed = 0;
  for (const record of store.listRecent(50)) {
    if (extractConversationIdFromRunId(record.runId) === conversationId) {
      store.delete(record.runId);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Builds a clean continuation prompt from a saved checkpoint while strictly
 * enforcing private-context redaction and idempotent-write replay protection.
 */
export function buildResumePromptFromCheckpoint(
  checkpoint: AgentCheckpointRecord,
  options?: { locale?: string; completedSteps?: number }
): string {
  const locale = options?.locale ?? 'zh-CN';
  const completedSteps = Math.max(
    options?.completedSteps ?? 0,
    getCheckpointCompletedSteps(checkpoint)
  );
  const writeCount = checkpoint.executedWriteKeys.length;
  const writeToolNames = extractExecutedWriteToolNames(checkpoint.executedWriteKeys);
  const writeToolsLabel = writeToolNames.length > 0 ? `（${writeToolNames.join('、')}）` : '';
  const writeToolsLabelEn = writeToolNames.length > 0 ? ` (${writeToolNames.join(', ')})` : '';

  const idempotencyGuardrail =
    writeCount > 0
      ? pickText(locale, {
          'zh-CN': `【幂等约束】已完成 ${writeCount} 项写入操作${writeToolsLabel}，请不要重复执行已完成写入，直接继续完成剩余步骤并输出完整回答。`,
          'zh-TW': `【冪等約束】已完成 ${writeCount} 項寫入操作${writeToolsLabel}，請不要重複執行已完成寫入，直接繼續完成剩餘步驟並輸出完整回答。`,
          en: `[Idempotency Guardrail] ${writeCount} write operation(s)${writeToolsLabelEn} have already completed. Do not repeat completed writes; continue from the remaining steps and provide the complete answer.`,
          ja: `【冪等性制約】すでに ${writeCount} 件の書き込み処理${writeToolsLabel}が完了しています。完了済みの書き込みを再実行せず、残りの手順を続けて最終回答を作成してください。`,
        })
      : pickText(locale, {
          'zh-CN': '【幂等约束】请不要重复执行已完成写入操作，直接从断点继续完成剩余步骤并输出完整回答。',
          'zh-TW': '【冪等約束】請不要重複執行已完成寫入操作，直接從斷點繼續完成剩餘步驟並輸出完整回答。',
          en: '[Idempotency Guardrail] Do not repeat any completed writes; continue directly from the checkpoint and provide the complete answer.',
          ja: '【冪等性制約】完了済みの書き込み処理は再実行せず、中断地点から残りの手順を続けて最終回答を作成してください。',
        });

  // Defense-in-depth privacy invariant: NEVER include prompt, steers, evidence IDs, or scope for private context.
  if (checkpoint.isPrivateContext) {
    const header = pickText(locale, {
      'zh-CN': '请从上次中断的断点继续完成当前对话中的未完成任务（私密上下文已省略历史详情）。',
      'zh-TW': '請從上次中斷的斷點繼續完成目前對話中的未完成任務（私密上下文已省略歷史詳情）。',
      en: 'Please resume the interrupted task in this conversation (private context details omitted).',
      ja: 'この会話で中断されたタスクを再開してください（プライベート文脈の詳細は省略）。',
    });
    return `${header}\n${idempotencyGuardrail}`;
  }

  const lines: string[] = [];
  lines.push(
    completedSteps > 0
      ? pickText(locale, {
          'zh-CN': `请从上次中断的断点继续完成任务（此前已完成 ${completedSteps} 步）：`,
          'zh-TW': `請從上次中斷的斷點繼續完成任務（此前已完成 ${completedSteps} 步）：`,
          en: `Please resume the interrupted task from the saved checkpoint (${completedSteps} step(s) previously completed):`,
          ja: `中断されたタスクを保存済みチェックポイントから再開してください（前回 ${completedSteps} ステップ完了）：`,
        })
      : pickText(locale, {
          'zh-CN': '请从上次中断的断点继续完成任务：',
          'zh-TW': '請從上次中斷的斷點繼續完成任務：',
          en: 'Please resume the interrupted task from the saved checkpoint:',
          ja: '中断されたタスクをチェックポイントから再開してください：',
        })
  );

  const rawPrompt = checkpoint.userPrompt?.trim() ?? '';
  if (rawPrompt) {
    const clippedPrompt = truncateText(collapseWhitespace(rawPrompt), 500).text;
    lines.push(
      pickText(locale, {
        'zh-CN': `【原任务】${clippedPrompt}`,
        'zh-TW': `【原任務】${clippedPrompt}`,
        en: `[Original Task] ${clippedPrompt}`,
        ja: `【元のタスク】${clippedPrompt}`,
      })
    );
  }

  const cleanSteers = checkpoint.appliedSteers
    .map((item) => truncateText(collapseWhitespace(item), 160).text)
    .filter(Boolean)
    .slice(0, 3);
  if (cleanSteers.length > 0) {
    const steerText = cleanSteers.join('；');
    lines.push(
      pickText(locale, {
        'zh-CN': `【已采纳引导】${steerText}`,
        'zh-TW': `【已採納引導】${steerText}`,
        en: `[Applied Guidance] ${cleanSteers.join('; ')}`,
        ja: `【適用済みの指示】${cleanSteers.join(' / ')}`,
      })
    );
  }

  if (checkpoint.evidenceIds.length > 0) {
    lines.push(
      pickText(locale, {
        'zh-CN': `【已收集依据】此前已检索 ${checkpoint.evidenceIds.length} 条参考依据，可按需复用或补查缺失部分。`,
        'zh-TW': `【已收集依據】此前已檢索 ${checkpoint.evidenceIds.length} 條參考依據，可按需複用或補查缺失部分。`,
        en: `[Collected Evidence] ${checkpoint.evidenceIds.length} reference item(s) were gathered before interruption; reuse context or fetch only missing details.`,
        ja: `【収集済み根拠】中断前に ${checkpoint.evidenceIds.length} 件の参考根拠を収集済みです。必要な不足分のみ補足してください。`,
      })
    );
  }

  lines.push(idempotencyGuardrail);
  return lines.join('\n');
}

// ============================================================================
// Tool Label Localization & Countdown Formatting
// ============================================================================

const HIGH_RISK_TOOL_LABELS: Readonly<Record<string, LocalizedTextMap>> = {
  download_book_from_source: {
    'zh-CN': '从外部书源下载书籍并导入书架',
    'zh-TW': '從外部書源下載書籍並匯入書架',
    en: 'Download & import book from external source',
    ja: '外部ソースから書籍をダウンロード・インポート',
  },
  clear_cloud_audiobook_pack: {
    'zh-CN': '清除云端离线有声包',
    'zh-TW': '清除雲端離線有聲包',
    en: 'Clear cloud offline audiobook pack',
    ja: 'クラウドオフライン朗読パックを削除',
  },
  enqueue_desktop_work: {
    'zh-CN': '提交桌面后台计算任务',
    'zh-TW': '提交桌面背景計算任務',
    en: 'Queue desktop background compute job',
    ja: 'デスクトップバックグラウンド処理を予約',
  },
  export_notes_via_plugin: {
    'zh-CN': '通过外部插件导出读书笔记',
    'zh-TW': '透過外部外掛匯出讀書筆記',
    en: 'Export reading notes via external plugin',
    ja: '外部プラグインで読書ノートをエクスポート',
  },
  import_article_to_library: {
    'zh-CN': '将长文章或深度长推导入书架',
    'zh-TW': '將長文章或深度長推匯入書架',
    en: 'Import long-form article or thread into library',
    ja: '長文記事またはスレッドを本棚へインポート',
  },
};

export function getApprovalToolLabel(
  toolName: string,
  locale: string,
  fallbackSummary?: string
): string {
  const known = HIGH_RISK_TOOL_LABELS[toolName];
  if (known) return pickText(locale, known);
  const policyDesc = DEFAULT_PLIP_TOOL_POLICIES[toolName]?.description;
  if (policyDesc) return policyDesc;
  return fallbackSummary?.trim() || toolName;
}

function formatCountdownSeconds(remainingSec: number, locale: string): string {
  const safe = Math.max(0, Math.floor(remainingSec));
  if (safe === 0) {
    return pickText(locale, {
      'zh-CN': '已过期',
      'zh-TW': '已過期',
      en: 'Expired',
      ja: '期限切れ',
    });
  }
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  const clock = mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`;
  return pickText(locale, {
    'zh-CN': `剩余 ${clock}`,
    'zh-TW': `剩餘 ${clock}`,
    en: `${clock} left`,
    ja: `残り ${clock}`,
  });
}

// ============================================================================
// UI Components: AgentApprovalCard & AgentCheckpointResumeBanner
// ============================================================================

export interface AgentApprovalCardProps {
  request: ToolApprovalRequest;
  queuedCount?: number;
  onApprove: () => void;
  onApproveForSession?: () => void;
  onDeny: () => void;
}

export const AgentApprovalCard = React.memo(function AgentApprovalCard({
  request,
  queuedCount = 1,
  onApprove,
  onApproveForSession,
  onDeny,
}: AgentApprovalCardProps) {
  const locale = useLocale();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [request.ticketId, request.expiresAt]);

  const remainingSec = Math.max(0, Math.ceil((request.expiresAt - nowMs) / 1000));
  const expired = remainingSec <= 0;
  const urgent = remainingSec > 0 && remainingSec <= 15;

  const toolLabel = useMemo(
    () => getApprovalToolLabel(request.toolName, locale, request.summary),
    [request.toolName, locale, request.summary]
  );

  const argsPreview = useMemo(
    () => formatApprovalArgsPreview(request.args),
    [request.args]
  );

  const headingLabel = pickText(locale, {
    'zh-CN': '高风险操作确认',
    'zh-TW': '高風險操作確認',
    en: 'High-Risk Action Confirmation',
    ja: '高リスク操作の確認',
  });

  const allowLabel = pickText(locale, {
    'zh-CN': '允许执行',
    'zh-TW': '允許執行',
    en: 'Allow',
    ja: '実行を許可',
  });

  const allowForSessionLabel = pickText(locale, {
    'zh-CN': '本次会话允许',
    'zh-TW': '本次工作階段允許',
    en: 'Allow in session',
    ja: 'このセッションで許可',
  });

  const denyLabel = pickText(locale, {
    'zh-CN': '拒绝',
    'zh-TW': '拒絕',
    en: 'Deny',
    ja: '拒否',
  });

  const truncatedHint = pickText(locale, {
    'zh-CN': '部分参数已精简或脱敏展示',
    'zh-TW': '部分參數已精簡或去敏顯示',
    en: 'Some parameters are truncated or redacted',
    ja: '一部の引数は省略またはマスクされています',
  });

  return (
    <section
      role="region"
      aria-label={headingLabel}
      className="plip-eink-card rounded-2xl bg-[var(--plip-warning-soft)] p-3 text-[12.5px] text-[var(--plip-ink)] shadow-[var(--plip-elev-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Badge tone="warning" size="sm">
            <CircleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{headingLabel}</span>
          </Badge>
          {queuedCount > 1 && (
            <Badge tone="neutral" size="sm" className="tabular-nums">
              1/{queuedCount}
            </Badge>
          )}
        </div>

        <span
          role="status"
          aria-live="polite"
          className={`inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums ${
            expired || urgent
              ? 'font-medium text-[var(--plip-danger)]'
              : 'text-[var(--plip-ink-muted)]'
          }`}
        >
          <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{formatCountdownSeconds(remainingSec, locale)}</span>
        </span>
      </div>

      <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <strong className="text-[13px] font-semibold leading-snug text-[var(--plip-ink)]">
          {toolLabel}
        </strong>
        <code className="rounded-md bg-[var(--plip-ctrl-fill)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--plip-ink-muted)]">
          {request.toolName}
        </code>
      </div>

      {argsPreview.entries.length > 0 ? (
        <div className="mt-2 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2 text-[11.5px]">
          <dl className="space-y-1">
            {argsPreview.entries.map((entry) => (
              <div key={entry.key} className="flex items-baseline gap-2">
                <dt className="shrink-0 font-mono text-[11px] text-[var(--plip-ink-muted)]">
                  {entry.key}
                </dt>
                <dd
                  className={`min-w-0 flex-1 break-words ${
                    entry.redacted
                      ? 'font-mono text-[var(--plip-warning-ink)]'
                      : 'text-[var(--plip-ink)]'
                  }`}
                >
                  {entry.value}
                </dd>
              </div>
            ))}
          </dl>
          {argsPreview.truncated && (
            <p className="mt-1.5 text-[11px] text-[var(--plip-ink-muted)]">
              {truncatedHint}
            </p>
          )}
        </div>
      ) : request.summary ? (
        <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
          {request.summary}
        </p>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onDeny}>
          <X className="size-3.5" aria-hidden="true" />
          <span>{denyLabel}</span>
        </Button>
        {onApproveForSession && request.riskLevel !== 'forbidden' && (
          <Button variant="soft" size="sm" disabled={expired} onClick={onApproveForSession}>
            <span>{allowForSessionLabel}</span>
          </Button>
        )}
        <Button variant="primary" size="sm" disabled={expired} onClick={onApprove}>
          <Check className="size-3.5" aria-hidden="true" />
          <span>{allowLabel}</span>
        </Button>
      </div>
    </section>
  );
});

export interface AgentCheckpointResumeBannerProps {
  checkpoint: AgentCheckpointRecord;
  onResume: () => void;
  onDismiss: () => void;
}

export const AgentCheckpointResumeBanner = React.memo(function AgentCheckpointResumeBanner({
  checkpoint,
  onResume,
  onDismiss,
}: AgentCheckpointResumeBannerProps) {
  const locale = useLocale();
  const completedSteps = getCheckpointCompletedSteps(checkpoint);

  const summaryText =
    completedSteps > 0
      ? pickText(locale, {
          'zh-CN': `上次任务未完成（已完成 ${completedSteps} 步）`,
          'zh-TW': `上次任務未完成（已完成 ${completedSteps} 步）`,
          en: `Previous task unfinished (${completedSteps} step${completedSteps === 1 ? '' : 's'} completed)`,
          ja: `前回のタスクが未完了です（${completedSteps} ステップ完了）`,
        })
      : pickText(locale, {
          'zh-CN': '上次任务未完成',
          'zh-TW': '上次任務未完成',
          en: 'Previous task unfinished',
          ja: '前回のタスクが未完了です',
        });

  const resumeLabel = pickText(locale, {
    'zh-CN': '从断点继续',
    'zh-TW': '從斷點繼續',
    en: 'Resume',
    ja: '続きから再開',
  });

  const dismissLabel = pickText(locale, {
    'zh-CN': '忽略',
    'zh-TW': '忽略',
    en: 'Dismiss',
    ja: '無視',
  });

  return (
    <div
      role="status"
      aria-live="polite"
      className="plip-eink-card flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl bg-[var(--plip-card-bg)] px-3 py-2 text-[12px] text-[var(--plip-ink)] shadow-[var(--plip-settings-card-shadow)]"
    >
      <RotateCcw className="h-3.5 w-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate tabular-nums text-[var(--plip-ink-soft)]">
        {summaryText}
      </span>
      <span aria-hidden="true" className="hidden sm:inline text-[var(--plip-ink-muted)]/60">
        ·
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button variant="soft" size="xs" onClick={onResume}>
          {resumeLabel}
        </Button>
        <Button variant="ghost" size="xs" onClick={onDismiss}>
          {dismissLabel}
        </Button>
      </div>
    </div>
  );
});
