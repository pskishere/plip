/**
 * Core types for the Plip Reading Agent Harness.
 *
 * Design synthesizes proven patterns from open-source harnesses:
 * - Event-driven runtime & scoped state (Google ADK / OpenCode)
 * - Synchronous lifecycle hooks & dynamic tool selection (Gemini CLI / ADK)
 * - In-turn steering channel (Pi / Codex)
 * - Budgeted context compaction (Letta / Gemini CLI)
 */

export type HarnessEvent =
  | { type: 'run_start'; toolCount: number; historyCount: number; timestamp: number }
  | { type: 'tools_selected'; available: string[]; hidden: string[]; timestamp: number }
  | { type: 'context_compacted'; scope: 'history' | 'working'; beforeChars: number; afterChars: number; timestamp: number }
  | { type: 'turn_start'; round: number; timestamp: number }
  | { type: 'steer_applied'; messages: string[]; round: number; timestamp: number }
  | { type: 'tool_blocked'; toolName: string; reason: 'duplicate' | 'error_limit'; timestamp: number }
  | { type: 'tool_result_trimmed'; toolName: string; beforeChars: number; afterChars: number; timestamp: number }
  | { type: 'verification_retry'; reason: string; timestamp: number }
  | { type: 'run_end'; rounds: number; finishReason: HarnessFinishReason; timestamp: number };

export type HarnessFinishReason =
  | 'completed'
  | 'verified_completed'
  | 'fallback_synthesis'
  | 'error_limit'
  | 'max_rounds';

export interface HarnessToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface HarnessTurnOutput {
  text: string;
  toolCalls: HarnessToolCall[];
  /** Opaque provider payload (e.g., LangChain AIMessage) preserved for history fidelity. */
  raw?: unknown;
}

export interface HarnessRuntimeState {
  round: number;
  maxRounds: number;
  /** Fingerprints of tool calls that already succeeded in this run. */
  succeededToolFingerprints: Map<string, number>;
  consecutiveToolErrors: number;
  maxConsecutiveToolErrors: number;
  compactionCount: number;
  verificationRetries: number;
  maxVerificationRetries: number;
  appliedSteers: string[];
  blockedCalls: number;
  trimmedResults: number;
}

export function createHarnessState(options?: {
  maxRounds?: number;
  maxConsecutiveToolErrors?: number;
  maxVerificationRetries?: number;
}): HarnessRuntimeState {
  return {
    round: 0,
    maxRounds: options?.maxRounds ?? 6,
    succeededToolFingerprints: new Map(),
    consecutiveToolErrors: 0,
    maxConsecutiveToolErrors: options?.maxConsecutiveToolErrors ?? 3,
    compactionCount: 0,
    verificationRetries: 0,
    maxVerificationRetries: options?.maxVerificationRetries ?? 1,
    appliedSteers: [],
    blockedCalls: 0,
    trimmedResults: 0,
  };
}

/**
 * Thread-safe (single-threaded JS) steering channel allowing the UI to inject
 * live user guidance between tool rounds without aborting gathered evidence.
 */
export interface SteeringChannel {
  push(instruction: string): void;
  drain(): string[];
  peekCount(): number;
}

export function createSteeringChannel(): SteeringChannel {
  const queue: string[] = [];
  return {
    push(instruction: string) {
      const cleaned = instruction.trim();
      if (cleaned) queue.push(cleaned);
    },
    drain(): string[] {
      if (queue.length === 0) return [];
      return queue.splice(0, queue.length);
    },
    peekCount(): number {
      return queue.length;
    },
  };
}

export interface CompactableHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ToolSelectionContext {
  visibleBookCount: number;
  annotationCount: number;
  hasDailyStats: boolean;
}

export interface VerificationResult {
  ok: boolean;
  reason?: string;
  correctionPrompt?: string;
}
