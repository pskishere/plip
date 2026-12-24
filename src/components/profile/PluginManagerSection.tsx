import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translate, useLocale, type Message } from '../../lib/i18n';
import type { BuiltinPluginPrefs } from '../../core/plugins/builtinPlugins';
import {
  compareSemver,
  derivePluginSourceLabel,
  resolvePluginSourceInput,
  resolveRegistryEntryText,
  type PluginRegistryEntry,
  type PluginRegistryIndex,
  type SavedPluginSource,
} from '../../core/plugins/pluginRegistry';
import {
  diffPluginPermissions,
  resolvePluginDisplayName,
  type SourcePlatform,
} from '../../core/plugins/sourceProtocol';
import { BUILTIN_PLUGINS } from '../../plugins/builtin';
import { isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import {
  commitStagedPlugin,
  DEV_WORKSPACE_SOURCE_URL,
  discardStagedPlugin,
  fetchDevWorkspaceRegistry,
  fetchPluginRegistry,
  getNativePluginRuntime,
  loadSavedPluginSources,
  resetDefaultPluginSources,
  rollbackPlugin,
  saveSavedPluginSources,
  stageDevWorkspacePackage,
  stagePluginArchive,
  stagePluginUrl,
  uninstallPlugin,
  type InstalledPluginInfo,
  type StagedPluginPreview,
} from '../../lib/native/pluginHost';
import { MotionPresence } from '../common/MotionPresence';
import {
  BookOpen,
  Check,
  Download,
  Grid2x2,
  Layers,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  UserRound,
} from '../icons/IconfontIcons';
import { ExternalBookSourceDrawer, type ExternalBookImportMeta } from './ExternalBookSourceDrawer';
import { ExternalMediaSourceDrawer } from './ExternalMediaSourceDrawer';
import { PluginAuthDrawer } from './PluginAuthDrawer';
import { SettingsModule } from './SettingsModule';

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;

type MarketplaceTab = 'market' | 'installed' | 'sources';
type MarketplaceCategory = 'all' | 'feature' | 'book' | 'media';

interface MarketplaceSourceEntry {
  entry: PluginRegistryEntry;
  sourceUrl: string;
  sourceName: string;
  isDevWorkspace: boolean;
}

const CAPABILITY_LABELS: Record<string, Message> = {
  'book-search': '书源搜索',
  'book-download': '书籍下载',
  'media-resolve': '媒体解析',
  'media-collection': '合集订阅',
  'media-subtitles': '字幕',
  'notes-center': '笔记中心',
  'reader-drawer': '阅读抽屉',
  'agent-tools': 'AI 笔记工具',
  'ai-assistant': 'AI 对话',
  'rag-knowledge': '知识库',
};

function formatCapabilityLabel(cap: string): string {
  const key = CAPABILITY_LABELS[cap];
  return key ? translate(key) : cap;
}

function formatPluginInstallError(err: unknown): string {
  const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
  if (code === 'app_version_too_old') return translate('该插件需要更新版 Plip 才能安装。');
  if (code === 'unsupported_platform') return translate('该插件不支持当前平台。');
  if (code === 'sha256_mismatch') return translate('插件包 SHA-256 校验未通过，文件可能已损坏或被篡改。');
  if (code === 'plugin_forbidden_syntax') return translate('插件脚本包含被沙箱禁止的语法（如动态 import），已拒绝安装。');
  if (code === 'invalid_url') return translate('插件链接必须是公开 HTTPS 地址。');
  if (code === 'download_failed') return translate('下载插件包失败，请检查链接或稍后重试。');
  if (code === 'network') return translate('网络连接失败，请检查网络后重试。');
  if (code === 'timeout') return translate('下载或校验超时，请重试。');
  if (code === 'invalid_plugin_archive_size' || code === 'plugin_archive_too_large') {
    return translate('插件包体积超出限制。');
  }
  if (
    code === 'invalid_plugin_archive'
    || code === 'invalid_plugin_archive_entries'
    || code === 'invalid_plugin_path'
    || code === 'duplicate_plugin_path'
  ) {
    return translate('插件包格式无效或已损坏。');
  }
  if (
    code === 'missing_plugin_manifest'
    || code === 'invalid_plugin_manifest'
    || code === 'missing_plugin_entry'
    || code === 'invalid_plugin_entry'
  ) {
    return translate('插件清单或入口脚本无效。');
  }
  return code
    ? translate('插件安装失败：{code}', { code })
    : translate('插件安装失败，请检查插件包格式。');
}

function entryMatchesCategory(entry: PluginRegistryEntry, category: MarketplaceCategory): boolean {
  if (category === 'all') return true;
  if (category === 'feature') return false;
  if (category === 'book') {
    return entry.capabilities.includes('book-search') || entry.capabilities.includes('book-download');
  }
  return (
    entry.capabilities.includes('media-resolve')
    || entry.capabilities.includes('media-collection')
    || entry.capabilities.includes('media-subtitles')
  );
}

function devPackageFileName(entry: PluginRegistryEntry): string {
  try {
    const pathname = new URL(entry.downloadUrl).pathname;
    const raw = pathname.split('/').pop() ?? '';
    const decoded = decodeURIComponent(raw);
    if (decoded.endsWith('.plipx') && !decoded.includes('/') && !decoded.includes('\\')) {
      return decoded;
    }
  } catch {
    // fall back to canonical `<id>-<version>.plipx`
  }
  return `${entry.id}-${entry.version}.plipx`;
}

export function PluginManagerSection({
  builtinPrefs,
  onUpdateBuiltinPlugins,
  onImportExternalBook,
  onImportExternalMediaUrl,
}: {
  builtinPrefs: BuiltinPluginPrefs;
  onUpdateBuiltinPlugins: (patch: Partial<BuiltinPluginPrefs>) => void;
  onImportExternalBook?: (file: File, meta?: ExternalBookImportMeta) => Promise<void>;
  onImportExternalMediaUrl?: (url: string, openAfterImport?: boolean) => Promise<unknown>;
}) {
  const locale = useLocale();
  const inputRef = useRef<HTMLInputElement>(null);
  const [activeTab, setActiveTab] = useState<MarketplaceTab>('market');
  const [category, setCategory] = useState<MarketplaceCategory>('all');
  const [query, setQuery] = useState('');
  const [plugins, setPlugins] = useState<InstalledPluginInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearAuthOnUninstall, setClearAuthOnUninstall] = useState(false);
  const [installUrl, setInstallUrl] = useState('');
  const [expectedSha256, setExpectedSha256] = useState('');
  const [staged, setStaged] = useState<StagedPluginPreview | null>(null);
  const [searchPlugin, setSearchPlugin] = useState<InstalledPluginInfo | null>(null);
  const [mediaPlugin, setMediaPlugin] = useState<InstalledPluginInfo | null>(null);
  const [authPlugin, setAuthPlugin] = useState<InstalledPluginInfo | null>(null);
  const [sources, setSources] = useState<SavedPluginSource[]>(() => loadSavedPluginSources());
  const [sourceUrlInput, setSourceUrlInput] = useState('');
  const [sourceFeeds, setSourceFeeds] = useState<
    Record<string, { loading: boolean; index?: PluginRegistryIndex; error?: string }>
  >({});
  const [devFeed, setDevFeed] = useState<{ loading: boolean; index?: PluginRegistryIndex }>({
    loading: Boolean(import.meta.env.DEV),
  });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [healthTick, setHealthTick] = useState(0);
  const [authVersion, setAuthVersion] = useState(0);
  const stagedIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const currentPlatform: SourcePlatform = isIosRuntime()
    ? 'ios'
    : isAndroidRuntime()
      ? 'android'
      : 'desktop';

  const updateStaged = useCallback((next: StagedPluginPreview | null) => {
    stagedIdRef.current = next?.stageId ?? null;
    setStaged(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pendingStageId = stagedIdRef.current;
      stagedIdRef.current = null;
      if (pendingStageId) {
        void discardStagedPlugin(pendingStageId).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    return runtime.subscribe(() => setHealthTick((n) => n + 1));
  }, []);

  const installedById = useMemo(
    () => new Map(plugins.map((entry) => [entry.manifest.id, entry])),
    [plugins],
  );

  const loadDevWorkspaceFeed = useCallback(async () => {
    if (!import.meta.env.DEV) return;
    setDevFeed((prev) => ({ ...prev, loading: true }));
    const index = await fetchDevWorkspaceRegistry();
    if (!mountedRef.current) return;
    setDevFeed({ loading: false, ...(index ? { index } : {}) });
  }, []);

  const loadSourceFeed = useCallback(async (url: string) => {
    setSourceFeeds((prev) => ({ ...prev, [url]: { ...prev[url], loading: true, error: undefined } }));
    try {
      const index = await fetchPluginRegistry(url);
      if (!mountedRef.current) return;
      setSourceFeeds((prev) => ({ ...prev, [url]: { loading: false, index } }));
      setSources((prev) => {
        let changed = false;
        const next = prev.map((item) => {
          if (item.url === url && item.name !== index.name) {
            changed = true;
            return { ...item, name: index.name };
          }
          return item;
        });
        if (changed) saveSavedPluginSources(next);
        return changed ? next : prev;
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : 'network';
      setSourceFeeds((prev) => ({
        ...prev,
        [url]: { ...prev[url], loading: false, error: translate('读取插件源失败：{code}', { code }) },
      }));
    }
  }, []);

  const refreshAllFeeds = useCallback(() => {
    if (import.meta.env.DEV) void loadDevWorkspaceFeed();
    for (const source of sources) {
      void loadSourceFeed(source.url);
    }
  }, [loadDevWorkspaceFeed, loadSourceFeed, sources]);

  const initialSourcesRef = useRef(sources);
  useEffect(() => {
    if (import.meta.env.DEV) void loadDevWorkspaceFeed();
    for (const source of initialSourcesRef.current) {
      void loadSourceFeed(source.url);
    }
  }, [loadDevWorkspaceFeed, loadSourceFeed]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await getNativePluginRuntime().refresh();
      if (!mountedRef.current) return;
      setPlugins([...next]);
      setError('');
    } catch {
      if (!mountedRef.current) return;
      setError(translate('读取已安装插件失败。'));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const discardCurrentStaged = useCallback(async (stageId?: string) => {
    const id = stageId ?? stagedIdRef.current;
    updateStaged(null);
    if (id) {
      await discardStagedPlugin(id).catch(() => {});
    }
  }, [updateStaged]);

  const handleToggleBuiltin = (prefKey: keyof BuiltinPluginPrefs, name: string, nextEnabled: boolean) => {
    setError('');
    onUpdateBuiltinPlugins({ [prefKey]: nextEnabled });
    setNotice(
      nextEnabled
        ? translate('已启用插件「{name}」', { name })
        : translate('已停用插件「{name}」，本地与云端数据均已保留。', { name }),
    );
  };

  const handlePickFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size === 0 || file.size > MAX_ARCHIVE_BYTES) {
      setError(translate('插件包大小需在 8 MB 以内。'));
      return;
    }
    setBusyId('__stage__');
    setError('');
    setNotice('');
    try {
      if (stagedIdRef.current) {
        await discardCurrentStaged(stagedIdRef.current);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const preview = await stagePluginArchive(bytes, expectedSha256 || undefined);
      if (!mountedRef.current) {
        void discardStagedPlugin(preview.stageId).catch(() => {});
        return;
      }
      updateStaged(preview);
    } catch (err) {
      if (mountedRef.current) setError(formatPluginInstallError(err));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleStageUrl = async (event: React.FormEvent) => {
    event.preventDefault();
    const url = installUrl.trim();
    if (!url || busyId !== null) return;
    setBusyId('__stage__');
    setError('');
    setNotice('');
    try {
      if (stagedIdRef.current) {
        await discardCurrentStaged(stagedIdRef.current);
      }
      const preview = await stagePluginUrl(url, expectedSha256 || undefined);
      if (!mountedRef.current) {
        void discardStagedPlugin(preview.stageId).catch(() => {});
        return;
      }
      updateStaged(preview);
    } catch (err) {
      if (mountedRef.current) setError(formatPluginInstallError(err));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleConfirmInstall = async () => {
    if (!staged || busyId !== null) return;
    const { stageId } = staged;
    setBusyId('__install__');
    setError('');
    setNotice('');
    try {
      const manifest = await commitStagedPlugin(stageId);
      updateStaged(null);
      setInstallUrl('');
      setExpectedSha256('');
      getNativePluginRuntime().invalidate(manifest.id);
      await refresh();
      if (!mountedRef.current) return;
      setNotice(translate('已安装插件「{name}」v{version}', {
        name: resolvePluginDisplayName(manifest, locale),
        version: manifest.version,
      }));
    } catch (err) {
      updateStaged(null);
      void discardStagedPlugin(stageId).catch(() => {});
      if (mountedRef.current) setError(formatPluginInstallError(err));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleRollback = async (pluginId: string) => {
    setBusyId(pluginId);
    setError('');
    setNotice('');
    try {
      const manifest = await rollbackPlugin(pluginId);
      getNativePluginRuntime().invalidate(pluginId);
      await refresh();
      if (!mountedRef.current) return;
      setNotice(translate('已回滚至 v{version}', { version: manifest.version }));
    } catch {
      if (mountedRef.current) setError(translate('回滚失败。'));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleUninstall = async (pluginId: string) => {
    setBusyId(pluginId);
    setError('');
    setNotice('');
    try {
      await uninstallPlugin(pluginId, { clearAuth: clearAuthOnUninstall });
      getNativePluginRuntime().invalidate(pluginId);
      if (searchPlugin?.manifest.id === pluginId) setSearchPlugin(null);
      if (mediaPlugin?.manifest.id === pluginId) setMediaPlugin(null);
      if (authPlugin?.manifest.id === pluginId) setAuthPlugin(null);
      await refresh();
      if (!mountedRef.current) return;
      setNotice(translate('已卸载插件，已导入的书籍与合集仍保留在书架中。'));
    } catch {
      if (mountedRef.current) setError(translate('卸载失败。'));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleAddSource = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busyId !== null) return;
    const normalized = resolvePluginSourceInput(sourceUrlInput);
    if (!normalized) {
      setError(translate('插件源链接必须是公开 HTTPS 地址。'));
      return;
    }
    if (sources.some((item) => item.url === normalized)) {
      setError(translate('该插件源已存在。'));
      return;
    }
    setBusyId('__source__');
    setError('');
    setNotice('');
    try {
      const index = await fetchPluginRegistry(normalized);
      const next: SavedPluginSource[] = [
        { url: normalized, name: index.name || derivePluginSourceLabel(normalized), addedAt: Date.now() },
        ...sources,
      ];
      setSources(next);
      saveSavedPluginSources(next);
      setSourceFeeds((prev) => ({ ...prev, [normalized]: { loading: false, index } }));
      setSourceUrlInput('');
      setNotice(translate('已添加插件源「{name}」', { name: index.name }));
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : 'network';
      setError(translate('读取插件源失败：{code}', { code }));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleRemoveSource = (url: string) => {
    const next = sources.filter((item) => item.url !== url);
    setSources(next);
    saveSavedPluginSources(next);
    setSourceFeeds((prev) => {
      const copy = { ...prev };
      delete copy[url];
      return copy;
    });
  };

  const handleResetDefaultSources = () => {
    const defaults = resetDefaultPluginSources();
    setSources(defaults);
    setError('');
    setNotice(translate('已恢复默认市场源（含 GitHub 仓库源）。'));
    for (const source of defaults) {
      void loadSourceFeed(source.url);
    }
  };

  const handleStageCatalogEntry = async (item: MarketplaceSourceEntry) => {
    if (busyId !== null) return;
    const { entry, isDevWorkspace } = item;
    if (entry.platforms?.length && !entry.platforms.includes(currentPlatform)) {
      setError(translate('该插件不支持当前平台。'));
      return;
    }
    setBusyId(`__reg__:${entry.id}`);
    setError('');
    setNotice('');
    try {
      if (stagedIdRef.current) {
        await discardCurrentStaged(stagedIdRef.current);
      }
      const preview = isDevWorkspace
        ? await stageDevWorkspacePackage(devPackageFileName(entry), entry.sha256)
        : await stagePluginUrl(entry.downloadUrl, entry.sha256);
      if (!mountedRef.current) {
        void discardStagedPlugin(preview.stageId).catch(() => {});
        return;
      }
      updateStaged(preview);
    } catch (err) {
      if (mountedRef.current) setError(formatPluginInstallError(err));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  // Deduplicate external packages across all marketplace sources, keeping highest semver
  // (preferring local dev workspace on equal version so `pnpm app:dev` installs immediately).
  const marketplaceEntries = useMemo<MarketplaceSourceEntry[]>(() => {
    const byId = new Map<string, MarketplaceSourceEntry>();
    const consider = (candidate: MarketplaceSourceEntry) => {
      const existing = byId.get(candidate.entry.id);
      if (!existing) {
        byId.set(candidate.entry.id, candidate);
        return;
      }
      const cmp = compareSemver(candidate.entry.version, existing.entry.version);
      if (cmp > 0 || (cmp === 0 && candidate.isDevWorkspace && !existing.isDevWorkspace)) {
        byId.set(candidate.entry.id, candidate);
      }
    };
    if (devFeed.index) {
      for (const entry of devFeed.index.plugins) {
        consider({
          entry,
          sourceUrl: DEV_WORKSPACE_SOURCE_URL,
          sourceName: translate('本地开发市场'),
          isDevWorkspace: true,
        });
      }
    }
    for (const source of sources) {
      const feed = sourceFeeds[source.url];
      if (!feed?.index) continue;
      const sourceName = feed.index.name || source.name || derivePluginSourceLabel(source.url);
      for (const entry of feed.index.plugins) {
        consider({
          entry,
          sourceUrl: source.url,
          sourceName,
          isDevWorkspace: false,
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.entry.id.localeCompare(b.entry.id));
  }, [devFeed.index, sourceFeeds, sources]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredBuiltins = useMemo(() => {
    if (category !== 'all' && category !== 'feature') return [];
    if (!normalizedQuery) return BUILTIN_PLUGINS;
    return BUILTIN_PLUGINS.filter((plugin) => {
      const haystack = [
        plugin.id,
        translate(plugin.name),
        translate(plugin.description),
        ...plugin.capabilities.map(formatCapabilityLabel),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [category, normalizedQuery]);

  const filteredExternalEntries = useMemo(() => {
    return marketplaceEntries.filter((item) => {
      if (!entryMatchesCategory(item.entry, category)) return false;
      if (!normalizedQuery) return true;
      const haystack = [
        item.entry.id,
        resolveRegistryEntryText(item.entry, 'name', locale),
        resolveRegistryEntryText(item.entry, 'description', locale),
        item.sourceName,
        ...item.entry.capabilities.map(formatCapabilityLabel),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [category, locale, marketplaceEntries, normalizedQuery]);

  const enabledBuiltins = useMemo(
    () => BUILTIN_PLUGINS.filter((plugin) => builtinPrefs[plugin.prefKey]),
    [builtinPrefs],
  );
  const disabledBuiltins = useMemo(
    () => BUILTIN_PLUGINS.filter((plugin) => !builtinPrefs[plugin.prefKey]),
    [builtinPrefs],
  );
  const installedCount = enabledBuiltins.length + plugins.length;
  const anyFeedLoading = devFeed.loading || sources.some((source) => sourceFeeds[source.url]?.loading);
  const allRemoteFailed =
    sources.length > 0
    && sources.every((source) => Boolean(sourceFeeds[source.url]?.error))
    && !anyFeedLoading;

  const stagedAuthType = staged?.manifest.auth?.type ?? 'none';

  return (
    <>
      <SettingsModule
        icon={Grid2x2}
        label={translate('插件市场')}
        titleId="plip-settings-plugins"
        action={
          <div className="inline-flex h-7 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-[11px]">
            {([
              { id: 'market' as MarketplaceTab, label: translate('插件市场') },
              { id: 'installed' as MarketplaceTab, label: `${translate('已安装')} (${installedCount})` },
              { id: 'sources' as MarketplaceTab, label: translate('市场源') },
            ]).map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`h-6 cursor-pointer rounded-md px-2 font-medium transition-colors ${
                    active
                      ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                      : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        }
      >
        <input
          ref={inputRef}
          type="file"
          accept=".plipx,.zip"
          className="hidden"
          onChange={(event) => void handlePickFile(event)}
        />

        {/* Pre-install permission confirmation card (visible from any tab) */}
        {staged && (() => {
          const prevManifest = installedById.get(staged.manifest.id)?.manifest;
          const permDiff = prevManifest ? diffPluginPermissions(prevManifest, staged.manifest) : null;
          return (
            <div className="space-y-2 rounded-xl border border-[var(--plip-accent)]/40 bg-[var(--plip-accent-soft)]/25 p-3 text-[11.5px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-[var(--plip-ink)]">
                  {prevManifest ? translate('确认更新权限') : translate('确认安装权限')} · {resolvePluginDisplayName(staged.manifest, locale)}{' '}
                  {prevManifest ? `v${prevManifest.version} → v${staged.manifest.version}` : `v${staged.manifest.version}`}
                </div>
                <span className="font-mono text-[10px] text-[var(--plip-ink-muted)]" title={staged.sha256}>
                  SHA-256: {staged.sha256.slice(0, 12)}…
                </span>
              </div>
              {permDiff && (
                permDiff.hasEscalation ? (
                  <div className="space-y-0.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                    <p className="font-medium">{translate('本次更新新增了以下权限：')}</p>
                    {permDiff.addedCapabilities.length > 0 && (
                      <p>{translate('新增能力：{list}', { list: permDiff.addedCapabilities.join(', ') })}</p>
                    )}
                    {permDiff.addedDomains.length > 0 && (
                      <p className="break-all">{translate('新增域名：{list}', { list: permDiff.addedDomains.join(', ') })}</p>
                    )}
                    {permDiff.addedAssetDomains.length > 0 && (
                      <p className="break-all">{translate('新增资源域名：{list}', { list: permDiff.addedAssetDomains.join(', ') })}</p>
                    )}
                    {permDiff.addedUrlMatchPatterns.length > 0 && (
                      <p className="break-all">{translate('新增链接规则：{list}', { list: permDiff.addedUrlMatchPatterns.join(', ') })}</p>
                    )}
                    {permDiff.authChanged && (
                      <div className="space-y-0.5">
                        <p>{translate('登录认证配置已变更（{auth}）', { auth: stagedAuthType })}</p>
                        {staged.manifest.auth?.type === 'webview-cookies' && (
                          <>
                            {staged.manifest.auth.loginUrl && (
                              <p className="break-all">
                                {translate('登录')} URL: {staged.manifest.auth.loginUrl}
                              </p>
                            )}
                            {Boolean(staged.manifest.auth.cookieDomains?.length) && (
                              <p className="break-all">
                                {translate('允许收集 Cookie 的域名：{list}', {
                                  list: (staged.manifest.auth.cookieDomains ?? []).join(', '),
                                })}
                              </p>
                            )}
                            <p>
                              {translate('从本地浏览器导入')}:{' '}
                              {staged.manifest.auth.allowBrowserCookieImport ? translate('已开启') : translate('已关闭')}
                            </p>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="rounded-lg bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    {translate('无新增权限（仅更新脚本或版本）')}
                  </p>
                )
              )}
              <div className="space-y-1 text-[11px] text-[var(--plip-ink-soft)]">
                <p>{translate('插件 ID：{id}', { id: staged.manifest.id })}</p>
                <p>{translate('申请能力：{list}', { list: staged.manifest.capabilities.join(', ') })}</p>
                <p className="break-all">
                  {translate('允许访问域名：{list}', { list: staged.manifest.domains.join(', ') })}
                </p>
                {Boolean(staged.manifest.assetDomains?.length) && (
                  <p className="break-all">
                    {translate('静态资源域名（不带 Cookie）：{list}', {
                      list: staged.manifest.assetDomains!.join(', '),
                    })}
                  </p>
                )}
                {Boolean(staged.manifest.urlMatchPatterns?.length) && (
                  <p className="break-all">
                    {translate('匹配规则：{list}', {
                      list: staged.manifest.urlMatchPatterns!.join(', '),
                    })}
                  </p>
                )}
                <p>{translate('登录方式：{auth}', { auth: stagedAuthType })}</p>
                {staged.manifest.auth?.type === 'webview-cookies' && (
                  <>
                    {staged.manifest.auth.loginUrl && (
                      <p className="break-all">
                        {translate('登录')} URL: {staged.manifest.auth.loginUrl}
                      </p>
                    )}
                    {Boolean(staged.manifest.auth.cookieDomains?.length) && (
                      <p className="break-all">
                        {translate('允许收集 Cookie 的域名：{list}', {
                          list: (staged.manifest.auth.cookieDomains ?? []).join(', '),
                        })}
                      </p>
                    )}
                    <p>
                      {translate('从本地浏览器导入')}:{' '}
                      {staged.manifest.auth.allowBrowserCookieImport ? translate('已开启') : translate('已关闭')}
                    </p>
                  </>
                )}
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => void discardCurrentStaged()}
                  className="h-7 cursor-pointer rounded-lg px-3 text-xs font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] disabled:opacity-50"
                >
                  {translate('取消')}
                </button>
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => void handleConfirmInstall()}
                  className="h-7 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                >
                  {busyId === '__install__' ? translate('安装中…') : translate('确认安装')}
                </button>
              </div>
            </div>
          );
        })()}

        {error && (
          <p role="alert" className="rounded-lg bg-[var(--plip-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--plip-danger)]">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="rounded-lg bg-[var(--plip-accent-soft)]/60 px-2.5 py-1.5 text-[11.5px] text-[var(--plip-accent)]">
            {notice}
          </p>
        )}

        {/* ==================== Tab 1: Unified Marketplace ==================== */}
        {activeTab === 'market' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={translate('搜索插件名称、功能或 ID…')}
                  className="h-8 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] pl-8 pr-2.5 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:text-[var(--plip-ink-muted)]"
                />
              </div>
              <button
                type="button"
                disabled={anyFeedLoading}
                onClick={refreshAllFeeds}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
              >
                <RefreshCw className={`size-3.5 ${anyFeedLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>{translate('刷新市场')}</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {([
                { id: 'all' as MarketplaceCategory, label: translate('全部') },
                { id: 'feature' as MarketplaceCategory, label: translate('阅读增强') },
                { id: 'book' as MarketplaceCategory, label: translate('书源') },
                { id: 'media' as MarketplaceCategory, label: translate('媒体源') },
              ]).map((pill) => {
                const active = category === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setCategory(pill.id)}
                    className={`h-6 cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                      active
                        ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                        : 'bg-[var(--plip-surface-muted)]/60 text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                    }`}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>

            {allRemoteFailed && (
              <p className="rounded-lg bg-[var(--plip-surface-muted)]/55 px-2.5 py-1.5 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                {translate('远程市场源暂未响应，当前展示本地仓库与官方功能包。可在「市场源」查看详情或发布 GitHub Release。')}
              </p>
            )}

            {filteredBuiltins.length === 0 && filteredExternalEntries.length === 0 ? (
              <p className="rounded-xl bg-[var(--plip-surface-muted)]/50 px-3 py-4 text-center text-xs text-[var(--plip-ink-muted)]">
                {anyFeedLoading ? translate('正在加载…') : translate('没有匹配的插件。')}
              </p>
            ) : (
              <div className="space-y-2">
                {filteredBuiltins.map((plugin) => {
                  const Icon = plugin.icon;
                  const displayName = translate(plugin.name);
                  const enabled = builtinPrefs[plugin.prefKey];
                  return (
                    <div
                      key={plugin.id}
                      className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/30 p-3"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]">
                          <Icon className="size-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--plip-ink)]">{displayName}</span>
                            <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                              v{plugin.version}
                            </span>
                            <span className="rounded bg-[var(--plip-accent-soft)]/70 px-1.5 py-0.5 text-[10px] font-medium text-[var(--plip-accent)]">
                              {translate('官方功能包')}
                            </span>
                          </div>
                          <p className="mt-1 text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                            {translate(plugin.description)}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {plugin.capabilities.map((cap) => (
                              <span
                                key={cap}
                                className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] text-[var(--plip-ink-muted)]"
                              >
                                {formatCapabilityLabel(cap)}
                              </span>
                            ))}
                            <span className="font-mono text-[10px] text-[var(--plip-ink-muted)]">· {plugin.id}</span>
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {enabled ? (
                          <>
                            <span className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2 text-[11px] text-[var(--plip-ink-muted)]">
                              <Check className="size-3" aria-hidden="true" />
                              <span>{translate('已安装')}</span>
                            </span>
                            <button
                              type="button"
                              onClick={() => handleToggleBuiltin(plugin.prefKey, displayName, false)}
                              className="h-7 cursor-pointer rounded-lg px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                            >
                              {translate('停用')}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleToggleBuiltin(plugin.prefKey, displayName, true)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white"
                          >
                            <Download className="size-3" aria-hidden="true" />
                            <span>{translate('安装')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

                {filteredExternalEntries.map((item) => {
                  const { entry, sourceName } = item;
                  const installedRecord = installedById.get(entry.id);
                  const installed = installedRecord?.manifest;
                  const hasUpdate = Boolean(installed && compareSemver(entry.version, installed.version) > 0);
                  const upToDate = Boolean(installed && !hasUpdate);
                  const platformSupported = !entry.platforms?.length || entry.platforms.includes(currentPlatform);
                  const entryName = resolveRegistryEntryText(entry, 'name', locale);
                  const entryDesc = resolveRegistryEntryText(entry, 'description', locale);
                  const stagingThis = busyId === `__reg__:${entry.id}`;
                  const isBook = entry.capabilities.includes('book-search') || entry.capabilities.includes('book-download');
                  const isMedia = entry.capabilities.includes('media-resolve') || entry.capabilities.includes('media-collection');
                  const EntryIcon = isBook ? BookOpen : isMedia ? Play : Layers;

                  return (
                    <div
                      key={entry.id}
                      className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/30 p-3"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-[var(--plip-surface)] text-[var(--plip-ink-soft)]">
                          <EntryIcon className="size-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--plip-ink)]">{entryName}</span>
                            <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                              {hasUpdate && installed ? `v${installed.version} → v${entry.version}` : `v${entry.version}`}
                            </span>
                            <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] text-[var(--plip-ink-soft)]">
                              {translate('外部插件包')}
                            </span>
                            {hasUpdate && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                {translate('有更新')}
                              </span>
                            )}
                            {!platformSupported && (
                              <span className="rounded bg-[var(--plip-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--plip-danger)]">
                                {translate('该插件不支持当前平台。')}
                              </span>
                            )}
                          </div>
                          {entryDesc && (
                            <p className="mt-1 text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                              {entryDesc}
                            </p>
                          )}
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {entry.capabilities.map((cap) => (
                              <span
                                key={cap}
                                className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] text-[var(--plip-ink-muted)]"
                              >
                                {formatCapabilityLabel(cap)}
                              </span>
                            ))}
                            <span className="text-[10px] text-[var(--plip-ink-muted)]">
                              · {sourceName}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {upToDate && installedRecord ? (
                          <>
                            {installed?.capabilities.includes('book-search') && (
                              <button
                                type="button"
                                disabled={busyId !== null}
                                onClick={() => setSearchPlugin(installedRecord)}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                              >
                                <Search className="size-3" aria-hidden="true" />
                                <span>{translate('搜书')}</span>
                              </button>
                            )}
                            {(installed?.capabilities.includes('media-resolve') || installed?.capabilities.includes('media-collection')) && (
                              <button
                                type="button"
                                disabled={busyId !== null}
                                onClick={() => setMediaPlugin(installedRecord)}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                              >
                                <Download className="size-3" aria-hidden="true" />
                                <span>{translate('媒体源')}</span>
                              </button>
                            )}
                            <span className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2 text-[11px] text-[var(--plip-ink-muted)]">
                              <Check className="size-3" aria-hidden="true" />
                              <span>{translate('已安装')}</span>
                            </span>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={busyId !== null || !platformSupported}
                            onClick={() => void handleStageCatalogEntry(item)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                          >
                            <Download className="size-3" aria-hidden="true" />
                            <span>
                              {stagingThis
                                ? translate('安装中…')
                                : hasUpdate
                                  ? translate('更新')
                                  : translate('安装')}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ==================== Tab 2: Installed Plugins ==================== */}
        {activeTab === 'installed' && (
          <div className="space-y-3">
            {loading ? (
              <p className="text-xs text-[var(--plip-ink-muted)]">{translate('正在加载…')}</p>
            ) : installedCount === 0 ? (
              <p className="rounded-xl bg-[var(--plip-surface-muted)]/50 px-3 py-4 text-center text-xs text-[var(--plip-ink-muted)]">
                {translate('暂未安装任何插件，可前往「插件市场」浏览并安装。')}
              </p>
            ) : (
              <div className="space-y-2">
                {enabledBuiltins.map((plugin) => {
                  const Icon = plugin.icon;
                  const displayName = translate(plugin.name);
                  return (
                    <div
                      key={plugin.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2.5"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Icon className="size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-[var(--plip-ink)]">{displayName}</span>
                            <span className="shrink-0 rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                              v{plugin.version}
                            </span>
                            <span className="shrink-0 rounded bg-[var(--plip-accent-soft)]/70 px-1.5 py-0.5 text-[10px] font-medium text-[var(--plip-accent)]">
                              {translate('官方功能包')}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate text-[10.5px] text-[var(--plip-ink-muted)]">
                            {translate(plugin.description)}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleToggleBuiltin(plugin.prefKey, displayName, false)}
                        className="h-7 shrink-0 cursor-pointer rounded-lg px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                      >
                        {translate('停用')}
                      </button>
                    </div>
                  );
                })}

                {plugins.map((entry) => {
                  const { manifest, hasBackup } = entry;
                  const displayName = resolvePluginDisplayName(manifest, locale);
                  const busy = busyId === manifest.id;
                  const isTripped = healthTick >= 0 && getNativePluginRuntime().getHealth(manifest.id) === 'tripped';
                  const canSearchBooks = manifest.capabilities.includes('book-search');
                  const canResolveMedia =
                    manifest.capabilities.includes('media-resolve')
                    || manifest.capabilities.includes('media-collection');
                  const supportsAuth = Boolean(manifest.auth && manifest.auth.type !== 'none');
                  return (
                    <div
                      key={manifest.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-[var(--plip-ink)]">{displayName}</span>
                          <span className="shrink-0 rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                            v{manifest.version}
                          </span>
                          <span className="shrink-0 rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] text-[var(--plip-ink-soft)]">
                            {translate('外部插件包')}
                          </span>
                          {isTripped && (
                            <span className="shrink-0 rounded bg-[var(--plip-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--plip-danger)]">
                              {translate('已熔断')}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate text-[10.5px] text-[var(--plip-ink-muted)]">
                          {manifest.id} · {manifest.domains.slice(0, 3).join(', ')}
                          {manifest.domains.length > 3 ? ` +${manifest.domains.length - 3}` : ''}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {isTripped && (
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => getNativePluginRuntime().resetHealth(manifest.id)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-danger-soft)] px-2 text-[11px] font-medium text-[var(--plip-danger)] hover:opacity-85 disabled:opacity-50"
                          >
                            <RotateCcw className="size-3" aria-hidden="true" />
                            <span>{translate('重置插件状态')}</span>
                          </button>
                        )}
                        {canSearchBooks && (
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => setSearchPlugin(entry)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                          >
                            <Search className="size-3" aria-hidden="true" />
                            <span>{translate('搜书')}</span>
                          </button>
                        )}
                        {canResolveMedia && (
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => setMediaPlugin(entry)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                          >
                            <Download className="size-3" aria-hidden="true" />
                            <span>{translate('媒体源')}</span>
                          </button>
                        )}
                        {supportsAuth && (
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => setAuthPlugin(entry)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
                          >
                            <UserRound className="size-3" aria-hidden="true" />
                            <span>{translate('账号')}</span>
                          </button>
                        )}
                        {hasBackup && (
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => void handleRollback(manifest.id)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
                          >
                            <RotateCcw className="size-3" aria-hidden="true" />
                            <span>{translate('回滚')}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busyId !== null}
                          onClick={() => void handleUninstall(manifest.id)}
                          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--plip-danger)] hover:bg-[var(--plip-danger-soft)] disabled:opacity-50"
                        >
                          <Trash2 className="size-3" aria-hidden="true" />
                          <span>{busy ? translate('卸载中…') : translate('卸载')}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}

                {plugins.length > 0 && (
                  <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-[11px] text-[var(--plip-ink-muted)]">
                    <input
                      type="checkbox"
                      checked={clearAuthOnUninstall}
                      onChange={(event) => setClearAuthOnUninstall(event.target.checked)}
                      className="accent-[var(--plip-accent)]"
                    />
                    <span>{translate('卸载时同时清除该插件保存的登录 Cookie')}</span>
                  </label>
                )}
              </div>
            )}

            {disabledBuiltins.length > 0 && (
              <div className="space-y-1.5 border-t border-[var(--plip-border)]/70 pt-3">
                <div className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
                  {translate('已停用的官方功能包')}
                </div>
                {disabledBuiltins.map((plugin) => {
                  const Icon = plugin.icon;
                  const displayName = translate(plugin.name);
                  return (
                    <div
                      key={plugin.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--plip-border)] px-3 py-2"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <Icon className="size-3.5 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                        <span className="truncate text-xs font-medium text-[var(--plip-ink-soft)]">{displayName}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleToggleBuiltin(plugin.prefKey, displayName, true)}
                        className="h-6 cursor-pointer rounded-md bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white"
                      >
                        {translate('重新启用')}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ==================== Tab 3: Marketplace Sources & Manual Install ==================== */}
        {activeTab === 'sources' && (
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-[var(--plip-ink)]">
                  {translate('插件源（registry.json）')}
                </div>
                <button
                  type="button"
                  onClick={handleResetDefaultSources}
                  className="h-6 cursor-pointer rounded-md px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
                >
                  {translate('恢复默认源')}
                </button>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                {translate('支持公开 HTTPS 的 registry.json，或直接输入 GitHub 仓库（如 github:owner/repo 或 https://github.com/owner/repo）。')}
              </p>

              <form onSubmit={(event) => void handleAddSource(event)} className="grid gap-1.5 sm:grid-cols-[1fr_auto]">
                <input
                  type="text"
                  value={sourceUrlInput}
                  onChange={(event) => setSourceUrlInput(event.target.value)}
                  placeholder={translate('输入 GitHub 仓库（github:owner/repo）或 registry.json 链接')}
                  spellCheck={false}
                  className="h-8 min-w-0 rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:text-[var(--plip-ink-muted)]"
                />
                <button
                  type="submit"
                  disabled={busyId !== null || !sourceUrlInput.trim()}
                  className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-xs font-medium text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-50"
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>{translate('添加插件源')}</span>
                </button>
              </form>

              <div className="space-y-2">
                {import.meta.env.DEV && devFeed.index && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--plip-accent)]/30 bg-[var(--plip-accent-soft)]/15 p-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-[var(--plip-ink)]">
                          {translate('本地开发市场')}
                        </span>
                        <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] text-[var(--plip-accent)]">
                          {translate('共 {count} 个插件', { count: devFeed.index.plugins.length })}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--plip-ink-muted)]">
                        packages/plugins/registry.json
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={devFeed.loading}
                      onClick={() => void loadDevWorkspaceFeed()}
                      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
                    >
                      <RefreshCw className={`size-3 ${devFeed.loading ? 'animate-spin' : ''}`} aria-hidden="true" />
                      <span>{translate('刷新')}</span>
                    </button>
                  </div>
                )}

                {sources.length === 0 ? (
                  <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                    {translate('尚未添加插件源。可添加第三方托管的 registry.json 以浏览并一键更新插件。')}
                  </p>
                ) : (
                  sources.map((source) => {
                    const feed = sourceFeeds[source.url];
                    const title = feed?.index?.name ?? source.name ?? derivePluginSourceLabel(source.url);
                    return (
                      <div
                        key={source.url}
                        className="space-y-1.5 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/25 p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-semibold text-[var(--plip-ink)]">{title}</span>
                              {feed?.index && (
                                <span className="shrink-0 rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] text-[var(--plip-ink-muted)]">
                                  {translate('共 {count} 个插件', { count: feed.index.plugins.length })}
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[10px] text-[var(--plip-ink-muted)]">{source.url}</div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={feed?.loading}
                              onClick={() => void loadSourceFeed(source.url)}
                              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
                            >
                              <RefreshCw className={`size-3 ${feed?.loading ? 'animate-spin' : ''}`} aria-hidden="true" />
                              <span>{translate('刷新')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveSource(source.url)}
                              className="inline-flex h-6 cursor-pointer items-center rounded-md px-2 text-[11px] text-[var(--plip-danger)] hover:bg-[var(--plip-danger-soft)]"
                            >
                              {translate('移除')}
                            </button>
                          </div>
                        </div>
                        {feed?.error && (
                          <p className="text-[11px] text-[var(--plip-danger)]">{feed.error}</p>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div className="space-y-2 border-t border-[var(--plip-border)]/70 pt-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-[var(--plip-ink)]">
                  {translate('手动安装')}
                </div>
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => inputRef.current?.click()}
                  className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                >
                  <Upload className="size-3.5" aria-hidden="true" />
                  <span>{busyId === '__stage__' || busyId === '__install__' ? translate('安装中…') : translate('安装插件包')}</span>
                </button>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                {translate('仅运行经过校验的 .plipx 内容源包（书源 / 媒体源），插件无法直接访问私钥、数据库或私密书架。')}
              </p>
              <form onSubmit={(event) => void handleStageUrl(event)} className="grid gap-1.5 sm:grid-cols-[1fr_auto]">
                <input
                  type="url"
                  value={installUrl}
                  onChange={(event) => setInstallUrl(event.target.value)}
                  placeholder={translate('或输入 https://…/*.plipx 链接下载安装')}
                  spellCheck={false}
                  className="h-8 min-w-0 rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:text-[var(--plip-ink-muted)]"
                />
                <button
                  type="submit"
                  disabled={busyId !== null || !installUrl.trim()}
                  className="h-8 shrink-0 cursor-pointer rounded-lg bg-[var(--plip-surface-muted)] px-3 text-xs font-medium text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-50"
                >
                  {translate('从链接安装')}
                </button>
                <input
                  type="text"
                  value={expectedSha256}
                  onChange={(event) => setExpectedSha256(event.target.value)}
                  placeholder={translate('可选：预期 SHA-256 校验值')}
                  spellCheck={false}
                  className="h-7 min-w-0 rounded-lg border border-[var(--plip-border)]/70 bg-[var(--plip-surface)] px-2.5 font-mono text-[11px] text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:font-sans placeholder:text-[var(--plip-ink-muted)] sm:col-span-2"
                />
              </form>
            </div>
          </div>
        )}
      </SettingsModule>

      <MotionPresence>
        {searchPlugin && (
          <ExternalBookSourceDrawer
            key={searchPlugin.manifest.id}
            plugin={searchPlugin}
            authVersion={authVersion}
            onClose={() => setSearchPlugin(null)}
            onImportBook={onImportExternalBook}
            onOpenAuth={
              searchPlugin.manifest.auth && searchPlugin.manifest.auth.type !== 'none'
                ? () => setAuthPlugin(searchPlugin)
                : undefined
            }
          />
        )}
      </MotionPresence>

      <MotionPresence>
        {mediaPlugin && (
          <ExternalMediaSourceDrawer
            key={mediaPlugin.manifest.id}
            plugin={mediaPlugin}
            authVersion={authVersion}
            onClose={() => setMediaPlugin(null)}
            onImportMediaUrl={onImportExternalMediaUrl}
            onOpenAuth={
              mediaPlugin.manifest.auth && mediaPlugin.manifest.auth.type !== 'none'
                ? () => setAuthPlugin(mediaPlugin)
                : undefined
            }
          />
        )}
      </MotionPresence>

      <MotionPresence>
        {authPlugin && (
          <PluginAuthDrawer
            key={authPlugin.manifest.id}
            plugin={authPlugin}
            onAuthChanged={() => setAuthVersion((v) => v + 1)}
            onClose={() => setAuthPlugin(null)}
          />
        )}
      </MotionPresence>
    </>
  );
}
