import {
  matchUrlPattern,
  normalizeSourceError,
  type BookSourceAdapter,
  type HostRpcClient,
  type MediaSourceAdapter,
  type SourceBookItem,
  type SourceCapability,
  type SourcePluginManifest,
} from './sourceProtocol';
import type { PluginSandbox } from './sandboxRunner';

export interface ManagedPluginRecord {
  manifest: SourcePluginManifest;
  hasBackup: boolean;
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
    const activeIds = new Set([...this.sandboxes.keys(), ...this.booting.keys()]);
    for (const activeId of activeIds) {
      const nextVer = nextVersions.get(activeId);
      if (!nextVer || nextVer !== prevVersions.get(activeId)) {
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

  getByCapability(capability: SourceCapability): ReadonlyArray<ManagedPluginRecord> {
    return this.installed.filter((item) => item.manifest.capabilities.includes(capability));
  }

  findMediaPluginForUrl(rawUrl: string): ManagedPluginRecord | null {
    for (const item of this.installed) {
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

  hasMethod(pluginId: string, method: string): boolean | undefined {
    const sandbox = this.sandboxes.get(pluginId);
    if (!sandbox) return undefined;
    if (typeof sandbox.hasMethod === 'function') return sandbox.hasMethod(method);
    if (sandbox.methods) return sandbox.methods.has(method);
    return undefined;
  }

  resetHealth(pluginId: string): void {
    this.tripped.delete(pluginId);
    this.consecutiveFailures.delete(pluginId);
    this.emit();
  }

  invalidate(pluginId: string): void {
    this.bumpGeneration(pluginId);
    const sandbox = this.sandboxes.get(pluginId);
    if (sandbox) {
      this.sandboxes.delete(pluginId);
      sandbox.dispose();
    }
    this.booting.delete(pluginId);
    this.tripped.delete(pluginId);
    this.consecutiveFailures.delete(pluginId);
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
    if (this.tripped.has(pluginId)) {
      throw new Error('plugin_tripped');
    }
    const existing = this.sandboxes.get(pluginId);
    if (existing) return existing;
    const inflight = this.booting.get(pluginId);
    if (inflight) return inflight;

    const bootGen = this.getGeneration(pluginId);
    const bootGlobalGen = this.globalGeneration;

    const boot = (async () => {
      const code = await this.deps.readEntry(pluginId);
      if (this.isStaleGeneration(pluginId, bootGen, bootGlobalGen)) {
        throw new Error('plugin_disposed');
      }
      const rpc = this.deps.createRpc(pluginId);
      let sandboxRef: PluginSandbox | null = null;
      let crashedBeforeCache = false;
      const sandbox = await this.deps.createSandbox(code, rpc, {
        onCrash: () => {
          crashedBeforeCache = true;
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
      this.emit();
      return sandbox;
    })();
    this.booting.set(pluginId, boot);
    try {
      return await boot;
    } catch (err) {
      if (!this.isStaleGeneration(pluginId, bootGen, bootGlobalGen)) {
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
    try {
      const result = await sandbox.call<T>(method, params, timeoutMs);
      this.recordSuccess(pluginId);
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const intentionallyInvalidated = this.isStaleGeneration(pluginId, callGen, callGlobalGen);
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

  searchBooks(pluginId: string, params: { query: string; page: number }): ReturnType<BookSourceAdapter['search']> {
    return this.callPlugin(pluginId, 'search', params);
  }

  async resolveBookDownload(
    pluginId: string,
    params: { externalId: string; item: SourceBookItem },
  ): ReturnType<BookSourceAdapter['resolveDownload']> {
    try {
      return await this.callPlugin(pluginId, 'resolveDownload', params);
    } catch (error) {
      return { ok: false, errorCode: normalizeSourceError(error) };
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
}
