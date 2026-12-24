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
import { compactHistoryMessages, trimToolOutput } from './compaction.ts';
import { guardToolCall, selectToolsForTurn, verifyAgentResponse } from './hooks.ts';
import {
  createHarnessState,
  type CompactableHistoryTurn,
  type HarnessEvent,
  type HarnessFinishReason,
  type HarnessRuntimeState,
  type SteeringChannel,
  type ToolSelectionContext,
} from './types.ts';

export interface PlipModelConfig {
  model: LanguageModel;
  temperature?: number;
  maxOutputTokens?: number;
  maxRetries: number;
  providerOptions?: { openai: { store: boolean } };
}

export interface PlipToolTracerHooks {
  onStart?: (toolName: string, args: Record<string, unknown>) => string;
  onEnd?: (runId: string, output: string) => void;
  onError?: (runId: string, err: unknown) => void;
  onToolNote?: (toolName: string, output: string) => void;
}

export function cleanAssistantText(raw: string): string {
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
export interface AssistantTextCleaner {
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
  let visible = '';
  let scan = 0;
  let inThink = false;

  /**
   * The length of the longest suffix of `text` that is a prefix of `tag`.
   * Those characters are held back so a tag split across two chunks can
   * never leak reasoning text into the visible answer.
   */
  const heldPrefixLength = (text: string, tag: string): number => {
    const max = Math.min(tag.length - 1, text.length);
    for (let size = max; size > 0; size -= 1) {
      if (text.endsWith(tag.slice(0, size))) return size;
    }
    return 0;
  };

  return {
    push(delta: string): string {
      raw += delta;
      let segment = '';
      for (;;) {
        if (!inThink) {
          const next = raw.indexOf(THINK_OPEN, scan);
          if (next === -1) {
            const held = heldPrefixLength(raw, THINK_OPEN);
            const tailStart = raw.length - held;
            segment += raw.slice(scan, tailStart);
            scan = tailStart;
            break;
          }
          segment += raw.slice(scan, next);
          scan = next + THINK_OPEN.length;
          inThink = true;
        } else {
          const close = raw.indexOf(THINK_CLOSE, scan);
          if (close === -1) {
            // Hold back the tail that could still become a `</think>` tag.
            const held = heldPrefixLength(raw.slice(scan), THINK_CLOSE);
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

/**
 * Wraps a Zod-typed tool executor into a Vercel AI SDK `tool()` guarded by Plip's
 * harness policy plane (`beforeTool` dedupe/error-limit breaker, tracing, and
 * `afterTool` head+tail budget trimming).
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
  }
) {
  return aiSdkTool({
    description: spec.description,
    inputSchema: spec.schema,
    execute: async (args: z.infer<T>) => {
      context.signal?.throwIfAborted();
      const argObj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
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

      const runId = context.tracer?.onStart?.(spec.name, argObj);
      try {
        const rawOutput = await fn(args);
        context.state.consecutiveToolErrors = 0;
        context.state.succeededToolFingerprints.set(guard.fingerprint, context.state.round);
        const trimmed = trimToolOutput(rawOutput, context.toolOutputMaxChars);
        if (trimmed.trimmed) {
          context.state.trimmedResults += 1;
          context.emit({
            type: 'tool_result_trimmed',
            toolName: spec.name,
            beforeChars: trimmed.beforeChars,
            afterChars: trimmed.afterChars,
            timestamp: Date.now(),
          });
        }
        context.tracer?.onToolNote?.(spec.name, trimmed.text);
        if (runId) context.tracer?.onEnd?.(runId, trimmed.text);
        return trimmed.text;
      } catch (err) {
        context.signal?.throwIfAborted();
        if (err instanceof Error && err.name === 'AbortError') throw err;
        context.state.consecutiveToolErrors += 1;
        if (runId) context.tracer?.onError?.(runId, err);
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
  getCitationCount: () => number;
  hasToolContext: () => boolean;
  synthesizeFallback: (recentHistory: ModelMessage[], reason: HarnessFinishReason) => Promise<string>;
  onUnsupportedTools?: () => Promise<string | null>;
  maxRounds?: number;
  historyBudgetChars?: number;
}

export interface RunPlipToolLoopResult {
  answer: string;
  finishReason: HarnessFinishReason;
  state: HarnessRuntimeState;
  events: HarnessEvent[];
}

/**
 * Production Reading Agent Harness built on Vercel AI SDK v7 `ToolLoopAgent`.
 *
 * Unifies:
 * - `beforeToolSelection`: dynamic tool pruning based on live library/notes state
 * - Budgeted history compaction + `pruneMessages` working-memory compaction
 * - Live in-turn & late `SteeringChannel` injection via `prepareStep`
 * - `beforeTool` duplicate/error-limit breakers + `afterTool` head+tail trimming
 * - `afterAgent` deterministic `[N]` citation verifier with 1 bounded correction pass
 * - Graceful fallback for non-tool endpoints, empty responses, and circuit-breaker stops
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
    getCitationCount,
    hasToolContext,
    synthesizeFallback,
    onUnsupportedTools,
  } = params;

  const state = params.state ?? createHarnessState({ maxRounds: params.maxRounds ?? 6 });
  const inFlightFingerprints = params.inFlightFingerprints ?? new Set<string>();
  const events: HarnessEvent[] = [];
  const emit = (event: HarnessEvent) => {
    events.push(event);
    onEvent?.(event);
  };

  // 1. `beforeToolSelection`: prune provably unusable tools.
  const { selected: selectedTools, hidden: hiddenTools } = selectToolsForTurn(
    allTools,
    toolSelectionContext
  );
  emit({
    type: 'run_start',
    toolCount: Object.keys(selectedTools).length,
    historyCount: history.length,
    timestamp: Date.now(),
  });
  if (hiddenTools.length > 0) {
    emit({
      type: 'tools_selected',
      available: Object.keys(selectedTools),
      hidden: hiddenTools,
      timestamp: Date.now(),
    });
  }

  // 2. Budgeted history compaction.
  const compactedHistory = compactHistoryMessages(history, {
    budgetChars: params.historyBudgetChars,
  });
  if (compactedHistory.compacted) {
    state.compactionCount += 1;
    emit({
      type: 'context_compacted',
      scope: 'history',
      beforeChars: compactedHistory.beforeChars,
      afterChars: compactedHistory.afterChars,
      timestamp: Date.now(),
    });
  }

  const instructions = compactedHistory.earlierSummary
    ? `${systemGuidance}\n\n${compactedHistory.earlierSummary}`
    : systemGuidance;

  const recentHistoryMessages: ModelMessage[] = compactedHistory.recentTurns.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  const userMessage: ModelMessage = imageDataUrl
    ? {
        role: 'user',
        content: [
          { type: 'text', text: userPrompt },
          { type: 'image', image: imageDataUrl },
        ],
      }
    : { role: 'user', content: userPrompt };

  const initialMessages: ModelMessage[] = [...recentHistoryMessages, userMessage];

  const finish = (answer: string, finishReason: HarnessFinishReason): RunPlipToolLoopResult => {
    emit({
      type: 'run_end',
      rounds: state.round,
      finishReason,
      timestamp: Date.now(),
    });
    return { answer, finishReason, state, events };
  };

  // 3. Vercel AI SDK v7 `ToolLoopAgent` multi-step loop.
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
        const beforeChars = JSON.stringify(nextMessages).length;
        const pruned = pruneMessages({
          messages: nextMessages,
          reasoning: 'before-last-message',
          toolCalls: 'before-last-2-messages',
          emptyMessages: 'remove',
        });
        // Only measure the pruned payload when pruning actually happened:
        // serializing the whole message list a second time was the most
        // expensive part of the multi-step loop.
        if (pruned.length !== nextMessages.length) {
          const afterChars = JSON.stringify(pruned).length;
          if (afterChars < beforeChars) {
            nextMessages = pruned;
            modified = true;
            state.compactionCount += 1;
            emit({
              type: 'context_compacted',
              scope: 'working',
              beforeChars,
              afterChars,
              timestamp: Date.now(),
            });
          }
        }
      }

      return modified ? { messages: nextMessages } : undefined;
    },
  });

  let finalRawText = '';
  let stepCount = 0;
  let finalResponseMessages: ModelMessage[] = [];
  let finishedOnToolCalls = false;

  try {
    const streamResult = await agent.stream({
      messages: initialMessages,
      abortSignal: signal,
    });

    let currentStepRaw = '';
    let lastEmitted = '';
    // The cleaner scans only the characters that arrived since the last delta,
    // so a long answer no longer costs O(n²) work on the main thread.
    const cleaner = createAssistantTextCleaner();
    for await (const part of streamResult.fullStream) {
      signal?.throwIfAborted();
      if (part.type === 'start-step') {
        currentStepRaw = '';
        lastEmitted = '';
      } else if (part.type === 'text-delta') {
        currentStepRaw += part.text;
        if (onStreamText) {
          const cleaned = cleaner.push(part.text);
          if (cleaned && cleaned !== lastEmitted) {
            lastEmitted = cleaned;
            onStreamText(cleaned);
          }
        }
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
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof Error && err.name === 'AbortError') throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (stepCount === 0 && onUnsupportedTools && UNSUPPORTED_TOOLS_RE.test(msg)) {
      const recovered = await onUnsupportedTools();
      if (recovered) return finish(recovered, 'fallback_synthesis');
      return finish(
        await synthesizeFallback(recentHistoryMessages, 'fallback_synthesis'),
        'fallback_synthesis'
      );
    }
    if (hasToolContext()) {
      return finish(
        await synthesizeFallback(recentHistoryMessages, 'fallback_synthesis'),
        'fallback_synthesis'
      );
    }
    throw err;
  }

  signal?.throwIfAborted();

  if (state.consecutiveToolErrors >= state.maxConsecutiveToolErrors) {
    return finish(
      await synthesizeFallback(recentHistoryMessages, 'error_limit'),
      'error_limit'
    );
  }

  let candidateAnswer = cleanAssistantText(finalRawText);
  if (finishedOnToolCalls || !candidateAnswer) {
    const reason: HarnessFinishReason = finishedOnToolCalls ? 'max_rounds' : 'fallback_synthesis';
    return finish(await synthesizeFallback(recentHistoryMessages, reason), reason);
  }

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
      const steered = await streamSingleSynthesis(
        modelConfig,
        instructions,
        [
          ...initialMessages,
          ...finalResponseMessages,
          {
            role: 'user',
            content: `【用户实时补充引导】请结合已有信息，按以下补充要求立即调整并重新输出完整回答：\n${lateSteers.join('\n')}`,
          },
        ],
        signal,
        onStreamText
      );
      if (steered) {
        candidateAnswer = steered;
      }
    }
  }

  // 4. `afterAgent` deterministic citation verifier.
  const verification = verifyAgentResponse(candidateAnswer, getCitationCount(), state);
  if (!verification.ok && verification.correctionPrompt) {
    state.verificationRetries += 1;
    emit({
      type: 'verification_retry',
      reason: verification.reason ?? 'invalid_citations',
      timestamp: Date.now(),
    });
    const corrected = await streamSingleSynthesis(
      modelConfig,
      instructions,
      [
        ...initialMessages,
        ...finalResponseMessages,
        { role: 'user', content: verification.correctionPrompt },
      ],
      signal,
      onStreamText
    );
    if (corrected) {
      return finish(corrected, 'verified_completed');
    }
  }

  return finish(candidateAnswer, 'completed');
}
