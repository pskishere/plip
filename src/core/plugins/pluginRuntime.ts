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
  createSandbox: (entryCode: string, rpc: HostRpcClient) => Promise<PluginSandbox>;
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
  private consecutiveFailures = new Map<string, number>();
  private tripped = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(deps: PluginRuntimeDependencies) {
    this.deps = deps;
    this.maxFailures = Math.max(1, deps.maxConsecutiveFailures ?? 3);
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
    for (const activeId of [...this.sandboxes.keys()]) {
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
      if (!item.manifest.capabilities.includes('media-resolve')) continue;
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

  resetHealth(pluginId: string): void {
    this.tripped.delete(pluginId);
    this.consecutiveFailures.delete(pluginId);
    this.emit();
  }

  invalidate(pluginId: string): void {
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

    const boot = (async () => {
      const code = await this.deps.readEntry(pluginId);
      const rpc = this.deps.createRpc(pluginId);
      const sandbox = await this.deps.createSandbox(code, rpc);
      this.sandboxes.set(pluginId, sandbox);
      this.emit();
      return sandbox;
    })();
    this.booting.set(pluginId, boot);
    try {
      return await boot;
    } catch (err) {
      this.recordFailure(pluginId);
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
    try {
      const result = await sandbox.call<T>(method, params, timeoutMs);
      this.recordSuccess(pluginId);
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === 'timeout' || msg === 'plugin_crashed' || msg === 'plugin_disposed') {
        this.recordFailure(pluginId);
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
