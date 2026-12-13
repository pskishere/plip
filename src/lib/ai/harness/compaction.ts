import type { CompactableHistoryTurn } from './types.ts';

export const DEFAULT_HISTORY_BUDGET_CHARS = 9_000;
export const DEFAULT_RECENT_TURNS_KEPT = 6;
export const DEFAULT_MAX_TURN_CHARS = 1_600;
export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 8_000;
export const DEFAULT_WORKING_TOOL_BUDGET_CHARS = 24_000;

export interface CompactedHistoryResult {
  /** Condensed digest of older turns folded out of the active window, if any. */
  earlierSummary: string | null;
  /** Recent turns kept verbatim (capped individually to avoid single-turn bloat). */
  recentTurns: CompactableHistoryTurn[];
  compacted: boolean;
  beforeChars: number;
  afterChars: number;
}

function summarizeSingleTurn(turn: CompactableHistoryTurn, maxChars: number): string {
  const collapsed = turn.content.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const roleLabel = turn.role === 'user' ? '用户' : '助手';
  const snippet = collapsed.length > maxChars
    ? `${collapsed.slice(0, maxChars - 1)}…`
    : collapsed;
  return `- ${roleLabel}: ${snippet}`;
}

/**
 * Budgeted history compaction (inspired by Letta & Gemini CLI context compaction).
 *
 * Instead of silently dropping history beyond a fixed slice, keeps the most recent
 * turns verbatim within budget and folds earlier turns into a structured digest so
 * prior book references and constraints survive long reading sessions.
 */
export function compactHistoryMessages(
  history: readonly CompactableHistoryTurn[],
  options?: {
    budgetChars?: number;
    recentTurnsKept?: number;
    maxTurnChars?: number;
    maxSummaryChars?: number;
  }
): CompactedHistoryResult {
  const budgetChars = options?.budgetChars ?? DEFAULT_HISTORY_BUDGET_CHARS;
  const recentTurnsKept = options?.recentTurnsKept ?? DEFAULT_RECENT_TURNS_KEPT;
  const maxTurnChars = options?.maxTurnChars ?? DEFAULT_MAX_TURN_CHARS;
  const maxSummaryChars = options?.maxSummaryChars ?? 1_800;

  const beforeChars = history.reduce((sum, m) => sum + m.content.length, 0);
  if (history.length === 0) {
    return { earlierSummary: null, recentTurns: [], compacted: false, beforeChars: 0, afterChars: 0 };
  }

  // Always reserve the newest turns first (newest-to-oldest) within budget.
  const kept: CompactableHistoryTurn[] = [];
  let usedChars = 0;
  let splitIndex = history.length;

  for (let i = history.length - 1; i >= 0; i--) {
    if (kept.length >= recentTurnsKept) break;
    const turn = history[i];
    const trimmedContent = turn.content.length > maxTurnChars
      ? `${turn.content.slice(0, maxTurnChars - 1)}…`
      : turn.content;
    // Always keep at least the latest 2 turns so immediate follow-ups stay intact.
    if (kept.length >= 2 && usedChars + trimmedContent.length > budgetChars) {
      break;
    }
    kept.push({ role: turn.role, content: trimmedContent });
    usedChars += trimmedContent.length;
    splitIndex = i;
  }
  kept.reverse();

  const earlier = history.slice(0, splitIndex);
  let earlierSummary: string | null = null;
  if (earlier.length > 0) {
    const lines: string[] = [];
    let summaryLen = 0;
    // Prioritize the more recent of the older turns if the summary budget fills up.
    for (let i = earlier.length - 1; i >= 0; i--) {
      const line = summarizeSingleTurn(earlier[i], 140);
      if (!line) continue;
      if (summaryLen + line.length + 1 > maxSummaryChars) break;
      lines.push(line);
      summaryLen += line.length + 1;
    }
    if (lines.length > 0) {
      lines.reverse();
      earlierSummary = `早期对话摘要（共压缩 ${earlier.length} 条历史消息）：\n${lines.join('\n')}`;
    }
  }

  const afterChars = usedChars + (earlierSummary?.length ?? 0);
  const compacted = earlier.length > 0 || afterChars < beforeChars;
  return {
    earlierSummary,
    recentTurns: kept,
    compacted,
    beforeChars,
    afterChars,
  };
}

/**
 * Head + tail truncation for oversized tool outputs so the model retains both
 * opening headers/metadata and closing passages/status instead of blind slicing.
 */
export function trimToolOutput(
  output: string,
  maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS
): { text: string; trimmed: boolean; beforeChars: number; afterChars: number } {
  const beforeChars = output.length;
  if (beforeChars <= maxChars) {
    return { text: output, trimmed: false, beforeChars, afterChars: beforeChars };
  }
  const notice = `\n…[输出过长已由 Harness 裁剪，原长 ${beforeChars} 字，省略中间部分]…\n`;
  const remaining = Math.max(200, maxChars - notice.length);
  const headChars = Math.floor(remaining * 0.72);
  const tailChars = remaining - headChars;
  const text = `${output.slice(0, headChars)}${notice}${output.slice(beforeChars - tailChars)}`;
  return { text, trimmed: true, beforeChars, afterChars: text.length };
}

export interface WorkingToolSlot {
  round: number;
  toolName: string;
  content: string;
}

/**
 * Folds stale tool outputs from earlier rounds when cumulative tool payload crosses
 * the working-memory watermark, keeping the latest round's tool results verbatim.
 */
export function compactWorkingToolOutputs(
  slots: readonly WorkingToolSlot[],
  currentRound: number,
  budgetChars = DEFAULT_WORKING_TOOL_BUDGET_CHARS
): {
  foldedIndices: Map<number, string>;
  beforeChars: number;
  afterChars: number;
} {
  const beforeChars = slots.reduce((sum, s) => sum + s.content.length, 0);
  const foldedIndices = new Map<number, string>();
  if (beforeChars <= budgetChars) {
    return { foldedIndices, beforeChars, afterChars: beforeChars };
  }

  let runningChars = beforeChars;
  for (let i = 0; i < slots.length; i++) {
    if (runningChars <= budgetChars) break;
    const slot = slots[i];
    // Never fold the most recent round's tool outputs.
    if (slot.round >= currentRound - 1) continue;
    if (slot.content.length <= 320) continue;

    const preview = slot.content.replace(/\s+/g, ' ').trim().slice(0, 220);
    const digest = `[已折叠第 ${slot.round + 1} 轮 ${slot.toolName} 输出，原长 ${slot.content.length} 字] ${preview}…`;
    if (digest.length < slot.content.length) {
      foldedIndices.set(i, digest);
      runningChars -= slot.content.length - digest.length;
    }
  }

  return { foldedIndices, beforeChars, afterChars: runningChars };
}
