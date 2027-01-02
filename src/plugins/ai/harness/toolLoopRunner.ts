import {
  ToolLoopAgent,
  pruneMessages,
  stepCountIs,
  streamText,
  tool as aiSdkTool,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import type { z } from 'zod';
import type { ApprovalGrantStore } from './approvalGrants.ts';
import {
  CHECKPOINT_POLICY_VERSION,
  type AgentCheckpointStore,
  type AgentRunStatus,
} from './checkpoint.ts';
import {
  compactHistoryMessages,
  compactToolOutputMessage,
  estimateTokens,
} from './compaction.ts';
import {
  guardToolCall,
  isStructuredToolFailure,
  selectToolsForTurn,
  stripInvalidCitationMarkers,
  toolCallFingerprint,
  verifyAgentResponse,
} from './hooks.ts';
import { isContextOverflowError } from './llmCompaction.ts';
import type { ToolArtifactStore } from './outputBudget.ts';
import { TokenCalibrator } from './tokenCalibration.ts';
import {
  createToolApprovalRequest,
  resolveToolPolicy,
  verifyApprovalDecision,
  type ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolPolicyEntry,
} from './toolPolicy.ts';
import {
  createHarnessState,
  type CompactableHistoryTurn,
  type HarnessEvent,
  type HarnessFinishReason,
  type HarnessRuntimeState,
  type SteeringChannel,
  type ToolSelectionContext,
} from './types.ts';

interface PlipModelConfig {
  model: LanguageModel;
  temperature?: number;
  maxOutputTokens?: number;
  maxRetries: number;
  providerOptions?: { openai: { store: boolean } };
}

interface PlipToolTracerHooks {
  onStart?: (toolName: string, args: Record<string, unknown>) => string;
  onEnd?: (runId: string, output: string) => void;
  onError?: (runId: string, err: unknown) => void;
  onToolNote?: (toolName: string, output: string) => void;
}

interface StateLifecycleObserver {
  runId: string;
  onApprovalStateChange: (waiting: boolean) => void;
  onWriteKeyRecorded: (fingerprint: string) => void;
}

/**
 * Weak observer registry bridging tools built via `createGuardedTool` with an
 * active `runPlipToolLoop` without mutating or polluting `HarnessRuntimeState`.
 */
const stateObservers = new WeakMap<HarnessRuntimeState, StateLifecycleObserver>();

let runSeq = 0;

function generateRunId(): string {
  runSeq += 1;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `run_${globalThis.crypto.randomUUID()}`;
  }
  return `run_${Date.now().toString(36)}_${runSeq.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal) return signal.aborted;
  return err instanceof Error && err.name === 'AbortError';
}

function cleanAssistantText(raw: string): string {
  // Strip <think>...</think> blocks emitted by reasoning models while keeping the final answer clean.
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Incremental cleaner for streamed assistant text.
 *
 * Reasoning models emit `<think>…</think>` blocks that must not reach the
 * reader. Re-running a regex over the whole accumulated answer for every
 * token is O(n²) and stalls the UI on long answers, so this scans only the
 * characters that arrived since the last call.
 *
 * A tag that is split across two chunks (`<thi` + `nk>`) is held back until
 * it is complete, so no reasoning text can leak into the visible answer.
 */
interface AssistantTextCleaner {
  /** Feed a new chunk and get the visible text so far. */
  push(delta: string): string;
  /** The visible text so far (without the trailing whitespace that may still arrive). */
  text(): string;
  /** The final visible text, trimmed. */
  finish(): string;
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

export function createAssistantTextCleaner(): AssistantTextCleaner {
  let raw = '';
  let rawLower = '';
  let visible = '';
  let scan = 0;
  let inThink = false;

  /**
   * The length of the longest suffix of `text` (at or after `from`) that is a
   * prefix of `tag`. Those characters are held back so a tag split across two
   * chunks can never leak reasoning text into the visible answer.
   */
  const heldPrefixLength = (text: string, from: number, tag: string): number => {
    const max = Math.min(tag.length - 1, text.length - from);
    for (let size = max; size > 0; size -= 1) {
      if (text.endsWith(tag.slice(0, size))) return size;
    }
    return 0;
  };

  return {
    push(delta: string): string {
      raw += delta;
      rawLower += delta.toLowerCase();
      let segment = '';
      for (;;) {
        if (!inThink) {
          const next = rawLower.indexOf(THINK_OPEN, scan);
          if (next === -1) {
            const held = heldPrefixLength(rawLower, scan, THINK_OPEN);
            const tailStart = raw.length - held;
            segment += raw.slice(scan, tailStart);
            scan = tailStart;
            break;
          }
          segment += raw.slice(scan, next);
          scan = next + THINK_OPEN.length;
          inThink = true;
        } else {
          const close = rawLower.indexOf(THINK_CLOSE, scan);
          if (close === -1) {
            // Hold back only the O(1) tail that could still complete `</think>`.
            const held = heldPrefixLength(rawLower, scan, THINK_CLOSE);
            scan = raw.length - held;
            break;
          }
          scan = close + THINK_CLOSE.length;
          inThink = false;
        }
      }
      visible += segment;
      return visible;
    },
    text(): string {
      return visible;
    },
    finish(): string {
      if (!inThink && scan < raw.length) {
        // The held-back tail never became a thinking tag, so it is visible text.
        visible += raw.slice(scan);
        scan = raw.length;
      }
      return visible.trim();
    },
  };
}

function recordToolFailure(state: HarnessRuntimeState) {
  // Count at most one error increment per tool loop round so a parallel batch of
  // e.g. 3 web_fetch calls hitting HTTP 503 does not immediately trip the breaker.
  if (state.round > 0 && state.lastErrorRound === state.round) {
    return;
  }
  state.consecutiveToolErrors += 1;
  if (state.round > 0) {
    state.lastErrorRound = state.round;
  }
}

function attachArtifactHandle(text: string, artifactId: string, hint: string): string {
  const trimmedStr = text.trim();
  if (trimmedStr.startsWith('{') && trimmedStr.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmedStr) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify({
          ...(parsed as Record<string, unknown>),
          _artifact_id: artifactId,
          _artifact_hint: hint,
        });
      }
    } catch {
      // Fall back to plain-text handle notice if JSON parsing fails.
    }
  }
  return `${text}\n[${hint}]`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function messageHasImage(message: ModelMessage): boolean {
  if (!Array.isArray(message.content)) return false;
  return message.content.some(
    (part) =>
      Boolean(part) &&
      typeof part === 'object' &&
      ((part as { type?: unknown }).type === 'image' ||
        (part as { type?: unknown }).type === 'file')
  );
}

function estimateModelMessageTokens(message: ModelMessage): number {
  const content = message.content;
  if (typeof content === 'string') {
    return estimateTokens(content);
  }
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const typed = part as Record<string, unknown>;
    if ((typed.type === 'text' || typed.type === 'reasoning') && typeof typed.text === 'string') {
      total += estimateTokens(typed.text);
    } else if (typed.type === 'tool-call') {
      const name = typeof typed.toolName === 'string' ? typed.toolName : '';
      const inputStr =
        typeof typed.input === 'string'
          ? typed.input
          : safeJsonStringify(typed.input ?? '');
      total += estimateTokens(`${name} ${inputStr}`);
    } else if (typed.type === 'tool-result') {
      const name = typeof typed.toolName === 'string' ? typed.toolName : '';
      const output = typed.output;
      let outputStr = '';
      if (typeof output === 'string') {
        outputStr = output;
      } else if (
        output &&
        typeof output === 'object' &&
        'value' in output &&
        typeof (output as { value?: unknown }).value === 'string'
      ) {
        outputStr = (output as { value: string }).value;
      } else {
        outputStr = safeJsonStringify(output ?? '');
      }
      total += estimateTokens(`${name} ${outputStr}`);
    } else if (typed.type !== 'image' && typed.type !== 'file') {
      total += estimateTokens(safeJsonStringify(typed));
    }
  }
  return total;
}

function estimateModelMessagesTokens(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateModelMessageTokens(msg);
  }
  return total;
}

/**
 * Wraps a Zod-typed tool executor into a Vercel AI SDK `tool()` guarded by Plip's
 * harness policy plane (risk policy, idempotent write replay guard, host approval
 * gate with session-scoped grants, `beforeTool` dedupe/error-limit breaker,
 * tracing, and structure-preserving `afterTool` budget compaction + artifact spill).
 */
export function createGuardedTool<T extends z.ZodType>(
  fn: (args: z.infer<T>) => Promise<string>,
  spec: { name: string; description: string; schema: T },
  context: {
    state: HarnessRuntimeState;
    inFlightFingerprints: Set<string>;
    emit: (event: HarnessEvent) => void;
    tracer?: PlipToolTracerHooks;
    signal?: AbortSignal;
    toolOutputMaxChars?: number;
    formatError?: (message: string) => string;
    runId?: string;
    policy?: ToolPolicyEntry;
    approvalHandler?: ToolApprovalHandler;
    executedWriteKeys?: Set<string>;
    approvalTtlMs?: number;
    grantStore?: ApprovalGrantStore;
    sessionId?: string;
    artifactStore?: ToolArtifactStore;
  }
) {
  return aiSdkTool({
    description: spec.description,
    inputSchema: spec.schema,
    execute: async (args: z.infer<T>, execOptions) => {
      context.signal?.throwIfAborted();
      const argObj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
      const policy = context.policy ?? resolveToolPolicy(spec.name);
      const observer = stateObservers.get(context.state);

      // 1. Policy risk gate: hard-block forbidden tools immediately.
      if (policy.riskLevel === 'forbidden') {
        context.state.blockedCalls += 1;
        context.emit({
          type: 'tool_blocked',
          toolName: spec.name,
          reason: 'policy_forbidden',
          timestamp: Date.now(),
        });
        return JSON.stringify({
          ok: false,
          blocked: true,
          reason: 'policy_forbidden',
          error: `工具 ${spec.name} 已被安全策略禁止执行。`,
        });
      }

      // 2. Idempotent write replay guard (protects resumed/retried runs from replaying side effects).
      const candidateFingerprint = toolCallFingerprint(spec.name, argObj);
      if (
        policy.idempotentWrite &&
        (context.executedWriteKeys?.has(candidateFingerprint) ||
          context.state.executedWriteKeys.has(candidateFingerprint))
      ) {
        context.state.blockedCalls += 1;
        context.emit({
          type: 'tool_blocked',
          toolName: spec.name,
          reason: 'idempotent_replay',
          timestamp: Date.now(),
        });
        return JSON.stringify({
          ok: false,
          blocked: true,
          reason: 'idempotent_replay',
          error: `已拦截幂等重复写入：${spec.name} 此前已使用相同参数成功执行，跳过重复副作用。`,
        });
      }

      // 3. `beforeTool` dedupe, budget, and consecutive-error breaker.
      const guard = guardToolCall(spec.name, argObj, context.state);
      if (!guard.allowed) {
        context.emit({
          type: 'tool_blocked',
          toolName: spec.name,
          reason: guard.reason,
          timestamp: Date.now(),
        });
        return guard.message;
      }

      if (context.inFlightFingerprints.has(guard.fingerprint)) {
        context.state.blockedCalls += 1;
        context.emit({
          type: 'tool_blocked',
          toolName: spec.name,
          reason: 'duplicate',
          timestamp: Date.now(),
        });
        return `已拦截同轮重复调用：本轮已并行发起相同参数的 ${spec.name}，请复用同轮结果。`;
      }
      context.inFlightFingerprints.add(guard.fingerprint);

      // 4. Host approval gate for high-risk (or approval-requiring) tools.
      if (policy.requiresApproval && context.approvalHandler) {
        const effectiveRunId = context.runId ?? observer?.runId ?? 'run_default';
        const toolCallId = execOptions?.toolCallId || `call_${Date.now().toString(36)}`;

        let grantedForSession = false;
        if (context.grantStore && context.sessionId) {
          const grantCheck = context.grantStore.checkGrant({
            sessionId: context.sessionId,
            toolName: spec.name,
            riskLevel: policy.riskLevel,
          });
          if (grantCheck.granted) {
            grantedForSession = true;
            context.emit({
              type: 'tool_approval_resolved',
              runId: effectiveRunId,
              ticketId: grantCheck.grant.grantId,
              toolCallId,
              toolName: spec.name,
              approved: true,
              reason: 'session_grant',
              timestamp: Date.now(),
            });
          }
        }

        if (!grantedForSession) {
          const request = createToolApprovalRequest({
            runId: effectiveRunId,
            toolCallId,
            toolName: spec.name,
            riskLevel: policy.riskLevel,
            args: argObj,
            summary: policy.description
              ? `${policy.description} (${spec.name})`
              : undefined,
            ttlMs: context.approvalTtlMs,
          });

          context.emit({
            type: 'tool_approval_requested',
            runId: request.runId,
            ticketId: request.ticketId,
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            riskLevel: request.riskLevel,
            canonicalArgsHash: request.canonicalArgsHash,
            summary: request.summary,
            timestamp: request.createdAt,
          });
          observer?.onApprovalStateChange(true);

          let decision: ToolApprovalDecision;
          try {
            decision = await context.approvalHandler(request, context.signal);
          } catch (err) {
            context.inFlightFingerprints.delete(guard.fingerprint);
            if (isAbortError(err, context.signal)) {
              context.signal?.throwIfAborted();
              throw err;
            }
            decision = {
              approved: false,
              ticketId: request.ticketId,
              canonicalArgsHash: request.canonicalArgsHash,
              reason: err instanceof Error ? err.message : String(err),
              decidedAt: Date.now(),
            };
          }

          const verified = verifyApprovalDecision(request, decision);
          context.emit({
            type: 'tool_approval_resolved',
            runId: request.runId,
            ticketId: request.ticketId,
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            approved: verified.ok,
            reason: verified.ok ? decision.reason : verified.reason,
            timestamp: Date.now(),
          });
          observer?.onApprovalStateChange(false);

          if (!verified.ok) {
            context.inFlightFingerprints.delete(guard.fingerprint);
            // User declining or an invalid/expired ticket is NOT a tool runtime crash:
            // never increment `consecutiveToolErrors`.
            return JSON.stringify({
              ok: false,
              approval_denied: true,
              reason: verified.reason,
              error: verified.message,
            });
          }

          if (decision.allowForSession === true && context.grantStore && context.sessionId) {
            context.grantStore.grantForSession({
              sessionId: context.sessionId,
              toolName: spec.name,
              riskLevel: policy.riskLevel,
            });
          }
        }
      }

      if (spec.name === 'web_search') context.state.webSearchCount += 1;
      else if (spec.name === 'web_fetch') context.state.webFetchCount += 1;
      else if (spec.name === 'download_book_from_source') context.state.pluginDownloadCount += 1;

      const traceRunId = context.tracer?.onStart?.(spec.name, argObj);
      try {
        const rawOutput = await fn(args);
        const failed = isStructuredToolFailure(rawOutput);
        if (failed) {
          recordToolFailure(context.state);
        } else {
          context.state.consecutiveToolErrors = 0;
          context.state.lastErrorRound = null;
          context.state.succeededToolFingerprints.set(guard.fingerprint, context.state.round);
          if (
            policy.riskLevel === 'write-reversible' ||
            policy.riskLevel === 'high-risk' ||
            policy.idempotentWrite
          ) {
            context.executedWriteKeys?.add(guard.fingerprint);
            context.state.executedWriteKeys.add(guard.fingerprint);
            observer?.onWriteKeyRecorded(guard.fingerprint);
          }
        }
        const trimmed = compactToolOutputMessage(rawOutput, context.toolOutputMaxChars);
        let finalOutput = trimmed.text;
        if (trimmed.trimmed) {
          context.state.trimmedResults += 1;
          context.emit({
            type: 'tool_result_trimmed',
            toolName: spec.name,
            beforeChars: trimmed.beforeChars,
            afterChars: trimmed.afterChars,
            timestamp: Date.now(),
          });
          if (context.artifactStore && spec.name !== 'read_tool_artifact') {
            const spilled = context.artifactStore.spill(spec.name, rawOutput);
            context.emit({
              type: 'tool_output_spilled',
              toolName: spec.name,
              artifactId: spilled.artifactId,
              totalChars: spilled.totalChars,
              timestamp: Date.now(),
            });
            const artifactHint = `完整输出已暂存为只读工件 ${spilled.artifactId}（共 ${spilled.totalChars} 字），如需查看细节可调用 read_tool_artifact`;
            finalOutput = attachArtifactHandle(finalOutput, spilled.artifactId, artifactHint);
          }
        }
        context.tracer?.onToolNote?.(spec.name, finalOutput);
        if (traceRunId) context.tracer?.onEnd?.(traceRunId, finalOutput);
        return finalOutput;
      } catch (err) {
        context.signal?.throwIfAborted();
        if (isAbortError(err, context.signal)) throw err;
        recordToolFailure(context.state);
        if (traceRunId) context.tracer?.onError?.(traceRunId, err);
        const message = err instanceof Error ? err.message : String(err);
        return context.formatError ? context.formatError(message) : `工具执行错误：${message}`;
      }
    },
  });
}

export async function streamSingleSynthesis(
  resolved: PlipModelConfig,
  system: string,
  messages: ModelMessage[],
  signal?: AbortSignal,
  onStreamText?: (text: string) => void
): Promise<string> {
  const result = streamText({
    model: resolved.model,
    system,
    messages,
    temperature: resolved.temperature,
    maxOutputTokens: resolved.maxOutputTokens,
    maxRetries: resolved.maxRetries,
    providerOptions: resolved.providerOptions,
    abortSignal: signal,
  });
  const cleaner = createAssistantTextCleaner();
  let lastEmitted = '';
  for await (const delta of result.textStream) {
    signal?.throwIfAborted();
    if (!delta) continue;
    const cleaned = cleaner.push(delta);
    if (onStreamText && cleaned !== lastEmitted) {
      lastEmitted = cleaned;
      onStreamText(cleaned);
    }
  }
  return cleaner.finish();
}

const UNSUPPORTED_TOOLS_RE =
  /(?:tool|function).{0,100}(?:unsupported|not supported|not available|not allowed)|(?:unsupported|does not support|unknown parameter|unrecognized).{0,100}(?:tool|function)/i;

export interface ProviderToolStreamEvent {
  phase: 'start' | 'end';
  toolCallId: string;
  toolName: string;
  input?: unknown;
  output?: unknown;
}

export interface RunPlipToolLoopParams {
  modelConfig: PlipModelConfig;
  systemGuidance: string;
  userPrompt: string;
  imageDataUrl?: string;
  history: readonly CompactableHistoryTurn[];
  allTools: ToolSet;
  toolSelectionContext: ToolSelectionContext;
  state?: HarnessRuntimeState;
  inFlightFingerprints?: Set<string>;
  steering?: SteeringChannel;
  signal?: AbortSignal;
  onStreamText?: (text: string) => void;
  onEvent?: (event: HarnessEvent) => void;
  onProviderWebSource?: (source: { url: string; title?: string }) => void;
  onProviderToolEvent?: (event: ProviderToolStreamEvent) => void;
  getCitationCount: () => number;
  getWebSourceCount?: () => number;
  hasToolContext: () => boolean;
  synthesizeFallback: (recentHistory: ModelMessage[], reason: HarnessFinishReason) => Promise<string>;
  onUnsupportedTools?: () => Promise<string | null>;
  maxRounds?: number;
  historyBudgetChars?: number;
  historyBudgetTokens?: number;
  runId?: string;
  checkpointStore?: AgentCheckpointStore;
  executedWriteKeys?: Set<string>;
  scopeBookId?: string;
  getEvidenceIds?: () => string[];
  tokenCalibrator?: TokenCalibrator;
}

export interface RunPlipToolLoopResult {
  runId: string;
  answer: string;
  finishReason: HarnessFinishReason;
  state: HarnessRuntimeState;
  events: HarnessEvent[];
}

/**
 * Production Reading Agent Harness 2.0 built on Vercel AI SDK v7 `ToolLoopAgent`.
 *
 * Unifies:
 * - `beforeToolSelection`: dynamic tool pruning based on live library/notes state
 * - Token-aware history compaction with untrusted-digest isolation (F2 fix) + working-memory pruning
 * - Unified tool policy, idempotent write guards, and host approval tickets
 * - Live in-turn & late `SteeringChannel` injection via `prepareStep`
 * - Full-path `AnswerVerifier` enforcing deterministic citation validation/sanitization on EVERY exit path
 * - Resumable local `AgentCheckpointStore` with private-context redaction
 */
export async function runPlipToolLoop(
  params: RunPlipToolLoopParams
): Promise<RunPlipToolLoopResult> {
  const {
    modelConfig,
    systemGuidance,
    userPrompt,
    imageDataUrl,
    history,
    allTools,
    toolSelectionContext,
    steering,
    signal,
    onStreamText,
    onEvent,
    onProviderWebSource,
    onProviderToolEvent,
    getCitationCount,
    getWebSourceCount,
    hasToolContext,
    synthesizeFallback,
    onUnsupportedTools,
    checkpointStore,
  } = params;

  const runId = params.runId ?? generateRunId();
  const state = params.state ?? createHarnessState({ maxRounds: params.maxRounds ?? 6 });
  const inFlightFingerprints = params.inFlightFingerprints ?? new Set<string>();
  const events: HarnessEvent[] = [];
  const emit = (event: HarnessEvent) => {
    events.push(event);
    onEvent?.(event);
  };

  // Hydrate resumable write keys from existing checkpoint and/or explicit caller set
  // so resumed runs NEVER replay already-executed idempotent writes.
  const existingCheckpoint = checkpointStore?.load(runId) ?? null;
  const createdAt = existingCheckpoint?.createdAt ?? Date.now();
  if (existingCheckpoint) {
    for (const key of existingCheckpoint.executedWriteKeys) {
      state.executedWriteKeys.add(key);
      params.executedWriteKeys?.add(key);
    }
  }
  if (params.executedWriteKeys) {
    for (const key of params.executedWriteKeys) {
      state.executedWriteKeys.add(key);
    }
  }

  let completedRounds = existingCheckpoint?.round ?? 0;

  const persistCheckpoint = (
    status: AgentRunStatus,
    extra?: { finishReason?: HarnessFinishReason; errorMessage?: string }
  ) => {
    if (!checkpointStore) return;
    const allWriteKeys = new Set<string>(state.executedWriteKeys);
    if (params.executedWriteKeys) {
      for (const key of params.executedWriteKeys) {
        allWriteKeys.add(key);
      }
    }
    checkpointStore.save({
      runId,
      policyVersion: CHECKPOINT_POLICY_VERSION,
      status,
      scopeBookId: params.scopeBookId,
      isPrivateContext: Boolean(toolSelectionContext.isPrivateContext),
      userPrompt,
      round: completedRounds,
      appliedSteers: [...state.appliedSteers],
      evidenceIds: params.getEvidenceIds ? [...params.getEvidenceIds()] : [],
      executedWriteKeys: Array.from(allWriteKeys),
      finishReason: extra?.finishReason,
      errorMessage: extra?.errorMessage,
      createdAt,
      updatedAt: Date.now(),
    });
  };

  stateObservers.set(state, {
    runId,
    onApprovalStateChange: (waiting) => {
      persistCheckpoint(waiting ? 'waiting_approval' : 'running');
    },
    onWriteKeyRecorded: (fingerprint) => {
      params.executedWriteKeys?.add(fingerprint);
      persistCheckpoint('running');
    },
  });

  try {
    // 1. `beforeToolSelection`: prune provably unusable tools.
    const { selected: selectedTools, hidden: hiddenTools } = selectToolsForTurn(
      allTools,
      toolSelectionContext
    );
    emit({
      type: 'run_start',
      runId,
      toolCount: Object.keys(selectedTools).length,
      historyCount: history.length,
      timestamp: Date.now(),
    });
    persistCheckpoint('running');

    if (hiddenTools.length > 0) {
      emit({
        type: 'tools_selected',
        available: Object.keys(selectedTools),
        hidden: hiddenTools,
        timestamp: Date.now(),
      });
    }

    // 2. Token- and char-budgeted history compaction.
    let compactedHistory = compactHistoryMessages(history, {
      budgetChars: params.historyBudgetChars,
      budgetTokens: params.historyBudgetTokens,
    });
    if (compactedHistory.compacted) {
      state.compactionCount += 1;
      emit({
        type: 'context_compacted',
        scope: 'history',
        beforeChars: compactedHistory.beforeChars,
        afterChars: compactedHistory.afterChars,
        beforeTokens: compactedHistory.beforeTokens,
        afterTokens: compactedHistory.afterTokens,
        timestamp: Date.now(),
      });
    }

    // F2 Security Fix: NEVER append untrusted history summaries into system `instructions`.
    // Keep `instructions` pure and prepend `earlierSummary` as an untrusted `user` digest
    // message right before `recentHistoryMessages`.
    const instructions = systemGuidance;

    const userMessage: ModelMessage = imageDataUrl
      ? {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            { type: 'image', image: imageDataUrl },
          ],
        }
      : { role: 'user', content: userPrompt };

    const buildInitialMessages = (compacted: ReturnType<typeof compactHistoryMessages>) => {
      const recent: ModelMessage[] = compacted.recentTurns.map((m) => ({
        role: m.role,
        content: m.content,
      }));
      const earlierDigest: ModelMessage[] = compacted.earlierSummary
        ? [{ role: 'user', content: compacted.earlierSummary }]
        : [];
      return {
        recentHistoryMessages: recent,
        initialMessages: [...earlierDigest, ...recent, userMessage],
      };
    };

    let { recentHistoryMessages, initialMessages } = buildInitialMessages(compactedHistory);

    const finish = (answer: string, finishReason: HarnessFinishReason): RunPlipToolLoopResult => {
      completedRounds = Math.max(completedRounds, state.round);
      persistCheckpoint('completed', { finishReason });
      emit({
        type: 'run_end',
        runId,
        rounds: state.round,
        finishReason,
        timestamp: Date.now(),
      });
      return { runId, answer, finishReason, state, events };
    };

    /**
     * Full-path `AnswerVerifier`: routes EVERY exit path (normal completion,
     * steered synthesis, fallback_synthesis, error_limit, max_rounds, and
     * onUnsupportedTools) through deterministic citation validation, bounded
     * correction retry (when conversation context is available), and final
     * deterministic stripping so dangling hallucinated markers never leak.
     */
    const verifyAndFinalizeAnswer = async (
      draft: string,
      finishReason: HarnessFinishReason,
      conversationForCorrection?: ModelMessage[]
    ): Promise<RunPlipToolLoopResult> => {
      signal?.throwIfAborted();
      completedRounds = Math.max(completedRounds, state.round);
      persistCheckpoint('verifying');

      const citationCount = getCitationCount();
      const webSourceCount = getWebSourceCount?.() ?? 0;
      let candidate = draft;
      let resolvedFinishReason = finishReason;

      const initialCheck = verifyAgentResponse(
        candidate,
        citationCount,
        state,
        webSourceCount,
        { ignoreRetryBudget: true }
      );

      if (!initialCheck.ok) {
        if (
          conversationForCorrection &&
          state.verificationRetries < state.maxVerificationRetries &&
          initialCheck.correctionPrompt
        ) {
          state.verificationRetries += 1;
          emit({
            type: 'verification_retry',
            reason: initialCheck.reason ?? 'invalid_citations',
            timestamp: Date.now(),
          });
          const corrected = await streamSingleSynthesis(
            modelConfig,
            instructions,
            [
              ...conversationForCorrection,
              { role: 'user', content: initialCheck.correctionPrompt },
            ],
            signal,
            onStreamText
          );
          if (corrected) {
            candidate = corrected;
            if (resolvedFinishReason === 'completed') {
              resolvedFinishReason = 'verified_completed';
            }
          }
        }

        // Re-verify after retry (or immediately on fallback paths without retry).
        const recheck = verifyAgentResponse(
          candidate,
          citationCount,
          state,
          webSourceCount,
          { ignoreRetryBudget: true }
        );
        if (!recheck.ok) {
          const sanitized = stripInvalidCitationMarkers(candidate, citationCount, webSourceCount);
          if (sanitized.removedCount > 0) {
            candidate = sanitized.text;
            emit({
              type: 'verification_sanitized',
              removedCount: sanitized.removedCount,
              timestamp: Date.now(),
            });
            onStreamText?.(candidate);
          }
        }
      }

      return finish(candidate, resolvedFinishReason);
    };

    // 3. Vercel AI SDK v7 `ToolLoopAgent` multi-step loop with online token calibration.
    const tokenCalibrator = params.tokenCalibrator ?? new TokenCalibrator(state.tokenScale);
    state.tokenScale = tokenCalibrator.getScale();
    const toolSignature = Object.keys(selectedTools).sort().join(',');

    interface StepCalibrationSnapshot {
      sentMessageCount: number;
      appendedEstimatedTokens: number;
      contextRewrites: number;
      hasImages: boolean;
    }
    let prevStepSentMessageCount = 0;
    let prevStepContextRewrites = state.compactionCount;
    const stepSnapshots = new Map<number, StepCalibrationSnapshot>();

    let finalRawText = '';
    let stepCount = 0;
    let finalResponseMessages: ModelMessage[] = [];
    let finishedOnToolCalls = false;

    const agent = new ToolLoopAgent({
      model: modelConfig.model,
      instructions,
      ...(Object.keys(selectedTools).length > 0 ? { tools: selectedTools } : {}),
      temperature: modelConfig.temperature,
      maxOutputTokens: modelConfig.maxOutputTokens,
      maxRetries: modelConfig.maxRetries,
      providerOptions: modelConfig.providerOptions,
      stopWhen: [
        stepCountIs(state.maxRounds),
        () => state.consecutiveToolErrors >= state.maxConsecutiveToolErrors,
      ],
      prepareStep: ({ stepNumber, messages }) => {
        inFlightFingerprints.clear();
        completedRounds = Math.max(completedRounds, stepNumber);
        state.round = stepNumber + 1;
        emit({ type: 'turn_start', round: state.round, timestamp: Date.now() });

        let nextMessages = messages;
        let modified = false;

        // Live in-turn steering injection between tool steps without aborting gathered evidence.
        if (stepNumber > 0 && steering) {
          const steers = steering.drain();
          if (steers.length > 0) {
            state.appliedSteers.push(...steers);
            nextMessages = [
              ...nextMessages,
              {
                role: 'user',
                content: `【用户实时补充引导】请在继续当前任务时立即采纳以下要求：\n${steers.join('\n')}`,
              },
            ];
            modified = true;
            emit({
              type: 'steer_applied',
              messages: steers,
              round: state.round,
              timestamp: Date.now(),
            });
          }
        }

        // Working-memory compaction via Vercel AI SDK `pruneMessages` on deep multi-step loops.
        if (stepNumber >= 3 && nextMessages.length > 10) {
          const pruned = pruneMessages({
            messages: nextMessages,
            reasoning: 'before-last-message',
            toolCalls: 'before-last-2-messages',
            emptyMessages: 'remove',
          });
          // `pruneMessages` can strip reasoning/tool-call parts inside messages
          // without changing `pruned.length`, so compare serialized sizes whenever
          // `pruneMessages` returns a new array.
          const beforeSerialized = JSON.stringify(nextMessages);
          const afterSerialized = JSON.stringify(pruned);
          const beforeChars = beforeSerialized.length;
          const afterChars = afterSerialized.length;
          if (afterChars < beforeChars) {
            nextMessages = pruned;
            modified = true;
            state.compactionCount += 1;
            emit({
              type: 'context_compacted',
              scope: 'working',
              beforeChars,
              afterChars,
              beforeTokens: estimateTokens(beforeSerialized),
              afterTokens: estimateTokens(afterSerialized),
              timestamp: Date.now(),
            });
          }
        }

        const appendedEstimatedTokens =
          stepNumber > 0 &&
          state.compactionCount === prevStepContextRewrites &&
          nextMessages.length > prevStepSentMessageCount
            ? estimateModelMessagesTokens(nextMessages.slice(prevStepSentMessageCount))
            : 0;
        stepSnapshots.set(stepNumber, {
          sentMessageCount: nextMessages.length,
          appendedEstimatedTokens,
          contextRewrites: state.compactionCount,
          hasImages: Boolean(imageDataUrl) || nextMessages.some(messageHasImage),
        });
        prevStepSentMessageCount = nextMessages.length;
        prevStepContextRewrites = state.compactionCount;

        persistCheckpoint('running');
        return modified ? { messages: nextMessages } : undefined;
      },
      onStepEnd: (stepResult) => {
        stepCount = Math.max(stepCount, stepResult.stepNumber + 1);
        const snapshot = stepSnapshots.get(stepResult.stepNumber);
        if (!snapshot) return;
        const promptTokens =
          typeof stepResult.usage?.inputTokens === 'number' &&
          Number.isFinite(stepResult.usage.inputTokens)
            ? stepResult.usage.inputTokens
            : 0;
        const prevScale = state.tokenScale;
        const nextScale = tokenCalibrator.recordRoundUsage({
          promptTokens,
          sentMessageCount: snapshot.sentMessageCount,
          appendedTextCharsOrTokens: snapshot.appendedEstimatedTokens,
          toolSignature,
          contextRewrites: snapshot.contextRewrites,
          hasImages: snapshot.hasImages,
        });
        state.tokenScale = nextScale;
        if (Math.abs(nextScale - prevScale) >= 0.05) {
          emit({
            type: 'token_calibrated',
            scale: nextScale,
            round: stepResult.stepNumber + 1,
            timestamp: Date.now(),
          });
        }
      },
    });

    let overflowRetried = false;
    for (;;) {
      finalRawText = '';
      stepCount = 0;
      finalResponseMessages = [];
      finishedOnToolCalls = false;
      inFlightFingerprints.clear();
      stepSnapshots.clear();
      prevStepSentMessageCount = 0;
      prevStepContextRewrites = state.compactionCount;

      try {
        const streamResult = await agent.stream({
          messages: initialMessages,
          abortSignal: signal,
        });

        let currentStepRaw = '';
        let lastEmitted = '';
        // The cleaner scans only the characters that arrived since the last delta,
        // so a long answer no longer costs O(n²) work on the main thread. Reset it
        // on every new step so step-1 text or unclosed <think> tags never bleed into step 2.
        let cleaner = createAssistantTextCleaner();
        for await (const part of streamResult.fullStream) {
          signal?.throwIfAborted();
          if (part.type === 'start-step') {
            currentStepRaw = '';
            lastEmitted = '';
            cleaner = createAssistantTextCleaner();
          } else if (part.type === 'text-delta') {
            currentStepRaw += part.text;
            if (onStreamText) {
              const cleaned = cleaner.push(part.text);
              if (cleaned && cleaned !== lastEmitted) {
                lastEmitted = cleaned;
                onStreamText(cleaned);
              }
            }
          } else if (part.type === 'source' && part.sourceType === 'url' && typeof part.url === 'string') {
            onProviderWebSource?.({ url: part.url, title: part.title });
          } else if (part.type === 'tool-call' && part.providerExecuted) {
            onProviderToolEvent?.({
              phase: 'start',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input,
            });
          } else if (part.type === 'tool-result' && part.providerExecuted) {
            onProviderToolEvent?.({
              phase: 'end',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              output: part.output,
            });
          } else if (part.type === 'error') {
            throw part.error;
          }
        }

        const steps = await streamResult.steps;
        stepCount = steps.length;
        const lastStep = steps.at(-1);
        finishedOnToolCalls = lastStep?.finishReason === 'tool-calls';
        finalRawText = lastStep?.text || currentStepRaw;
        const response = await streamResult.response;
        finalResponseMessages = response.messages as ModelMessage[];
        break;
      } catch (err) {
        signal?.throwIfAborted();
        if (isAbortError(err, signal)) throw err;

        // Context overflow auto-recovery: compact history tighter and retry once cleanly.
        if (
          stepCount === 0 &&
          !overflowRetried &&
          isContextOverflowError(err) &&
          history.length > 0
        ) {
          const nextBudgetTokens = Math.max(
            1200,
            Math.floor((params.historyBudgetTokens ?? 3000) * 0.5)
          );
          let tighterHistory = compactHistoryMessages(history, {
            budgetTokens: nextBudgetTokens,
          });
          if (
            tighterHistory.afterTokens >= compactedHistory.afterTokens &&
            tighterHistory.afterChars >= compactedHistory.afterChars
          ) {
            const maxExistingTurnChars = compactedHistory.recentTurns.reduce(
              (max, turn) => Math.max(max, turn.content.length),
              0
            );
            const aggressiveMaxTurnChars = Math.max(
              240,
              Math.floor(Math.min(1_600, maxExistingTurnChars) * 0.5)
            );
            tighterHistory = compactHistoryMessages(history, {
              budgetTokens: Math.min(
                nextBudgetTokens,
                Math.max(200, Math.floor(compactedHistory.afterTokens * 0.5))
              ),
              recentTurnsKept: 2,
              maxTurnChars: aggressiveMaxTurnChars,
              maxSummaryChars: 600,
            });
          }

          if (
            tighterHistory.afterTokens < compactedHistory.afterTokens ||
            tighterHistory.afterChars < compactedHistory.afterChars
          ) {
            overflowRetried = true;
            const prevAfterChars = compactedHistory.afterChars;
            const prevAfterTokens = compactedHistory.afterTokens;
            compactedHistory = tighterHistory;
            const rebuilt = buildInitialMessages(compactedHistory);
            recentHistoryMessages = rebuilt.recentHistoryMessages;
            initialMessages = rebuilt.initialMessages;
            state.compactionCount += 1;
            emit({
              type: 'context_compacted',
              scope: 'history',
              beforeChars: prevAfterChars,
              afterChars: compactedHistory.afterChars,
              beforeTokens: prevAfterTokens,
              afterTokens: compactedHistory.afterTokens,
              timestamp: Date.now(),
            });
            emit({
              type: 'context_overflow_recovered',
              round: Math.max(1, state.round),
              nextBudgetTokens,
              timestamp: Date.now(),
            });
            continue;
          }
        }

        const msg = err instanceof Error ? err.message : String(err);
        if (stepCount === 0 && onUnsupportedTools && UNSUPPORTED_TOOLS_RE.test(msg)) {
          const recovered = await onUnsupportedTools();
          if (recovered) {
            return await verifyAndFinalizeAnswer(recovered, 'fallback_synthesis');
          }
          return await verifyAndFinalizeAnswer(
            await synthesizeFallback(recentHistoryMessages, 'fallback_synthesis'),
            'fallback_synthesis'
          );
        }
        if (hasToolContext()) {
          return await verifyAndFinalizeAnswer(
            await synthesizeFallback(recentHistoryMessages, 'fallback_synthesis'),
            'fallback_synthesis'
          );
        }
        throw err;
      }
    }

    signal?.throwIfAborted();

    if (state.consecutiveToolErrors >= state.maxConsecutiveToolErrors) {
      return await verifyAndFinalizeAnswer(
        await synthesizeFallback(recentHistoryMessages, 'error_limit'),
        'error_limit'
      );
    }

    let candidateAnswer = cleanAssistantText(finalRawText);
    if (finishedOnToolCalls || !candidateAnswer) {
      const reason: HarnessFinishReason = finishedOnToolCalls ? 'max_rounds' : 'fallback_synthesis';
      return await verifyAndFinalizeAnswer(
        await synthesizeFallback(recentHistoryMessages, reason),
        reason
      );
    }

    let conversationForCorrection: ModelMessage[] = [
      ...initialMessages,
      ...finalResponseMessages,
    ];

    // Incorporate any late steering that arrived while the final answer was streaming.
    if (steering) {
      const lateSteers = steering.drain();
      if (lateSteers.length > 0) {
        state.appliedSteers.push(...lateSteers);
        emit({
          type: 'steer_applied',
          messages: lateSteers,
          round: state.round,
          timestamp: Date.now(),
        });
        persistCheckpoint('running');
        const steerMessage: ModelMessage = {
          role: 'user',
          content: `【用户实时补充引导】请结合已有信息，按以下补充要求立即调整并重新输出完整回答：\n${lateSteers.join('\n')}`,
        };
        const steered = await streamSingleSynthesis(
          modelConfig,
          instructions,
          [...conversationForCorrection, steerMessage],
          signal,
          onStreamText
        );
        if (steered) {
          candidateAnswer = steered;
          conversationForCorrection = [
            ...conversationForCorrection,
            steerMessage,
            { role: 'assistant', content: steered },
          ];
        }
      }
    }

    // 4. Full-path `AnswerVerifier` on normal & steered completions.
    return await verifyAndFinalizeAnswer(
      candidateAnswer,
      'completed',
      conversationForCorrection
    );
  } catch (err) {
    if (isAbortError(err, signal)) {
      persistCheckpoint('cancelled', {
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    } else {
      persistCheckpoint('failed', {
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  } finally {
    stateObservers.delete(state);
  }
}
