/**
 * Structured User Clarification (`ask_user`) subsystem for the Plip Reading Agent Harness.
 *
 * Inspired by WeKnora's `approval/ask_user.go`, this module defines the Zod input schema,
 * request/response validation helpers, compact LLM tool result formatter, and a pure
 * DOM-free state/Promise bridge connecting the harness `AskUserHandler` with UI cards.
 */

import { z } from 'zod';

export const DEFAULT_ASK_USER_TTL_MS = 5 * 60 * 1000;
export const ASK_USER_QUESTION_MAX_CHARS = 400;
export const ASK_USER_CONTEXT_MAX_CHARS = 300;
export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 6;
export const ASK_USER_CUSTOM_TEXT_MAX_CHARS = 1000;

export const askUserOptionSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('Stable unique identifier for this option'),
  label: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe('Concise user-facing label for this option'),
  description: z
    .string()
    .trim()
    .max(240)
    .optional()
    .describe('Optional brief explanation clarifying this option'),
});

export const askUserInputSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1)
    .max(ASK_USER_QUESTION_MAX_CHARS)
    .describe('Clear, concise question asking the user to disambiguate or choose a direction'),
  context: z
    .string()
    .trim()
    .max(ASK_USER_CONTEXT_MAX_CHARS)
    .optional()
    .describe('Optional brief context explaining why this clarification helps'),
  options: z
    .array(askUserOptionSchema)
    .min(ASK_USER_MIN_OPTIONS)
    .max(ASK_USER_MAX_OPTIONS)
    .describe('2 to 6 distinct options for the user to choose from'),
  multiSelect: z
    .boolean()
    .optional()
    .default(false)
    .describe('Whether the user may choose more than one option'),
  allowCustomInput: z
    .boolean()
    .optional()
    .default(true)
    .describe('Whether the user may enter a custom free-text response'),
});

export type AskUserInput = z.infer<typeof askUserInputSchema>;
export type AskUserRawInput = z.input<typeof askUserInputSchema>;

export interface AskUserOption {
  id: string;
  label: string;
  description?: string;
}

export interface AskUserRequest {
  requestId: string;
  runId: string;
  toolCallId: string;
  question: string;
  context?: string;
  options: AskUserOption[];
  multiSelect: boolean;
  allowCustomInput: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface AskUserResponse {
  requestId: string;
  answered: boolean;
  selectedOptionIds: string[];
  selectedLabels: string[];
  customText?: string;
  cancelled?: boolean;
  decidedAt: number;
}

export type AskUserHandler = (
  request: AskUserRequest,
  signal?: AbortSignal
) => Promise<AskUserResponse>;

export type AskUserValidationReason =
  | 'request_mismatch'
  | 'expired'
  | 'invalid_option'
  | 'too_many_options'
  | 'custom_input_disallowed'
  | 'empty_response';

export type AskUserValidationResult =
  | { ok: true }
  | { ok: false; reason: AskUserValidationReason; message: string };

export interface CreateAskUserRequestParams {
  runId: string;
  toolCallId: string;
  question: string;
  context?: string;
  options: readonly AskUserOption[];
  multiSelect?: boolean;
  allowCustomInput?: boolean;
  now?: number;
  ttlMs?: number;
  requestId?: string;
}

let askUserSeq = 0;

function generateAskUserRequestId(now: number): string {
  askUserSeq += 1;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `ask_${globalThis.crypto.randomUUID()}`;
  }
  return `ask_${now.toString(36)}_${askUserSeq.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function clipText(raw: string, maxChars: number): string {
  const cleaned = raw.trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd();
}

function normalizeOptions(rawOptions: readonly AskUserOption[]): AskUserOption[] {
  const seenIds = new Set<string>();
  const normalized: AskUserOption[] = [];

  for (const raw of rawOptions) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 64) : '';
    const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 120) : '';
    if (!id || !label || seenIds.has(id)) continue;
    seenIds.add(id);

    const description =
      typeof raw.description === 'string' ? raw.description.trim().slice(0, 240) : '';
    normalized.push({
      id,
      label,
      ...(description ? { description } : {}),
    });

    if (normalized.length >= ASK_USER_MAX_OPTIONS) {
      break;
    }
  }

  return normalized;
}

/**
 * Constructs a normalized, time-bounded `AskUserRequest` with deduplicated options
 * and a unique `requestId`.
 */
export function createAskUserRequest(params: CreateAskUserRequestParams): AskUserRequest {
  const createdAt =
    params.now !== undefined && Number.isFinite(params.now) ? params.now : Date.now();
  const ttlMs =
    params.ttlMs !== undefined && Number.isFinite(params.ttlMs) && params.ttlMs > 0
      ? params.ttlMs
      : DEFAULT_ASK_USER_TTL_MS;

  const question = clipText(params.question, ASK_USER_QUESTION_MAX_CHARS);
  const context = params.context ? clipText(params.context, ASK_USER_CONTEXT_MAX_CHARS) : '';
  const options = normalizeOptions(params.options);

  return {
    requestId: params.requestId?.trim() || generateAskUserRequestId(createdAt),
    runId: params.runId,
    toolCallId: params.toolCallId,
    question,
    ...(context ? { context } : {}),
    options,
    multiSelect: params.multiSelect ?? false,
    allowCustomInput: params.allowCustomInput ?? true,
    createdAt,
    expiresAt: createdAt + ttlMs,
  };
}

/**
 * Validates a user's `AskUserResponse` against the original `AskUserRequest`.
 *
 * Enforces:
 * - Exact `requestId` match
 * - Non-expired TTL (`now <= request.expiresAt`)
 * - Valid option IDs when `answered === true`
 * - Single-select cardinality (`<= 1` option when `multiSelect === false`)
 * - Custom input policy (`allowCustomInput`)
 * - Non-empty selection or customText when `answered === true`
 */
export function validateAskUserResponse(
  request: AskUserRequest,
  response: AskUserResponse | null | undefined,
  now = Date.now()
): AskUserValidationResult {
  if (!response) {
    return {
      ok: false,
      reason: 'empty_response',
      message: '未收到有效的用户回复。',
    };
  }

  if (response.requestId !== request.requestId) {
    return {
      ok: false,
      reason: 'request_mismatch',
      message: '澄清请求编号不匹配，已忽略该回复。',
    };
  }

  if (!Number.isFinite(now) || now > request.expiresAt) {
    return {
      ok: false,
      reason: 'expired',
      message: '本次提问已超过等待时限。',
    };
  }

  if (response.answered !== true) {
    return { ok: true };
  }

  const validOptionIds = new Set(request.options.map((opt) => opt.id));
  const rawIds = Array.isArray(response.selectedOptionIds) ? response.selectedOptionIds : [];
  const uniqueSelectedIds: string[] = [];
  const seen = new Set<string>();

  for (const rawId of rawIds) {
    if (typeof rawId !== 'string' || !validOptionIds.has(rawId)) {
      return {
        ok: false,
        reason: 'invalid_option',
        message: `包含无效的选项编号：${String(rawId)}`,
      };
    }
    if (!seen.has(rawId)) {
      seen.add(rawId);
      uniqueSelectedIds.push(rawId);
    }
  }

  if (!request.multiSelect && uniqueSelectedIds.length > 1) {
    return {
      ok: false,
      reason: 'too_many_options',
      message: '当前问题仅允许单选，不能同时提交多个选项。',
    };
  }

  const customText = typeof response.customText === 'string' ? response.customText.trim() : '';
  if (customText.length > 0 && !request.allowCustomInput) {
    return {
      ok: false,
      reason: 'custom_input_disallowed',
      message: '当前问题不支持自由文本输入，请从给定选项中选择。',
    };
  }

  if (uniqueSelectedIds.length === 0 && customText.length === 0) {
    return {
      ok: false,
      reason: 'empty_response',
      message: '请至少选择一个选项或填写补充说明后再提交。',
    };
  }

  return { ok: true };
}

/**
 * Formats an `AskUserRequest` + `AskUserResponse` pair into a compact JSON string
 * for the LLM tool result stream.
 */
export function formatAskUserToolResult(
  request: AskUserRequest,
  response: AskUserResponse
): string {
  if (!response.answered) {
    const cancelled = Boolean(response.cancelled);
    return JSON.stringify({
      ok: true,
      _summary: cancelled ? '用户已跳过本次澄清提问' : '等待用户回复超时',
      answered: false,
      cancelled,
      selected_options: [],
      custom_text: null,
    });
  }

  const optionById = new Map(request.options.map((opt) => [opt.id, opt]));
  const selectedOptions: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();

  for (let i = 0; i < response.selectedOptionIds.length; i += 1) {
    const id = response.selectedOptionIds[i];
    if (seen.has(id)) continue;
    seen.add(id);
    const matched = optionById.get(id);
    const fallbackLabel = response.selectedLabels[i] ?? id;
    selectedOptions.push({
      id,
      label: matched?.label ?? fallbackLabel,
    });
  }

  const customText =
    typeof response.customText === 'string' && response.customText.trim().length > 0
      ? clipText(response.customText, ASK_USER_CUSTOM_TEXT_MAX_CHARS)
      : null;

  const labels = selectedOptions.map((item) => item.label);
  let summary: string;
  if (labels.length > 0 && customText) {
    const preview = customText.length > 60 ? `${customText.slice(0, 59)}…` : customText;
    summary = `已选择：${labels.join('、')}；补充：${preview}`;
  } else if (labels.length > 0) {
    summary = `已选择：${labels.join('、')}`;
  } else if (customText) {
    const preview = customText.length > 80 ? `${customText.slice(0, 79)}…` : customText;
    summary = `用户补充：${preview}`;
  } else {
    summary = '用户已回复';
  }

  return JSON.stringify({
    ok: true,
    _summary: summary,
    answered: true,
    selected_options: selectedOptions,
    custom_text: customText,
  });
}

// ============================================================================
// Pure Testable Bridge: Pending Ask-User State / Promise Coordinator
// ============================================================================

export interface AskUserSubmitInput {
  selectedOptionIds?: readonly string[];
  customText?: string;
}

export interface PendingAskUserEntry {
  tabId: string;
  runId: string;
  request: AskUserRequest;
  submit: (input: AskUserSubmitInput) => boolean;
  cancel: () => boolean;
}

export interface PendingAskUserBridgeOptions {
  now?: () => number;
  onChange?: (snapshot: readonly PendingAskUserEntry[]) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface PendingAskUserBridge {
  createHandler(tabId: string): AskUserHandler;
  requestAnswer(
    tabId: string,
    request: AskUserRequest,
    signal?: AbortSignal
  ): Promise<AskUserResponse>;
  submit(requestId: string, input: AskUserSubmitInput): boolean;
  cancel(requestId: string): boolean;
  cancelTab(tabId: string): number;
  getPending(tabId?: string): PendingAskUserEntry | null;
  listPending(tabId?: string): PendingAskUserEntry[];
  pendingCount(tabId?: string): number;
  dispose(): void;
}

const MAX_SAFE_TIMER_MS = 2_147_483_647;

interface InternalPendingAskUser {
  entry: PendingAskUserEntry;
  submit: (input: AskUserSubmitInput) => boolean;
  cancel: () => boolean;
  expire: () => boolean;
}

/**
 * Pure, DOM-free state/Promise bridge coordinating `AskUserHandler` calls with
 * multi-tab UI clarification cards. Guarantees single-settlement idempotency,
 * input validation before settlement, AbortSignal cancellation, per-tab cleanup,
 * and automatic TTL expiration.
 */
export function createPendingAskUserBridge(
  options?: PendingAskUserBridgeOptions
): PendingAskUserBridge {
  const now = options?.now ?? (() => Date.now());
  const setTimer = options?.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = options?.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));
  const pending = new Map<string, InternalPendingAskUser>();

  const snapshot = (): PendingAskUserEntry[] =>
    Array.from(pending.values(), (item) => item.entry);

  const emitChange = () => {
    options?.onChange?.(snapshot());
  };

  const makeUnanswered = (
    request: AskUserRequest,
    cancelled: boolean,
    decidedAt: number
  ): AskUserResponse => ({
    requestId: request.requestId,
    answered: false,
    selectedOptionIds: [],
    selectedLabels: [],
    cancelled,
    decidedAt,
  });

  const requestAnswer = (
    tabId: string,
    request: AskUserRequest,
    signal?: AbortSignal
  ): Promise<AskUserResponse> => {
    const currentNow = now();
    if (signal?.aborted) {
      return Promise.resolve(makeUnanswered(request, true, currentNow));
    }
    if (!Number.isFinite(request.expiresAt) || request.expiresAt <= currentNow) {
      return Promise.resolve(makeUnanswered(request, false, currentNow));
    }

    // Safely cancel any colliding duplicate requestId before replacing.
    const existing = pending.get(request.requestId);
    if (existing) {
      existing.cancel();
    }

    return new Promise<AskUserResponse>((resolvePromise) => {
      let settled = false;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;

      const onAbort = () => {
        settle(makeUnanswered(request, true, now()));
      };

      const settle = (response: AskUserResponse): boolean => {
        if (settled) return false;
        settled = true;

        pending.delete(request.requestId);
        if (expiryTimer !== null) {
          clearTimer(expiryTimer);
          expiryTimer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }

        emitChange();
        resolvePromise(response);
        return true;
      };

      const optionById = new Map(request.options.map((opt) => [opt.id, opt]));

      const handleSubmit = (input: AskUserSubmitInput): boolean => {
        if (settled) return false;
        const decidedAt = now();
        if (!Number.isFinite(decidedAt) || decidedAt > request.expiresAt) {
          return settle(makeUnanswered(request, false, decidedAt));
        }

        const dedupedIds: string[] = [];
        const seen = new Set<string>();
        for (const id of input.selectedOptionIds ?? []) {
          if (!seen.has(id)) {
            seen.add(id);
            dedupedIds.push(id);
          }
        }

        const selectedLabels = dedupedIds.map((id) => optionById.get(id)?.label ?? id);
        const trimmedCustom =
          typeof input.customText === 'string' && input.customText.trim().length > 0
            ? clipText(input.customText, ASK_USER_CUSTOM_TEXT_MAX_CHARS)
            : undefined;

        const candidate: AskUserResponse = {
          requestId: request.requestId,
          answered: true,
          selectedOptionIds: dedupedIds,
          selectedLabels,
          ...(trimmedCustom !== undefined ? { customText: trimmedCustom } : {}),
          cancelled: false,
          decidedAt,
        };

        const validation = validateAskUserResponse(request, candidate, decidedAt);
        if (!validation.ok) {
          return false;
        }
        return settle(candidate);
      };

      const handleCancel = (): boolean => settle(makeUnanswered(request, true, now()));
      const handleExpire = (): boolean => settle(makeUnanswered(request, false, now()));

      const entry: PendingAskUserEntry = {
        tabId,
        runId: request.runId,
        request,
        submit: handleSubmit,
        cancel: handleCancel,
      };

      pending.set(request.requestId, {
        entry,
        submit: handleSubmit,
        cancel: handleCancel,
        expire: handleExpire,
      });

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const ttlMs = Math.min(MAX_SAFE_TIMER_MS, Math.max(0, request.expiresAt - currentNow));
      expiryTimer = setTimer(() => {
        handleExpire();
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

  const submit = (requestId: string, input: AskUserSubmitInput): boolean => {
    const item = pending.get(requestId);
    if (!item) return false;
    return item.submit(input);
  };

  const cancel = (requestId: string): boolean => {
    const item = pending.get(requestId);
    if (!item) return false;
    return item.cancel();
  };

  const cancelTab = (tabId: string): number => {
    const targets = Array.from(pending.values()).filter((item) => item.entry.tabId === tabId);
    let count = 0;
    for (const item of targets) {
      if (item.cancel()) count += 1;
    }
    return count;
  };

  const listPending = (tabId?: string): PendingAskUserEntry[] => {
    if (tabId === undefined) return snapshot();
    return snapshot().filter((entry) => entry.tabId === tabId);
  };

  const getPending = (tabId?: string): PendingAskUserEntry | null =>
    listPending(tabId)[0] ?? null;

  const pendingCount = (tabId?: string): number => listPending(tabId).length;

  const dispose = (): void => {
    for (const item of Array.from(pending.values())) {
      item.cancel();
    }
  };

  const createHandler = (tabId: string): AskUserHandler =>
    (request, signal) => requestAnswer(tabId, request, signal);

  return {
    createHandler,
    requestAnswer,
    submit,
    cancel,
    cancelTab,
    getPending,
    listPending,
    pendingCount,
    dispose,
  };
}
