/**
 * Core types for the Plip Reading Agent Harness.
 *
 * Design synthesizes proven patterns from open-source harnesses:
 * - Event-driven runtime & scoped state (Google ADK / OpenCode)
 * - Synchronous lifecycle hooks & dynamic tool selection (Gemini CLI / ADK)
 * - In-turn steering channel (Pi / Codex)
 * - Budgeted context compaction (Letta / Gemini CLI)
 */

import type { ToolRiskLevel } from './toolPolicy.ts';

export type ToolBlockReason =
  | 'duplicate'
  | 'error_limit'
  | 'web_budget_limit'
  | 'plugin_budget_limit'
  | 'policy_forbidden'
  | 'idempotent_replay';

export type HarnessEvent =
  | { type: 'run_start'; runId?: string; toolCount: number; historyCount: number; timestamp: number }
  | { type: 'tools_selected'; available: string[]; hidden: string[]; timestamp: number }
  | {
      type: 'context_compacted';
      scope: 'history' | 'working';
      beforeChars: number;
      afterChars: number;
      beforeTokens?: number;
      afterTokens?: number;
      timestamp: number;
    }
  | { type: 'turn_start'; round: number; timestamp: number }
  | { type: 'steer_applied'; messages: string[]; round: number; timestamp: number }
  | { type: 'tool_blocked'; toolName: string; reason: ToolBlockReason; timestamp: number }
  | {
      type: 'tool_approval_requested';
      runId: string;
      ticketId: string;
      toolCallId: string;
      toolName: string;
      riskLevel: ToolRiskLevel;
      canonicalArgsHash: string;
      summary: string;
      timestamp: number;
    }
  | {
      type: 'tool_approval_resolved';
      runId: string;
      ticketId: string;
      toolCallId: string;
      toolName: string;
      approved: boolean;
      reason?: string;
      timestamp: number;
    }
  | { type: 'tool_result_trimmed'; toolName: string; beforeChars: number; afterChars: number; timestamp: number }
  | { type: 'token_calibrated'; scale: number; round: number; timestamp: number }
  | { type: 'tool_output_spilled'; toolName: string; artifactId: string; totalChars: number; timestamp: number }
  | { type: 'context_overflow_recovered'; round: number; nextBudgetTokens: number; timestamp: number }
  | { type: 'verification_retry'; reason: string; timestamp: number }
  | { type: 'verification_sanitized'; removedCount: number; timestamp: number }
  | { type: 'run_end'; runId?: string; rounds: number; finishReason: HarnessFinishReason; timestamp: number };

export type HarnessFinishReason =
  | 'completed'
  | 'verified_completed'
  | 'fallback_synthesis'
  | 'error_limit'
  | 'max_rounds';

export interface HarnessRuntimeState {
  round: number;
  maxRounds: number;
  /** Fingerprints of tool calls that already succeeded in this run. */
  succeededToolFingerprints: Map<string, number>;
  /** Fingerprints of write / high-risk tool calls that already executed (persisted across resumes). */
  executedWriteKeys: Set<string>;
  consecutiveToolErrors: number;
  /** Round number that last incremented `consecutiveToolErrors`, so parallel failures in one round count once. */
  lastErrorRound: number | null;
  maxConsecutiveToolErrors: number;
  webSearchCount: number;
  maxWebSearches: number;
  webFetchCount: number;
  maxWebFetches: number;
  pluginDownloadCount: number;
  maxPluginDownloads: number;
  compactionCount: number;
  verificationRetries: number;
  maxVerificationRetries: number;
  appliedSteers: string[];
  blockedCalls: number;
  trimmedResults: number;
  /** Online calibrated provider-token / estimated-token scale factor (default 1). */
  tokenScale: number;
}

export function createHarnessState(options?: {
  maxRounds?: number;
  maxConsecutiveToolErrors?: number;
  maxVerificationRetries?: number;
  maxWebSearches?: number;
  maxWebFetches?: number;
  maxPluginDownloads?: number;
  executedWriteKeys?: Iterable<string>;
  tokenScale?: number;
}): HarnessRuntimeState {
  return {
    round: 0,
    maxRounds: options?.maxRounds ?? 6,
    succeededToolFingerprints: new Map(),
    executedWriteKeys: new Set(options?.executedWriteKeys ?? []),
    consecutiveToolErrors: 0,
    lastErrorRound: null,
    maxConsecutiveToolErrors: options?.maxConsecutiveToolErrors ?? 3,
    webSearchCount: 0,
    maxWebSearches: options?.maxWebSearches ?? 4,
    webFetchCount: 0,
    maxWebFetches: options?.maxWebFetches ?? 4,
    pluginDownloadCount: 0,
    maxPluginDownloads: options?.maxPluginDownloads ?? 2,
    compactionCount: 0,
    verificationRetries: 0,
    maxVerificationRetries: options?.maxVerificationRetries ?? 1,
    appliedSteers: [],
    blockedCalls: 0,
    trimmedResults: 0,
    tokenScale: options?.tokenScale ?? 1,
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
  webAccessEnabled?: boolean;
  isPrivateContext?: boolean;
  hasBookSourcePlugins?: boolean;
  hasBookDownloadPlugins?: boolean;
  hasDictionaryPlugins?: boolean;
  hasExportTargetPlugins?: boolean;
  /** Installed external source plugin names/IDs for conservative intent-based tool routing. */
  sourcePluginNames?: readonly string[];
  /** 'none' disables library tools for pure general/web chat; 'all' allows on-demand library lookup; 'book' pins one book. */
  libraryScope?: 'none' | 'all' | 'book';
  /** Current user prompt used for conservative intent-based tool pruning. */
  userPrompt?: string;
  /** Titles of visible books so prompts mentioning a library book always keep book tools available. */
  visibleBookTitles?: readonly string[];
}

export interface VerificationResult {
  ok: boolean;
  reason?: string;
  correctionPrompt?: string;
}
