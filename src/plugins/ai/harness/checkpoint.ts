/**
 * Local Resumable Agent Checkpoint Store for the Plip Reading Agent Harness.
 *
 * Persists run lifecycle transitions, applied steers, evidence IDs, and
 * idempotent write keys (`executedWriteKeys`) so interrupted runs can resume
 * cleanly without replaying side effects.
 *
 * Security invariant: when `isPrivateContext === true`, sensitive fields
 * (`userPrompt`, `appliedSteers`, `evidenceIds`) are stripped before storage so
 * private book data never lands in persistent checkpoint storage.
 */

import type { HarnessFinishReason } from './types.ts';

export const CHECKPOINT_POLICY_VERSION = 1 as const;

export type AgentRunStatus =
  | 'ready'
  | 'running'
  | 'waiting_approval'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface AgentCheckpointRecord {
  runId: string;
  policyVersion: 1;
  status: AgentRunStatus;
  scopeBookId?: string;
  isPrivateContext: boolean;
  /** Redacted/omitted when `isPrivateContext === true`. */
  userPrompt?: string;
  round: number;
  appliedSteers: string[];
  evidenceIds: string[];
  executedWriteKeys: string[];
  finishReason?: HarnessFinishReason;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CheckpointStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, val: string): void;
  removeItem(key: string): void;
}

interface IndexEntry {
  runId: string;
  updatedAt: number;
}

const DEFAULT_KEY_PREFIX = 'plip:agent:checkpoint:';
const INDEX_SUFFIX = '__index__';

const RESUMABLE_STATUSES = new Set<AgentRunStatus>([
  'ready',
  'running',
  'waiting_approval',
  'paused',
  'verifying',
  'failed',
]);

/**
 * In-memory storage adapter for tests, ephemeral sessions, or non-browser runtimes.
 */
export function createMemoryCheckpointAdapter(): CheckpointStorageAdapter {
  const store = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    setItem(key: string, val: string): void {
      store.set(key, val);
    },
    removeItem(key: string): void {
      store.delete(key);
    },
  };
}

/**
 * `localStorage`-backed storage adapter with safe fallback if `localStorage` is
 * unavailable or throws quota/security exceptions.
 */
export function createLocalStorageCheckpointAdapter(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
): CheckpointStorageAdapter {
  const resolveStorage = (): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null => {
    if (storage) return storage;
    try {
      if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
        return globalThis.localStorage;
      }
    } catch {
      // Blocked storage access in restricted environments.
    }
    return null;
  };

  const fallback = createMemoryCheckpointAdapter();

  return {
    getItem(key: string): string | null {
      const target = resolveStorage();
      if (!target) return fallback.getItem(key);
      try {
        return target.getItem(key);
      } catch {
        return fallback.getItem(key);
      }
    },
    setItem(key: string, val: string): void {
      const target = resolveStorage();
      if (!target) {
        fallback.setItem(key, val);
        return;
      }
      try {
        target.setItem(key, val);
      } catch {
        fallback.setItem(key, val);
      }
    },
    removeItem(key: string): void {
      const target = resolveStorage();
      if (!target) {
        fallback.removeItem(key);
        return;
      }
      try {
        target.removeItem(key);
      } catch {
        fallback.removeItem(key);
      }
    },
  };
}

function sanitizeRecordForStorage(record: AgentCheckpointRecord): AgentCheckpointRecord {
  const dedupedWriteKeys = Array.from(new Set(record.executedWriteKeys));
  if (record.isPrivateContext) {
    // Private-context security invariant: never persist prompt, steers, or evidence IDs.
    const sanitized: AgentCheckpointRecord = {
      runId: record.runId,
      policyVersion: CHECKPOINT_POLICY_VERSION,
      status: record.status,
      ...(record.scopeBookId !== undefined ? { scopeBookId: record.scopeBookId } : {}),
      isPrivateContext: true,
      round: record.round,
      appliedSteers: [],
      evidenceIds: [],
      executedWriteKeys: dedupedWriteKeys,
      ...(record.finishReason !== undefined ? { finishReason: record.finishReason } : {}),
      ...(record.errorMessage !== undefined ? { errorMessage: record.errorMessage } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
    return sanitized;
  }

  return {
    ...record,
    policyVersion: CHECKPOINT_POLICY_VERSION,
    isPrivateContext: false,
    appliedSteers: [...record.appliedSteers],
    evidenceIds: [...record.evidenceIds],
    executedWriteKeys: dedupedWriteKeys,
  };
}

function isValidCheckpointRecord(value: unknown): value is AgentCheckpointRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Partial<AgentCheckpointRecord>;
  return (
    typeof r.runId === 'string' &&
    r.runId.length > 0 &&
    r.policyVersion === CHECKPOINT_POLICY_VERSION &&
    typeof r.status === 'string' &&
    typeof r.isPrivateContext === 'boolean' &&
    typeof r.round === 'number' &&
    Array.isArray(r.appliedSteers) &&
    Array.isArray(r.evidenceIds) &&
    Array.isArray(r.executedWriteKeys) &&
    typeof r.createdAt === 'number' &&
    typeof r.updatedAt === 'number'
  );
}

export class AgentCheckpointStore {
  private readonly adapter: CheckpointStorageAdapter;
  private readonly keyPrefix: string;

  constructor(
    adapter: CheckpointStorageAdapter = createMemoryCheckpointAdapter(),
    options?: { keyPrefix?: string }
  ) {
    this.adapter = adapter;
    this.keyPrefix = options?.keyPrefix ?? DEFAULT_KEY_PREFIX;
  }

  private recordKey(runId: string): string {
    return `${this.keyPrefix}${runId}`;
  }

  private indexKey(): string {
    return `${this.keyPrefix}${INDEX_SUFFIX}`;
  }

  private readIndex(): IndexEntry[] {
    const raw = this.adapter.getItem(this.indexKey());
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is IndexEntry =>
          Boolean(entry) &&
          typeof entry === 'object' &&
          typeof (entry as IndexEntry).runId === 'string' &&
          typeof (entry as IndexEntry).updatedAt === 'number'
      );
    } catch {
      return [];
    }
  }

  private writeIndex(entries: IndexEntry[]): void {
    const deduped = new Map<string, IndexEntry>();
    for (const entry of entries) {
      const prev = deduped.get(entry.runId);
      if (!prev || entry.updatedAt >= prev.updatedAt) {
        deduped.set(entry.runId, entry);
      }
    }
    const sorted = Array.from(deduped.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    this.adapter.setItem(this.indexKey(), JSON.stringify(sorted));
  }

  save(record: AgentCheckpointRecord): AgentCheckpointRecord {
    const sanitized = sanitizeRecordForStorage(record);
    this.adapter.setItem(this.recordKey(sanitized.runId), JSON.stringify(sanitized));
    const index = this.readIndex().filter((e) => e.runId !== sanitized.runId);
    index.push({ runId: sanitized.runId, updatedAt: sanitized.updatedAt });
    this.writeIndex(index);
    return sanitized;
  }

  load(runId: string): AgentCheckpointRecord | null {
    const raw = this.adapter.getItem(this.recordKey(runId));
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isValidCheckpointRecord(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  listRecent(limit = 20): AgentCheckpointRecord[] {
    if (limit <= 0) return [];
    const index = this.readIndex();
    const records: AgentCheckpointRecord[] = [];
    for (const entry of index) {
      const loaded = this.load(entry.runId);
      if (loaded) {
        records.push(loaded);
      }
    }
    records.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    return records.slice(0, limit);
  }

  delete(runId: string): void {
    this.adapter.removeItem(this.recordKey(runId));
    const nextIndex = this.readIndex().filter((e) => e.runId !== runId);
    this.writeIndex(nextIndex);
  }

  prune(maxEntries: number, maxAgeMs: number, now = Date.now()): number {
    const index = this.readIndex();
    const records: AgentCheckpointRecord[] = [];
    let prunedCount = 0;

    for (const entry of index) {
      const loaded = this.load(entry.runId);
      if (!loaded) {
        this.adapter.removeItem(this.recordKey(entry.runId));
        prunedCount += 1;
        continue;
      }
      const age = now - loaded.updatedAt;
      if (maxAgeMs >= 0 && age > maxAgeMs) {
        this.adapter.removeItem(this.recordKey(loaded.runId));
        prunedCount += 1;
        continue;
      }
      records.push(loaded);
    }

    records.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    const safeMax = Math.max(0, maxEntries);
    const kept = records.slice(0, safeMax);
    const dropped = records.slice(safeMax);
    for (const record of dropped) {
      this.adapter.removeItem(this.recordKey(record.runId));
      prunedCount += 1;
    }

    this.writeIndex(kept.map((r) => ({ runId: r.runId, updatedAt: r.updatedAt })));
    return prunedCount;
  }

  canResume(
    record: AgentCheckpointRecord | null | undefined,
    options?: { maxAgeMs?: number; now?: number }
  ): boolean {
    if (!record) return false;
    if (!record.runId || record.policyVersion !== CHECKPOINT_POLICY_VERSION) return false;
    if (!RESUMABLE_STATUSES.has(record.status)) return false;
    if (options?.maxAgeMs !== undefined) {
      const now = options.now ?? Date.now();
      if (now - record.updatedAt > options.maxAgeMs) return false;
    }
    return true;
  }
}
