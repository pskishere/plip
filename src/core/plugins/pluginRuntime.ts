import {
  isFeaturePluginManifest,
  isPrivateOrLocalHostname,
  matchUrlPattern,
  normalizeSourceError,
  type BookSourceAdapter,
  type DictionaryLookupRequest,
  type DictionaryLookupResult,
  type ExportNotesRequest,
  type ExportNotesResult,
  type HostRpcClient,
  type MediaSourceAdapter,
  type SourceBookItem,
  type SourceCapability,
  type SourcePluginManifest,
} from './sourceProtocol';
import type { PluginSandbox } from './sandboxRunner';
import type { PluginDiagnosticsStore } from './pluginDiagnostics';

export interface ManagedPluginRecord {
  manifest: SourcePluginManifest;
  hasBackup: boolean;
  enabled?: boolean;
  iconDataUrl?: string;
}

function isRecordEnabled(record: Pick<ManagedPluginRecord, 'enabled'>): boolean {
  return record.enabled !== false;
}

export type PluginHealthState = 'idle' | 'ready' | 'tripped';

export interface PluginRuntimeDependencies {
  listPlugins: () => Promise<ManagedPluginRecord[]>;
  readEntry: (pluginId: string) => Promise<string>;
  createRpc: (pluginId: string) => HostRpcClient;
  createSandbox: (
    entryCode: string,
    rpc: HostRpcClient,
    options?: { onCrash?: (error: Error) => void },
  ) => Promise<PluginSandbox>;
  maxConsecutiveFailures?: number;
  diagnostics?: PluginDiagnosticsStore;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Manages installed `.plipx` source plugins, lazy sandbox boot, URL matching,
 * failure circuit-breaking, and disposal under memory pressure or updates.
 */
export class PluginRuntimeManager {
  private readonly deps: PluginRuntimeDependencies;
  private readonly maxFailures: number;
  private installed: ManagedPluginRecord[] = [];
  private sandboxes = new Map<string, PluginSandbox>();
  private booting = new Map<string, Promise<PluginSandbox>>();
  private generations = new Map<string, number>();
  private globalGeneration = 0;
  private consecutiveFailures = new Map<string, number>();
  private tripped = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(deps: PluginRuntimeDependencies) {
    this.deps = deps;
    this.maxFailures = Math.max(1, deps.maxConsecutiveFailures ?? 3);
  }

  private getGeneration(pluginId: string): number {
    return this.generations.get(pluginId) ?? 0;
  }

  private bumpGeneration(pluginId: string): number {
    const next = this.getGeneration(pluginId) + 1;
    this.generations.set(pluginId, next);
    return next;
  }

  private isStaleGeneration(pluginId: string, pluginGen: number, globalGen: number): boolean {
    return this.getGeneration(pluginId) !== pluginGen || this.globalGeneration !== globalGen;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }

  async refresh(): Promise<ReadonlyArray<ManagedPluginRecord>> {
    const next = await this.deps.listPlugins();
    const prevVersions = new Map(this.installed.map((item) => [item.manifest.id, item.manifest.version]));
    const nextVersions = new Map(next.map((item) => [item.manifest.id, item.manifest.version]));
    const nextEnabled = new Map(next.map((item) => [item.manifest.id, isRecordEnabled(item)]));
    const activeIds = new Set([...this.sandboxes.keys(), ...this.booting.keys()]);
    for (const activeId of activeIds) {
      const nextVer = nextVersions.get(activeId);
      if (!nextVer || nextVer !== prevVersions.get(activeId) || nextEnabled.get(activeId) === false) {
        this.invalidate(activeId);
      }
    }
    this.installed = next;
    this.emit();
    return this.getInstalled();
  }

  getInstalled(): ReadonlyArray<ManagedPluginRecord> {
    return this.installed;
  }

  getEnabled(): ReadonlyArray<ManagedPluginRecord> {
    return this.installed.filter(isRecordEnabled);
  }

  getByCapability(capability: SourceCapability): ReadonlyArray<ManagedPluginRecord> {
    return this.installed.filter(
      (item) => isRecordEnabled(item) && item.manifest.capabilities.includes(capability),
    );
  }

  findMediaPluginForUrl(rawUrl: string): ManagedPluginRecord | null {
    for (const item of this.installed) {
      if (!isRecordEnabled(item)) continue;
      const caps = item.manifest.capabilities;
      if (!caps.includes('media-resolve') && !caps.includes('media-collection')) continue;
      const patterns = item.manifest.urlMatchPatterns ?? [];
      if (patterns.some((pattern) => matchUrlPattern(pattern, rawUrl))) {
        return item;
      }
    }
    return null;
  }

  getHealth(pluginId: string): PluginHealthState {
    if (this.tripped.has(pluginId)) return 'tripped';
    if (this.sandboxes.has(pluginId)) return 'ready';
    return 'idle';
  }

  getConsecutiveFailures(pluginId: string): number {
    return this.consecutiveFailures.get(pluginId) ?? 0;
  }

  getMaxFailures(): number {
    return this.maxFailures;
  }

  getExportedMethods(pluginId: string): string[] {
    const sandbox = this.sandboxes.get(pluginId);
    if (!sandbox?.methods) return [];
    return Array.from(sandbox.methods).sort();
  }

  getDiagnostics(): PluginDiagnosticsStore | null {
    return this.deps.diagnostics ?? null;
  }

  hasMethod(pluginId: string, method: string): boolean | undefined {
    const sandbox = this.sandboxes.get(pluginId);
    if (!sandbox) return undefined;
    if (typeof sandbox.hasMethod === 'function') return sandbox.hasMethod(method);
    if (sandbox.methods) return sandbox.methods.has(method);
    return undefined;
  }

  resetHealth(pluginId: string): void {
    const wasTripped = this.tripped.has(pluginId) || this.consecutiveFailures.has(pluginId);
    this.tripped.delete(pluginId);
    this.consecutiveFailures.delete(pluginId);
    if (wasTripped) {
      this.deps.diagnostics?.record({
        pluginId,
        category: 'lifecycle',
        level: 'info',
        message: 'Circuit breaker reset',
      });
    }
    this.emit();
  }

  invalidate(pluginId: string): void {
    const hadSandbox = this.sandboxes.has(pluginId) || this.booting.has(pluginId);
    this.bumpGeneration(pluginId);
    const sandbox = this.sandboxes.get(pluginId);
    if (sandbox) {
      this.sandboxes.delete(pluginId);
      sandbox.dispose();
    }
    this.booting.delete(pluginId);
    this.tripped.delete(pluginId);
    this.consecutiveFailures.delete(pluginId);
    if (hadSandbox) {
      this.deps.diagnostics?.record({
        pluginId,
        category: 'lifecycle',
        level: 'info',
        message: 'Sandbox disposed',
      });
    }
    this.emit();
  }

  disposeAll(): void {
    this.globalGeneration += 1;
    const allIds = new Set([
      ...this.sandboxes.keys(),
      ...this.booting.keys(),
      ...this.generations.keys(),
    ]);
    for (const id of allIds) {
      this.bumpGeneration(id);
    }
    for (const sandbox of this.sandboxes.values()) {
      sandbox.dispose();
    }
    this.sandboxes.clear();
    this.booting.clear();
    this.emit();
  }

  private async ensureSandbox(pluginId: string): Promise<PluginSandbox> {
    const installedRecord = this.installed.find((item) => item.manifest.id === pluginId);
    if (installedRecord && isFeaturePluginManifest(installedRecord.manifest)) {
      throw new Error('not_source_plugin');
    }
    if (installedRecord && !isRecordEnabled(installedRecord)) {
      throw new Error('plugin_disabled');
    }
    if (this.tripped.has(pluginId)) {
      throw new Error('plugin_tripped');
    }
    const existing = this.sandboxes.get(pluginId);
    if (existing) return existing;
    const inflight = this.booting.get(pluginId);
    if (inflight) return inflight;

    const bootGen = this.getGeneration(pluginId);
    const bootGlobalGen = this.globalGeneration;
    const bootStartedAt = nowMs();

    const boot = (async () => {
      const code = await this.deps.readEntry(pluginId);
      if (this.isStaleGeneration(pluginId, bootGen, bootGlobalGen)) {
        throw new Error('plugin_disposed');
      }
      const rpc = this.deps.createRpc(pluginId);
      let sandboxRef: PluginSandbox | null = null;
      let crashedBeforeCache = false;
      const sandbox = await this.deps.createSandbox(code, rpc, {
        onCrash: (crashError) => {
          crashedBeforeCache = true;
          this.deps.diagnostics?.record({
            pluginId,
            category: 'lifecycle',
            level: 'error',
            message: crashError?.message || 'Sandbox worker crashed',
            meta: { errorCode: 'plugin_crashed' },
          });
          if (sandboxRef && this.sandboxes.get(pluginId) === sandboxRef) {
            this.sandboxes.delete(pluginId);
            this.emit();
          }
        },
      });
      sandboxRef = sandbox;
      if (this.isStaleGeneration(pluginId, bootGen, bootGlobalGen)) {
        sandbox.dispose();
        throw new Error('plugin_disposed');
      }
      if (crashedBeforeCache) {
        sandbox.dispose();
        throw new Error('plugin_crashed');
      }
      this.sandboxes.set(pluginId, sandbox);
      const durationMs = Math.round(nowMs() - bootStartedAt);
      const methodCount = sandbox.methods?.size ?? 0;
      this.deps.diagnostics?.record({
        pluginId,
        category: 'lifecycle',
        level: 'info',
        message: `Sandbox ready (${methodCount} methods)`,
        meta: { durationMs },
      });
      this.emit();
      return sandbox;
    })();
    this.booting.set(pluginId, boot);
    try {
      return await boot;
    } catch (err) {
      if (!this.isStaleGeneration(pluginId, bootGen, bootGlobalGen)) {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.diagnostics?.record({
          pluginId,
          category: 'lifecycle',
          level: 'error',
          message: `Sandbox boot failed: ${msg}`,
          meta: {
            durationMs: Math.round(nowMs() - bootStartedAt),
            errorCode: normalizeSourceError(err),
          },
        });
        this.recordFailure(pluginId);
      }
      throw err;
    } finally {
      if (this.booting.get(pluginId) === boot) this.booting.delete(pluginId);
    }
  }

  private recordFailure(pluginId: string): void {
    const count = (this.consecutiveFailures.get(pluginId) ?? 0) + 1;
    this.consecutiveFailures.set(pluginId, count);
    if (count >= this.maxFailures) {
      this.tripped.add(pluginId);
      this.deps.diagnostics?.record({
        pluginId,
        category: 'lifecycle',
        level: 'error',
        message: `Circuit breaker tripped after ${count} consecutive failures`,
        meta: { errorCode: 'plugin_tripped' },
      });
      const sandbox = this.sandboxes.get(pluginId);
      if (sandbox) {
        this.sandboxes.delete(pluginId);
        sandbox.dispose();
      }
      this.emit();
    }
  }

  private recordSuccess(pluginId: string): void {
    if (this.consecutiveFailures.has(pluginId)) {
      this.consecutiveFailures.delete(pluginId);
    }
  }

  async callPlugin<T>(pluginId: string, method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    const sandbox = await this.ensureSandbox(pluginId);
    const callGen = this.getGeneration(pluginId);
    const callGlobalGen = this.globalGeneration;
    const startedAt = nowMs();
    try {
      const result = await sandbox.call<T>(method, params, timeoutMs);
      this.recordSuccess(pluginId);
      this.deps.diagnostics?.record({
        pluginId,
        category: 'call',
        level: 'info',
        message: `${method}() ok`,
        meta: { method, durationMs: Math.round(nowMs() - startedAt) },
      });
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const durationMs = Math.round(nowMs() - startedAt);
      const intentionallyInvalidated = this.isStaleGeneration(pluginId, callGen, callGlobalGen);
      this.deps.diagnostics?.record({
        pluginId,
        category: 'call',
        level: 'error',
        message: `${method}() failed: ${msg}`,
        meta: {
          method,
          durationMs,
          errorCode: msg === 'timeout' || msg === 'plugin_hung' || msg === 'plugin_crashed' || msg === 'method_not_found'
            ? msg
            : normalizeSourceError(error),
        },
      });
      if (msg === 'plugin_crashed' || (msg === 'plugin_disposed' && !intentionallyInvalidated)) {
        if (this.sandboxes.get(pluginId) === sandbox) {
          this.sandboxes.delete(pluginId);
          sandbox.dispose();
          this.emit();
        }
        if (!intentionallyInvalidated) {
          this.recordFailure(pluginId);
        }
      } else if (msg === 'timeout' && !intentionallyInvalidated) {
        this.recordFailure(pluginId);
      } else if (msg === 'plugin_hung') {
        // The sandbox killed a CPU-bound Worker after another call timed out; that call
        // already counted as a failure. Drop the dead sandbox so the next call reboots it.
        if (this.sandboxes.get(pluginId) === sandbox) {
          this.sandboxes.delete(pluginId);
          this.emit();
        }
      }
      throw error;
    }
  }

  searchBooks(pluginId: string, params: { query: string; page: number; site?: string }): ReturnType<BookSourceAdapter['search']> {
    return this.callPlugin(pluginId, 'search', params);
  }

  async resolveBookDownload(
    pluginId: string,
    params: { externalId: string; item: SourceBookItem; site?: string },
  ): ReturnType<BookSourceAdapter['resolveDownload']> {
    try {
      return await this.callPlugin(pluginId, 'resolveDownload', params);
    } catch (error) {
      return { ok: false, errorCode: normalizeSourceError(error) };
    }
  }

  async setPluginSite(pluginId: string, site: string): Promise<void> {
    try {
      await this.callPlugin(pluginId, 'setSite', site);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === 'method_not_found') return;
      throw error;
    }
  }

  resolveMedia(pluginId: string, url: string): ReturnType<MediaSourceAdapter['resolveMedia']> {
    return this.callPlugin(pluginId, 'resolveMedia', url);
  }

  resolveCollection(
    pluginId: string,
    url: string,
  ): ReturnType<NonNullable<MediaSourceAdapter['resolveCollection']>> {
    return this.callPlugin(pluginId, 'resolveCollection', url);
  }

  fetchCaptions(
    pluginId: string,
    trackId: string,
  ): ReturnType<NonNullable<MediaSourceAdapter['fetchCaptions']>> {
    return this.callPlugin(pluginId, 'fetchCaptions', { trackId });
  }

  listMediaSubscriptions(
    pluginId: string,
  ): ReturnType<NonNullable<MediaSourceAdapter['listSubscriptions']>> {
    return this.callPlugin(pluginId, 'listSubscriptions');
  }

  listMediaChannelPlaylists(
    pluginId: string,
    url: string,
  ): ReturnType<NonNullable<MediaSourceAdapter['listChannelPlaylists']>> {
    return this.callPlugin(pluginId, 'listChannelPlaylists', url);
  }

  loginPlugin(
    pluginId: string,
    form: Record<string, string>,
  ): ReturnType<NonNullable<BookSourceAdapter['login']>> {
    return this.callPlugin(pluginId, 'login', form);
  }

  logoutPlugin(pluginId: string): ReturnType<NonNullable<BookSourceAdapter['logout']>> {
    return this.callPlugin(pluginId, 'logout');
  }

  getPluginAccount(pluginId: string): ReturnType<NonNullable<BookSourceAdapter['account']>> {
    return this.callPlugin(pluginId, 'account');
  }

  async lookupDictionary(
    pluginId: string,
    params: DictionaryLookupRequest,
  ): Promise<DictionaryLookupResult | null> {
    const raw = await this.callPlugin<unknown>(pluginId, 'lookup', params, 10_000);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const meaningsRaw = Array.isArray(obj.meanings) ? obj.meanings : [];
    const meanings: DictionaryLookupResult['meanings'] = [];
    for (const item of meaningsRaw.slice(0, 6)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      const defsRaw = Array.isArray(m.definitions) ? m.definitions : [];
      const definitions: Array<{ definition: string; example?: string }> = [];
      for (const d of defsRaw.slice(0, 5)) {
        if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
        const defObj = d as Record<string, unknown>;
        const definition = typeof defObj.definition === 'string' ? defObj.definition.trim() : '';
        if (!definition) continue;
        const example = typeof defObj.example === 'string' ? defObj.example.trim() || undefined : undefined;
        definitions.push({ definition, ...(example ? { example } : {}) });
      }
      if (definitions.length === 0) continue;
      const partOfSpeech = typeof m.partOfSpeech === 'string' ? m.partOfSpeech.trim() || undefined : undefined;
      meanings.push({ ...(partOfSpeech ? { partOfSpeech } : {}), definitions });
    }
    const safePublicHttps = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined;
      try {
        const parsed = new URL(value.trim());
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
        if (isPrivateOrLocalHostname(parsed.hostname)) return undefined;
        return parsed.href;
      } catch {
        return undefined;
      }
    };
    const phonetic = typeof obj.phonetic === 'string' ? obj.phonetic.trim() || undefined : undefined;
    const audioUrl = safePublicHttps(obj.audioUrl);
    const sourceUrl = safePublicHttps(obj.sourceUrl);
    const attribution = typeof obj.attribution === 'string' ? obj.attribution.trim() || undefined : undefined;
    if (meanings.length === 0 && !phonetic) return null;
    return {
      ...(phonetic ? { phonetic } : {}),
      ...(audioUrl ? { audioUrl } : {}),
      meanings,
      ...(attribution ? { attribution } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
    };
  }

  async exportNotes(
    pluginId: string,
    params: ExportNotesRequest,
  ): Promise<ExportNotesResult> {
    try {
      const raw = await this.callPlugin<unknown>(pluginId, 'exportNotes', params, 25_000);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, errorCode: 'invalid_response' };
      }
      const obj = raw as Record<string, unknown>;
      const ok = Boolean(obj.ok);
      const message = typeof obj.message === 'string' ? obj.message.trim() || undefined : undefined;
      const safeUrl = (() => {
        if (typeof obj.url !== 'string') return undefined;
        try {
          const parsed = new URL(obj.url.trim());
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
          if (isPrivateOrLocalHostname(parsed.hostname)) return undefined;
          return parsed.href;
        } catch {
          return undefined;
        }
      })();
      if (ok) {
        return { ok: true, ...(message ? { message } : {}), ...(safeUrl ? { url: safeUrl } : {}) };
      }
      return {
        ok: false,
        errorCode: normalizeSourceError(obj.errorCode ?? message),
        ...(message ? { message } : {}),
      };
    } catch (error) {
      return { ok: false, errorCode: normalizeSourceError(error) };
    }
  }
}
