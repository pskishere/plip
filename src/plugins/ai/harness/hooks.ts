import type {
  HarnessRuntimeState,
  ToolSelectionContext,
  VerificationResult,
} from './types.ts';

/** Tools that cannot produce useful output when the visible library is empty. */
const BOOK_REQUIRED_TOOLS = new Set([
  'rag_search_library',
  'read_chapter_excerpt',
  'get_book_overview',
  'trace_term_in_book',
  'open_book_passage',
  'create_reading_note',
  'control_translation',
  'enqueue_desktop_work',
  'clear_cloud_audiobook_pack',
]);

/**
 * `beforeToolSelection` hook (Gemini CLI pattern):
 * Dynamically trims tools that are provably unusable in the current app state,
 * saving tool-schema tokens and eliminating guaranteed-failure calls.
 */
export function selectToolsForTurn<T>(
  allTools: Record<string, T>,
  ctx: ToolSelectionContext
): { selected: Record<string, T>; hidden: string[] } {
  const selected: Record<string, T> = {};
  const hidden: string[] = [];

  for (const [name, tool] of Object.entries(allTools)) {
    if (ctx.visibleBookCount === 0 && BOOK_REQUIRED_TOOLS.has(name)) {
      hidden.push(name);
      continue;
    }
    if (ctx.annotationCount === 0 && name === 'search_my_notes') {
      hidden.push(name);
      continue;
    }
    if (ctx.visibleBookCount === 0 && !ctx.hasDailyStats && name === 'get_reading_analytics') {
      hidden.push(name);
      continue;
    }
    selected[name] = tool;
  }

  return { selected, hidden };
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(',')}}`;
}

function toolCallFingerprint(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}:${stableSerialize(args)}`;
}

/**
 * `beforeTool` hook (Gemini CLI / ADK policy plane):
 * Prevents runaway loops caused by repeating identical successful tool calls
 * or hammering failing tools past the consecutive-error circuit breaker.
 */
export function guardToolCall(
  toolName: string,
  args: Record<string, unknown>,
  state: HarnessRuntimeState
): { allowed: true; fingerprint: string } | { allowed: false; reason: 'duplicate' | 'error_limit'; message: string } {
  if (state.consecutiveToolErrors >= state.maxConsecutiveToolErrors) {
    state.blockedCalls += 1;
    return {
      allowed: false,
      reason: 'error_limit',
      message: '工具连续失败已达熔断上限。请停止继续调用工具，直接基于已有信息向用户清晰作答。',
    };
  }

  const fingerprint = toolCallFingerprint(toolName, args);
  const priorRound = state.succeededToolFingerprints.get(fingerprint);
  if (priorRound !== undefined) {
    state.blockedCalls += 1;
    return {
      allowed: false,
      reason: 'duplicate',
      message: `已拦截重复调用：本轮对话第 ${priorRound + 1} 轮已用相同参数成功执行过 ${toolName}。请直接复用已有结果，或换用不同参数/工具；若证据已充分请立即输出最终回答。`,
    };
  }

  return { allowed: true, fingerprint };
}

/**
 * `afterAgent` verifier hook (Google "Tightening the Harness" pattern):
 * Deterministically validates that every `[N]` citation marker in the draft
 * answer points to a real citation retrieved during this run.
 */
export function verifyAgentResponse(
  answer: string,
  citationCount: number,
  state: HarnessRuntimeState
): VerificationResult {
  if (state.verificationRetries >= state.maxVerificationRetries) {
    return { ok: true };
  }

  // Strip fenced code blocks (mermaid/code) before scanning for [N] citations
  // so array indices like `items[0]` or diagram labels never trigger false positives.
  const proseOnly = answer.replace(/```[\s\S]*?```/g, '');
  const invalidMarkers: number[] = [];
  const seen = new Set<number>();

  for (const match of proseOnly.matchAll(/\[(\d{1,2})\](?!\()/g)) {
    const idx = Number(match[1]);
    if (idx >= 1 && idx <= 50 && idx > citationCount) {
      if (!seen.has(idx)) {
        seen.add(idx);
        invalidMarkers.push(idx);
      }
    }
  }

  if (invalidMarkers.length === 0) {
    return { ok: true };
  }

  const markerList = invalidMarkers.map((n) => `[${n}]`).join('、');
  const rangeHint = citationCount > 0
    ? `本轮仅检索到 1–${citationCount} 号原文依据`
    : '本轮未检索到可引用的原文片段';

  return {
    ok: false,
    reason: `invalid_citations:${markerList}`,
    correctionPrompt: `【Harness 核验修正】你刚才的草稿包含不存在的引用编号 ${markerList}（${rangeHint}）。请移除或修正这些无效编号，只使用真实存在的引用编号重新输出完整最终回答，不要提及本条核验提示。`,
  };
}
