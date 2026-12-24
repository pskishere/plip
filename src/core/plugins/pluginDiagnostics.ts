import type { PluginHealthState } from './pluginRuntime';

export type PluginDiagnosticCategory = 'log' | 'call' | 'http' | 'lifecycle';
export type PluginDiagnosticLevel = 'info' | 'warn' | 'error';

export interface PluginDiagnosticMeta {
  method?: string;
  httpMethod?: string;
  host?: string;
  status?: number;
  durationMs?: number;
  errorCode?: string;
}

export interface PluginDiagnosticEntry {
  readonly id: number;
  readonly pluginId: string;
  readonly timestamp: number;
  readonly category: PluginDiagnosticCategory;
  readonly level: PluginDiagnosticLevel;
  readonly message: string;
  readonly meta?: Readonly<PluginDiagnosticMeta>;
}

export interface PluginDiagnosticRecordInput {
  pluginId: string;
  category: PluginDiagnosticCategory;
  level: PluginDiagnosticLevel;
  message: string;
  timestamp?: number;
  meta?: PluginDiagnosticMeta;
}

export interface PluginDiagnosticSummary {
  total: number;
  errors: number;
  warnings: number;
  calls: number;
  httpRequests: number;
  avgCallMs: number | null;
}

export interface PluginDiagnosticReportInput {
  pluginId: string;
  pluginName: string;
  version: string;
  kind: 'source' | 'feature';
  enabled: boolean;
  health?: PluginHealthState;
  consecutiveFailures?: number;
  maxFailures?: number;
  exportedMethods?: ReadonlyArray<string>;
  featureError?: string;
  entries: ReadonlyArray<PluginDiagnosticEntry>;
  generatedAt?: number;
}

const DEFAULT_MAX_ENTRIES = 200;
const MAX_MESSAGE_CHARS = 500;

const AUTH_SCHEME_SECRET_RE = /\b(Bearer|Basic|SAPISIDHASH|Token)\s+([^\s,;'"`]+)/gi;
const KEY_VALUE_SECRET_RE =
  /\b(authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|sessdata|sapisid|__secure-[a-z0-9_-]+)\s*([:=])\s*([^\s;,&"'`]+)/gi;
const QUERY_SECRET_RE =
  /([?&](?:token|key|api_key|apikey|secret|password|auth|sig|signature|cookie|sessdata)=)([^&#\s]+)/gi;

/**
 * Strip control characters, redact accidental credentials/tokens, and bound length so
 * diagnostics output stays safe to render and copy into bug reports.
 */
export function sanitizeDiagnosticMessage(raw: unknown, maxLen = MAX_MESSAGE_CHARS): string {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  const singleLine = text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const redacted = singleLine
    .replace(AUTH_SCHEME_SECRET_RE, '$1 [REDACTED]')
    .replace(KEY_VALUE_SECRET_RE, '$1$2[REDACTED]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]');
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(1, maxLen - 1))}…`;
}

/** Extract only the lowercase hostname from a URL (never paths, queries, or credentials). */
export function extractDiagnosticHost(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.hostname ? parsed.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeMeta(meta?: PluginDiagnosticMeta): Readonly<PluginDiagnosticMeta> | undefined {
  if (!meta) return undefined;
  const clean: PluginDiagnosticMeta = {};
  if (typeof meta.method === 'string' && meta.method.trim()) {
    clean.method = meta.method.trim().slice(0, 64);
  }
  if (typeof meta.httpMethod === 'string' && meta.httpMethod.trim()) {
    clean.httpMethod = meta.httpMethod.trim().toUpperCase().slice(0, 12);
  }
  if (typeof meta.host === 'string' && meta.host.trim()) {
    clean.host = meta.host.trim().toLowerCase().slice(0, 128);
  }
  if (typeof meta.status === 'number' && Number.isFinite(meta.status)) {
    clean.status = Math.trunc(meta.status);
  }
  if (typeof meta.durationMs === 'number' && Number.isFinite(meta.durationMs) && meta.durationMs >= 0) {
    clean.durationMs = Math.round(meta.durationMs);
  }
  if (typeof meta.errorCode === 'string' && meta.errorCode.trim()) {
    clean.errorCode = sanitizeDiagnosticMessage(meta.errorCode, 96);
  }
  return Object.keys(clean).length > 0 ? Object.freeze(clean) : undefined;
}

/**
 * In-memory bounded per-plugin diagnostics ring buffer covering `host.log`, sandbox
 * method calls, sanitized HTTP metadata, and lifecycle/circuit-breaker events.
 */
export class PluginDiagnosticsStore {
  private readonly maxEntriesPerPlugin: number;
  private readonly buffers = new Map<string, PluginDiagnosticEntry[]>();
  private readonly listeners = new Set<() => void>();
  private readonly pluginListeners = new Map<string, Set<() => void>>();
  private nextId = 1;

  constructor(options?: { maxEntriesPerPlugin?: number }) {
    this.maxEntriesPerPlugin = Math.max(1, options?.maxEntriesPerPlugin ?? DEFAULT_MAX_ENTRIES);
  }

  private emit(pluginId?: string): void {
    for (const listener of this.listeners) listener();
    if (pluginId) {
      const scoped = this.pluginListeners.get(pluginId);
      if (scoped) {
        for (const listener of scoped) listener();
      }
    } else {
      for (const scoped of this.pluginListeners.values()) {
        for (const listener of scoped) listener();
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribePlugin(pluginId: string, listener: () => void): () => void {
    let set = this.pluginListeners.get(pluginId);
    if (!set) {
      set = new Set();
      this.pluginListeners.set(pluginId, set);
    }
    set.add(listener);
    return () => {
      const current = this.pluginListeners.get(pluginId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.pluginListeners.delete(pluginId);
    };
  }

  record(input: PluginDiagnosticRecordInput): PluginDiagnosticEntry {
    const entry: PluginDiagnosticEntry = Object.freeze({
      id: this.nextId++,
      pluginId: input.pluginId,
      timestamp: typeof input.timestamp === 'number' ? input.timestamp : Date.now(),
      category: input.category,
      level: input.level,
      message: sanitizeDiagnosticMessage(input.message),
      ...(input.meta ? { meta: sanitizeMeta(input.meta) } : {}),
    });
    let list = this.buffers.get(input.pluginId);
    if (!list) {
      list = [];
      this.buffers.set(input.pluginId, list);
    }
    list.push(entry);
    if (list.length > this.maxEntriesPerPlugin) {
      list.splice(0, list.length - this.maxEntriesPerPlugin);
    }
    this.emit(input.pluginId);
    return entry;
  }

  getEntries(
    pluginId: string,
    filter?: {
      category?: PluginDiagnosticCategory | 'all';
      level?: PluginDiagnosticLevel | 'all';
    },
  ): PluginDiagnosticEntry[] {
    const list = this.buffers.get(pluginId);
    if (!list || list.length === 0) return [];
    const cat = filter?.category ?? 'all';
    const lvl = filter?.level ?? 'all';
    if (cat === 'all' && lvl === 'all') return list.slice();
    return list.filter(
      (item) => (cat === 'all' || item.category === cat) && (lvl === 'all' || item.level === lvl),
    );
  }

  getSummary(pluginId: string): PluginDiagnosticSummary {
    const list = this.buffers.get(pluginId);
    if (!list || list.length === 0) {
      return { total: 0, errors: 0, warnings: 0, calls: 0, httpRequests: 0, avgCallMs: null };
    }
    let errors = 0;
    let warnings = 0;
    let calls = 0;
    let httpRequests = 0;
    let callMsSum = 0;
    let callMsCount = 0;
    for (const item of list) {
      if (item.level === 'error') errors += 1;
      else if (item.level === 'warn') warnings += 1;
      if (item.category === 'call') {
        calls += 1;
        if (typeof item.meta?.durationMs === 'number') {
          callMsSum += item.meta.durationMs;
          callMsCount += 1;
        }
      } else if (item.category === 'http') {
        httpRequests += 1;
      }
    }
    return {
      total: list.length,
      errors,
      warnings,
      calls,
      httpRequests,
      avgCallMs: callMsCount > 0 ? Math.round(callMsSum / callMsCount) : null,
    };
  }

  clear(pluginId: string): void {
    if (!this.buffers.has(pluginId)) return;
    this.buffers.delete(pluginId);
    this.emit(pluginId);
  }

  clearAll(): void {
    if (this.buffers.size === 0) return;
    this.buffers.clear();
    this.emit();
  }
}

function formatEntryMeta(meta?: Readonly<PluginDiagnosticMeta>): string {
  if (!meta) return '';
  const parts: string[] = [];
  if (meta.method) parts.push(`method=${meta.method}`);
  if (meta.httpMethod) parts.push(meta.httpMethod);
  if (meta.host) parts.push(`host=${meta.host}`);
  if (typeof meta.status === 'number') parts.push(`status=${meta.status}`);
  if (typeof meta.durationMs === 'number') parts.push(`${meta.durationMs}ms`);
  if (meta.errorCode) parts.push(`code=${meta.errorCode}`);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/** Format a self-contained, secret-free plain-text diagnostics report for copy/sharing. */
export function formatPluginDiagnosticsReport(input: PluginDiagnosticReportInput): string {
  const generatedIso = new Date(input.generatedAt ?? Date.now()).toISOString();
  const lines: string[] = [
    `Plip Plugin Diagnostics Report`,
    `Generated: ${generatedIso}`,
    `Plugin: ${input.pluginName} (${input.pluginId}) v${input.version}`,
    `Kind: ${input.kind} | Enabled: ${input.enabled ? 'yes' : 'no'}`,
  ];
  if (input.kind === 'source') {
    const failures = input.consecutiveFailures ?? 0;
    const maxFailures = input.maxFailures ?? 3;
    lines.push(
      `Sandbox Health: ${input.health ?? 'idle'} | Consecutive Failures: ${failures}/${maxFailures}`,
    );
    const methods = input.exportedMethods?.length ? input.exportedMethods.join(', ') : '(not booted)';
    lines.push(`Exported Methods: ${methods}`);
  }
  if (input.featureError) {
    lines.push(`Load Error: ${sanitizeDiagnosticMessage(input.featureError)}`);
  }
  lines.push('', `Events (${input.entries.length}):`);
  if (input.entries.length === 0) {
    lines.push('  (no diagnostic events recorded)');
  } else {
    for (const entry of input.entries) {
      const ts = new Date(entry.timestamp).toISOString();
      const lvl = entry.level.toUpperCase().padEnd(5, ' ');
      const cat = entry.category.toUpperCase().padEnd(9, ' ');
      lines.push(`  [${ts}] [${lvl}] [${cat}] ${entry.message}${formatEntryMeta(entry.meta)}`);
    }
  }
  return lines.join('\n');
}
