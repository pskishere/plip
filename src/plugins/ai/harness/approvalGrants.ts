/**
 * Session-scoped Tool Approval Grants for the Plip Reading Agent Harness.
 *
 * Inspired by WeKnora's `approval/grants.go`, this store allows a user to grant
 * time-bounded, session-scoped approval for a specific tool (optionally scoped
 * to a narrower resource key) while strictly preventing:
 * - Cross-session leakage (grants are isolated by `sessionId`)
 * - Risk escalation (`write-reversible` never covers `high-risk`; `forbidden` is never grantable)
 * - Wildcard high-risk escalation (`high-risk` grants only cover the exact same `toolName`)
 * - Persistent leakage of private contexts (strictly in-memory by default, zero disk writes)
 */

import type { ToolRiskLevel } from './toolPolicy.ts';

export const DEFAULT_SESSION_GRANT_TTL_MS = 30 * 60 * 1000;

export type GrantableToolRiskLevel = Exclude<ToolRiskLevel, 'forbidden'>;

export type GrantLapseReason = 'expired' | 'revoked' | 'risk_escalated' | 'not_found';

export interface SessionGrantRecord {
  grantId: string;
  sessionId: string;
  toolName: string;
  riskLevel: GrantableToolRiskLevel;
  scopeKey?: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number;
  useCount: number;
  revokedAt?: number;
}

export interface GrantForSessionParams {
  sessionId: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  scopeKey?: string;
  ttlMs?: number;
  now?: number;
}

export interface CheckGrantParams {
  sessionId: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  scopeKey?: string;
  now?: number;
}

export type GrantCheckResult =
  | { granted: true; grant: SessionGrantRecord }
  | { granted: false; lapse?: GrantLapseReason };

export interface ApprovalGrantStoreOptions {
  defaultTtlMs?: number;
  now?: () => number;
}

/**
 * Checks whether a granted risk tier covers a requested risk tier.
 *
 * Risk monotonicity rules:
 * - `read` covers `read`.
 * - `write-reversible` covers `read` and `write-reversible`, NEVER `high-risk` or `forbidden`.
 * - `high-risk` covers `read`, `write-reversible`, and `high-risk` (caller MUST enforce exact
 *   `toolName` equality — never wildcard across different high-risk tools), NEVER `forbidden`.
 * - `forbidden` is NEVER grantable and NEVER covered.
 */
export function riskCovers(
  grantedRisk: ToolRiskLevel,
  requestedRisk: ToolRiskLevel
): boolean {
  if (grantedRisk === 'forbidden' || requestedRisk === 'forbidden') {
    return false;
  }
  switch (grantedRisk) {
    case 'read':
      return requestedRisk === 'read';
    case 'write-reversible':
      return requestedRisk === 'read' || requestedRisk === 'write-reversible';
    case 'high-risk':
      return (
        requestedRisk === 'read' ||
        requestedRisk === 'write-reversible' ||
        requestedRisk === 'high-risk'
      );
    default:
      return false;
  }
}

let grantSeq = 0;

function generateGrantId(now: number): string {
  grantSeq += 1;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `grant_${globalThis.crypto.randomUUID()}`;
  }
  return `grant_${now.toString(36)}_${grantSeq.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeNonEmpty(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeScopeKey(value: string | undefined): string | undefined {
  const trimmed = normalizeNonEmpty(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

function isWildcardToolName(toolName: string): boolean {
  return toolName === '*' || toolName.includes('*');
}

function cloneGrant(grant: SessionGrantRecord): SessionGrantRecord {
  return { ...grant };
}

/**
 * Strictly in-memory, session-scoped approval grant store.
 *
 * Never persists grants to disk or storage APIs, ensuring zero leakage across
 * sessions, restarts, or Private Shelf / private contexts.
 */
export class ApprovalGrantStore {
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private readonly byId = new Map<string, SessionGrantRecord>();
  private readonly bySession = new Map<string, Map<string, SessionGrantRecord>>();

  constructor(options?: ApprovalGrantStoreOptions) {
    const ttl = options?.defaultTtlMs ?? DEFAULT_SESSION_GRANT_TTL_MS;
    this.defaultTtlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_SESSION_GRANT_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * Grants session-scoped approval for a specific tool.
   * Returns `null` for `forbidden` risk, wildcard high-risk tool names, or invalid parameters.
   */
  grantForSession(params: GrantForSessionParams): SessionGrantRecord | null {
    if (params.riskLevel === 'forbidden') {
      return null;
    }

    const sessionId = normalizeNonEmpty(params.sessionId);
    const toolName = normalizeNonEmpty(params.toolName);
    if (!sessionId || !toolName) {
      return null;
    }

    // High-risk grants must always target an exact tool name, never a wildcard.
    if (params.riskLevel === 'high-risk' && isWildcardToolName(toolName)) {
      return null;
    }

    const createdAt = params.now ?? this.now();
    const ttlMs = params.ttlMs ?? this.defaultTtlMs;
    if (!Number.isFinite(createdAt) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      return null;
    }

    const scopeKey = normalizeScopeKey(params.scopeKey);
    const sessionMap = this.getOrCreateSessionMap(sessionId);

    // Replace any prior grant with the exact same (sessionId, toolName, scopeKey)
    // so revoking the latest grant cleanly revokes access without leaving a shadow copy.
    for (const [existingId, existing] of sessionMap.entries()) {
      if (existing.toolName === toolName && existing.scopeKey === scopeKey) {
        sessionMap.delete(existingId);
        this.byId.delete(existingId);
      }
    }

    const record: SessionGrantRecord = {
      grantId: generateGrantId(createdAt),
      sessionId,
      toolName,
      riskLevel: params.riskLevel,
      ...(scopeKey !== undefined ? { scopeKey } : {}),
      createdAt,
      expiresAt: createdAt + ttlMs,
      lastUsedAt: createdAt,
      useCount: 0,
    };

    sessionMap.set(record.grantId, record);
    this.byId.set(record.grantId, record);
    return cloneGrant(record);
  }

  /**
   * Checks whether an active session grant covers the requested tool invocation.
   * On match, updates `lastUsedAt` and increments `useCount`.
   * Always enforces exact `sessionId` and exact `toolName` equality.
   */
  checkGrant(params: CheckGrantParams): GrantCheckResult {
    const sessionId = normalizeNonEmpty(params.sessionId);
    const toolName = normalizeNonEmpty(params.toolName);
    if (!sessionId || !toolName) {
      return { granted: false, lapse: 'not_found' };
    }

    const now = params.now ?? this.now();
    if (!Number.isFinite(now)) {
      return { granted: false, lapse: 'expired' };
    }

    const sessionMap = this.bySession.get(sessionId);
    if (!sessionMap || sessionMap.size === 0) {
      return { granted: false, lapse: 'not_found' };
    }

    const requestedScope = normalizeScopeKey(params.scopeKey);
    const exactScopeCandidates: SessionGrantRecord[] = [];
    const unscopedCandidates: SessionGrantRecord[] = [];

    for (const grant of sessionMap.values()) {
      // Exact toolName match only — never wildcard across different tools.
      if (grant.toolName !== toolName) continue;
      if (grant.scopeKey === requestedScope) {
        exactScopeCandidates.push(grant);
      } else if (requestedScope !== undefined && grant.scopeKey === undefined) {
        unscopedCandidates.push(grant);
      }
    }

    const candidates = [...exactScopeCandidates, ...unscopedCandidates];
    if (candidates.length === 0) {
      return { granted: false, lapse: 'not_found' };
    }

    const activeCandidates = candidates.filter(
      (grant) => grant.revokedAt === undefined && now <= grant.expiresAt
    );

    // 1. Check active candidates (exact-scope first, then unscoped session-wide).
    for (const grant of activeCandidates) {
      if (riskCovers(grant.riskLevel, params.riskLevel)) {
        grant.lastUsedAt = now;
        grant.useCount += 1;
        return { granted: true, grant: cloneGrant(grant) };
      }
    }

    // 2. An active grant exists for this tool/scope, but requested risk exceeds it (or is forbidden).
    if (activeCandidates.length > 0) {
      return { granted: false, lapse: 'risk_escalated' };
    }

    // 3. No active grant remains; report lapse from the most specific matching candidates.
    const primaryPool = exactScopeCandidates.length > 0 ? exactScopeCandidates : unscopedCandidates;
    if (primaryPool.some((grant) => grant.revokedAt === undefined && now > grant.expiresAt)) {
      return { granted: false, lapse: 'expired' };
    }
    if (primaryPool.some((grant) => grant.revokedAt !== undefined)) {
      return { granted: false, lapse: 'revoked' };
    }

    return { granted: false, lapse: 'not_found' };
  }

  /**
   * Revokes a single grant by `grantId`. Returns `true` if the grant existed and was not yet revoked.
   */
  revokeGrant(grantId: string, now?: number): boolean {
    const id = normalizeNonEmpty(grantId);
    if (!id) return false;
    const grant = this.byId.get(id);
    if (!grant || grant.revokedAt !== undefined) {
      return false;
    }
    const timestamp = now ?? this.now();
    grant.revokedAt = Number.isFinite(timestamp) ? timestamp : Date.now();
    return true;
  }

  /**
   * Revokes all unrevoked grants for `toolName` within `sessionId`.
   * Returns the number of grants newly revoked.
   */
  revokeToolInSession(sessionId: string, toolName: string, now?: number): number {
    const cleanSession = normalizeNonEmpty(sessionId);
    const cleanTool = normalizeNonEmpty(toolName);
    if (!cleanSession || !cleanTool) return 0;

    const sessionMap = this.bySession.get(cleanSession);
    if (!sessionMap || sessionMap.size === 0) return 0;

    const rawNow = now ?? this.now();
    const timestamp = Number.isFinite(rawNow) ? rawNow : Date.now();
    let count = 0;

    for (const grant of sessionMap.values()) {
      if (grant.toolName === cleanTool && grant.revokedAt === undefined) {
        grant.revokedAt = timestamp;
        count += 1;
      }
    }
    return count;
  }

  /**
   * Removes all grant records associated with `sessionId` from memory.
   */
  clearSession(sessionId: string): void {
    const cleanSession = normalizeNonEmpty(sessionId);
    if (!cleanSession) return;
    const sessionMap = this.bySession.get(cleanSession);
    if (!sessionMap) return;
    for (const grantId of sessionMap.keys()) {
      this.byId.delete(grantId);
    }
    this.bySession.delete(cleanSession);
  }

  /**
   * Lists all currently active (non-revoked, non-expired) grants for `sessionId`.
   */
  listActiveGrants(sessionId: string, now?: number): SessionGrantRecord[] {
    const cleanSession = normalizeNonEmpty(sessionId);
    if (!cleanSession) return [];

    const effectiveNow = now ?? this.now();
    if (!Number.isFinite(effectiveNow)) return [];

    const sessionMap = this.bySession.get(cleanSession);
    if (!sessionMap || sessionMap.size === 0) return [];

    const active: SessionGrantRecord[] = [];
    for (const grant of sessionMap.values()) {
      if (grant.revokedAt === undefined && effectiveNow <= grant.expiresAt) {
        active.push(cloneGrant(grant));
      }
    }
    return active;
  }

  private getOrCreateSessionMap(sessionId: string): Map<string, SessionGrantRecord> {
    let sessionMap = this.bySession.get(sessionId);
    if (!sessionMap) {
      sessionMap = new Map<string, SessionGrantRecord>();
      this.bySession.set(sessionId, sessionMap);
    }
    return sessionMap;
  }
}
