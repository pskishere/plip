import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  compareSemver,
  derivePluginSourceLabel,
  resolvePluginSourceInput,
  resolveRegistryEntrySignature,
  resolveRegistryEntryText,
  type PluginRegistryIndex,
  type SavedPluginSource,
} from '../../core/plugins/pluginRegistry';
import {
  diffPluginPermissions,
  isFeaturePluginManifest,
  resolvePluginDisplayName,
  type SourcePlatform,
  type SourcePluginManifest,
} from '../../core/plugins/sourceProtocol';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../../lib/native/tauriBridge';
import { triggerHaptic } from '../../lib/native/haptics';
import {
  invalidateDownloadRouteProbe,
  isDomesticPreferredHost,
  orderByDownloadRoute,
  resolveEffectiveDownloadRoute,
  useDownloadRoute,
  type EffectiveDownloadRoute,
} from '../../lib/downloadRoute';
import { plipHostEvents } from '../../core/plugins/hostEvents';
import {
  clearFeaturePluginSafeMode,
  findMatchingBundledFeatureSeed,
  isExternalFeaturePluginsMode,
  loadDefaultFeaturePluginArchive,
  readFeaturePluginSafeModeIds,
  useActiveFeaturePlugins,
} from '../../lib/native/featurePluginRuntime';
import { Badge } from '../common/Badge';
import { Checkbox } from '../common/Checkbox';
import { SegmentedControl } from '../common/SegmentedControl';
import { Switch } from '../common/Switch';
import { normalizeLooseUrlInput } from '../../lib/mobileKeyboardCurve';
import {
  commitStagedPlugin,
  DEV_WORKSPACE_SOURCE_URL,
  discardStagedPlugin,
  fetchDevWorkspaceRegistry,
  fetchPluginRegistry,
  getCachedPluginRegistry,
  getNativePluginRuntime,
  loadSavedPluginSources,
  resetDefaultPluginSources,
  saveSavedPluginSources,
  setPluginEnabled,
  stageDevWorkspacePackage,
  stagePluginArchive,
  stagePluginUrl,
  uninstallPlugin,
  type InstalledPluginInfo,
  type StagedPluginPreview,
} from '../../lib/native/pluginHost';
import {
  Check,
  Download,
  Globe,
  Grid2x2,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Upload,
} from '../icons/IconfontIcons';
import { PluginAuthPanel } from './PluginAuthDrawer';
import { PluginSettingsPanel } from './PluginSettingsDrawer';
import { SettingsModule } from './SettingsModule';
import {
  devPackageFileName,
  entryMatchesCategory,
  ExternalPluginLogo,
  formatAuthTypeLabel,
  formatCapabilityLabel,
  formatPluginInstallError,
  formatPluginSourceError,
  MAX_ARCHIVE_BYTES,
  pickText,
  type MarketplaceCategory,
  type MarketplaceSourceEntry,
  type MarketplaceTab,
} from './pluginManagerHelpers';

export function PluginManagerSection({ onToast }: { onToast?: (message: string) => void } = {}) {
  const locale = useLocale();
  const featurePlugins = useActiveFeaturePlugins();
  const inputRef = useRef<HTMLInputElement>(null);
  const [activeTab, setActiveTab] = useState<MarketplaceTab>('market');
  const [category, setCategory] = useState<MarketplaceCategory>('all');
  const [query, setQuery] = useState('');
  const [plugins, setPlugins] = useState<InstalledPluginInfo[]>([]);
  const [safeModeIds, setSafeModeIds] = useState<Set<string>>(() => readFeaturePluginSafeModeIds());
  const refreshSeqRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearAuthOnUninstall, setClearAuthOnUninstall] = useState(false);
  const [installUrl, setInstallUrl] = useState('');
  const [staged, setStaged] = useState<StagedPluginPreview | null>(null);
  const [expandedPanel, setExpandedPanel] = useState<{
    pluginId: string;
    kind: 'settings' | 'auth';
  } | null>(null);
  const togglePluginPanel = (pluginId: string, kind: 'settings' | 'auth') => {
    setExpandedPanel((current) =>
      current && current.pluginId === pluginId && current.kind === kind
        ? null
        : { pluginId, kind },
    );
  };
  const [sources, setSources] = useState<SavedPluginSource[]>(() => loadSavedPluginSources());
  const downloadRoute = useDownloadRoute();
  const [effectiveRoute, setEffectiveRoute] = useState<EffectiveDownloadRoute>(
    () => (downloadRoute === 'official' ? 'official' : 'cn'),
  );
  useEffect(() => {
    let alive = true;
    void resolveEffectiveDownloadRoute().then((route) => {
      if (alive) setEffectiveRoute(route);
    }).catch(() => {});
    return () => { alive = false; };
  }, [downloadRoute]);
  const [sourceUrlInput, setSourceUrlInput] = useState('');
  const [sourceFeeds, setSourceFeeds] = useState<
    Record<string, { loading: boolean; index?: PluginRegistryIndex; error?: string }>
  >(() => {
    const initial: Record<string, { loading: boolean; index?: PluginRegistryIndex; error?: string }> = {};
    for (const source of loadSavedPluginSources()) {
      const cached = getCachedPluginRegistry(source.url);
      if (cached) initial[source.url] = { loading: false, index: cached };
    }
    return initial;
  });
  const feedSeqRef = useRef<Record<string, number>>({});
  const [devFeed, setDevFeed] = useState<{ loading: boolean; index?: PluginRegistryIndex }>({
    loading: Boolean(import.meta.env.DEV),
  });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  useEffect(() => {
    if (!notice || !onToastRef.current) return;
    onToastRef.current(notice);
    setNotice('');
  }, [notice]);
  const [healthTick, setHealthTick] = useState(0);
  const stagedIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const currentPlatform: SourcePlatform = !isTauriApp()
    ? 'web'
    : isIosRuntime()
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
    const bump = () => setHealthTick((n) => n + 1);
    const unsubRuntime = runtime.subscribe(bump);
    return () => {
      unsubRuntime();
    };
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

  const loadSourceFeed = useCallback(async (url: string, options?: { force?: boolean }) => {
    const seq = (feedSeqRef.current[url] ?? 0) + 1;
    feedSeqRef.current[url] = seq;
    setSourceFeeds((prev) => ({ ...prev, [url]: { ...prev[url], loading: true, error: undefined } }));
    try {
      const index = await fetchPluginRegistry(url, options);
      if (!mountedRef.current || feedSeqRef.current[url] !== seq) return;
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
      if (!mountedRef.current || feedSeqRef.current[url] !== seq) return;
      setSourceFeeds((prev) => ({
        ...prev,
        [url]: { ...prev[url], loading: false, error: formatPluginSourceError(err) },
      }));
    }
  }, []);

  const refreshAllFeeds = useCallback(() => {
    if (import.meta.env.DEV) void loadDevWorkspaceFeed();
    for (const source of sources) {
      void loadSourceFeed(source.url, { force: true });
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
    const seq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      const next = await getNativePluginRuntime().refresh();
      if (!mountedRef.current || refreshSeqRef.current !== seq) return;
      const list = [...next];
      setPlugins(list);
      setSafeModeIds(readFeaturePluginSafeModeIds());
      setError('');
    } catch {
      if (!mountedRef.current || refreshSeqRef.current !== seq) return;
      setError(translate('读取已安装插件失败。'));
    } finally {
      if (mountedRef.current && refreshSeqRef.current === seq) setLoading(false);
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
      const preview = await stagePluginArchive(bytes);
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
    const url = normalizeLooseUrlInput(installUrl);
    if (!url || busyId !== null) return;
    if (url !== installUrl) setInstallUrl(url);
    setBusyId('__stage__');
    setError('');
    setNotice('');
    try {
      if (stagedIdRef.current) {
        await discardCurrentStaged(stagedIdRef.current);
      }
      const preview = await stagePluginUrl(url);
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

  const handleToggleEnabled = async (
    pluginId: string,
    nextEnabled: boolean,
    displayName: string,
  ) => {
    if (busyId !== null) return;
    setBusyId(pluginId);
    setError('');
    setNotice('');
    try {
      await setPluginEnabled(pluginId, nextEnabled);
      plipHostEvents.emit('plugin:toggled', { pluginId, enabled: nextEnabled });
      getNativePluginRuntime().invalidate(pluginId);
      if (!nextEnabled && expandedPanel?.pluginId === pluginId) {
        setExpandedPanel(null);
      }
      await refresh();
      if (!mountedRef.current) return;
      setNotice(
        nextEnabled
          ? translate('已启用「{name}」', { name: displayName })
          : translate('已停用「{name}」，保留所有数据与登录信息', { name: displayName }),
      );
    } catch {
      if (mountedRef.current) setError(translate('切换插件状态失败。'));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleRecoverSafeMode = async (
    pluginId: string,
    displayName: string,
    currentlyEnabled: boolean,
  ) => {
    if (busyId !== null) return;
    setBusyId(`__recover__:${pluginId}`);
    setError('');
    setNotice('');
    try {
      if (!currentlyEnabled) {
        await setPluginEnabled(pluginId, true);
        plipHostEvents.emit('plugin:toggled', { pluginId, enabled: true });
      }
      clearFeaturePluginSafeMode(pluginId);
      setSafeModeIds(readFeaturePluginSafeModeIds());
      await refresh();
      if (!mountedRef.current) return;
      setNotice(
        pickText(locale, {
          'zh-CN': `已解除「${displayName}」的安全模式暂停并重新尝试加载。`,
          'zh-TW': `已解除「${displayName}」的安全模式暫停並重新嘗試載入。`,
          en: `Resumed "${displayName}" from safe mode and retrying activation.`,
          ja: `「${displayName}」のセーフモード一時停止を解除し、再読み込みを試行しました。`,
        }),
      );
    } catch {
      if (mountedRef.current) {
        setError(
          pickText(locale, {
            'zh-CN': '恢复启用插件失败，请稍后重试。',
            'zh-TW': '恢復啟用外掛失敗，請稍後重試。',
            en: 'Failed to resume plugin. Please try again.',
            ja: 'プラグインの再開に失敗しました。しばらくしてからもう一度お試しください。',
          }),
        );
      }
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
      if (expandedPanel?.pluginId === pluginId) setExpandedPanel(null);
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
    const cleanedInput = sourceUrlInput.includes('://')
      ? normalizeLooseUrlInput(sourceUrlInput)
      : sourceUrlInput.trim().replace(/：/g, ':').replace(/／/g, '/');
    const normalized = resolvePluginSourceInput(cleanedInput);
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
      const index = await fetchPluginRegistry(normalized, { force: true });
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
      setError(formatPluginSourceError(err));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleRemoveSource = (url: string) => {
    feedSeqRef.current[url] = (feedSeqRef.current[url] ?? 0) + 1;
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
    setNotice(translate('已恢复默认插件源。'));
    for (const source of defaults) {
      void loadSourceFeed(source.url, { force: true });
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
      let preview: StagedPluginPreview;
      const bundledSeed = !isDevWorkspace && !item.signature && isExternalFeaturePluginsMode()
        ? findMatchingBundledFeatureSeed(entry.id, entry.version)
        : undefined;
      if (isDevWorkspace) {
        preview = await stageDevWorkspacePackage(devPackageFileName(entry), entry.sha256, item.signature);
      } else if (bundledSeed) {
        try {
          const bundledBytes = await loadDefaultFeaturePluginArchive(bundledSeed.assetPath);
          preview = await stagePluginArchive(bundledBytes);
        } catch {
          preview = await stagePluginUrl(entry.downloadUrl, entry.sha256, item.signature);
        }
      } else {
        const route = await resolveEffectiveDownloadRoute().catch(() => effectiveRoute);
        const urls = orderByDownloadRoute(
          Array.from(new Set([entry.downloadUrl, ...(item.alternateDownloadUrls ?? [])])),
          isDomesticPreferredHost,
          route,
        );
        let stagedPreview: StagedPluginPreview | null = null;
        let lastErr: unknown;
        for (let i = 0; i < urls.length; i += 1) {
          try {
            stagedPreview = await stagePluginUrl(urls[i]!, entry.sha256, item.signature);
            break;
          } catch (err) {
            lastErr = err;
            const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
            const retryable = code === 'network' || code === 'timeout' || code === 'download_failed' || code === 'not_found';
            if (!retryable || i === urls.length - 1) throw err;
            if (i === 0) invalidateDownloadRouteProbe();
          }
        }
        if (!stagedPreview) throw lastErr ?? new Error('download_failed');
        preview = stagedPreview;
      }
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
  // (preferring local dev workspace, then the active network download route on equal version,
  // while retaining mirror download URLs with identical SHA-256 for automatic failover).
  const marketplaceEntries = useMemo<MarketplaceSourceEntry[]>(() => {
    const byId = new Map<string, MarketplaceSourceEntry>();
    const preferCandidateOnTie = (candidate: MarketplaceSourceEntry, existing: MarketplaceSourceEntry) => {
      if (candidate.isDevWorkspace && !existing.isDevWorkspace) return true;
      if (!candidate.isDevWorkspace && existing.isDevWorkspace) return false;
      const candDomestic = isDomesticPreferredHost(candidate.entry.downloadUrl);
      const existDomestic = isDomesticPreferredHost(existing.entry.downloadUrl);
      if (candDomestic === existDomestic) return false;
      return effectiveRoute === 'cn' ? candDomestic : !candDomestic;
    };
    const consider = (candidate: MarketplaceSourceEntry) => {
      const existing = byId.get(candidate.entry.id);
      if (!existing) {
        byId.set(candidate.entry.id, candidate);
        return;
      }
      const cmp = compareSemver(candidate.entry.version, existing.entry.version);
      if (cmp > 0) {
        byId.set(candidate.entry.id, candidate);
        return;
      }
      if (cmp === 0) {
        const sameHash = candidate.entry.sha256 === existing.entry.sha256;
        if (preferCandidateOnTie(candidate, existing)) {
          const alts = sameHash
            ? Array.from(new Set([
              ...(candidate.alternateDownloadUrls ?? []),
              existing.entry.downloadUrl,
              ...(existing.alternateDownloadUrls ?? []),
            ])).filter(url => url !== candidate.entry.downloadUrl)
            : candidate.alternateDownloadUrls;
          byId.set(candidate.entry.id, { ...candidate, alternateDownloadUrls: alts });
        } else if (sameHash && candidate.entry.downloadUrl !== existing.entry.downloadUrl) {
          const alts = Array.from(new Set([
            ...(existing.alternateDownloadUrls ?? []),
            candidate.entry.downloadUrl,
          ]));
          byId.set(candidate.entry.id, { ...existing, alternateDownloadUrls: alts });
        }
      }
    };
    if (devFeed.index) {
      for (const entry of devFeed.index.plugins) {
        consider({
          entry,
          sourceUrl: DEV_WORKSPACE_SOURCE_URL,
          sourceName: translate('本地开发市场'),
          isDevWorkspace: true,
          signature: resolveRegistryEntrySignature(devFeed.index, entry),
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
          signature: resolveRegistryEntrySignature(feed.index, entry),
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.entry.id.localeCompare(b.entry.id));
  }, [devFeed.index, effectiveRoute, sourceFeeds, sources]);

  const marketplaceById = useMemo(
    () => new Map(marketplaceEntries.map((item) => [item.entry.id, item])),
    [marketplaceEntries],
  );

  const marketIconById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of marketplaceEntries) {
      if (item.entry.icon) map.set(item.entry.id, item.entry.icon);
    }
    return map;
  }, [marketplaceEntries]);

  const normalizedQuery = query.trim().toLowerCase();

  const unifiedPluginRows = useMemo(() => {
    const byId = new Map<string, { id: string; installed?: InstalledPluginInfo; market?: MarketplaceSourceEntry }>();
    for (const installed of plugins) {
      byId.set(installed.manifest.id, {
        id: installed.manifest.id,
        installed,
        market: marketplaceById.get(installed.manifest.id),
      });
    }
    for (const market of marketplaceEntries) {
      if (!byId.has(market.entry.id)) {
        byId.set(market.entry.id, {
          id: market.entry.id,
          market,
        });
      }
    }

    return Array.from(byId.values())
      .filter((row) => {
        if (category === 'installed') {
          if (!row.installed) return false;
        } else {
          const target = row.installed?.manifest ?? row.market?.entry;
          if (!target || !entryMatchesCategory(target, category)) return false;
        }
        if (!normalizedQuery) return true;
        const manifest = row.installed?.manifest;
        const entry = row.market?.entry;
        const capabilities = manifest?.capabilities ?? entry?.capabilities ?? [];
        const haystack = [
          row.id,
          manifest ? resolvePluginDisplayName(manifest, locale) : '',
          entry ? resolveRegistryEntryText(entry, 'name', locale) : '',
          entry ? resolveRegistryEntryText(entry, 'description', locale) : '',
          row.market?.sourceName ?? '',
          ...capabilities.map((cap) => formatCapabilityLabel(cap, locale)),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(normalizedQuery);
      })
      .sort((a, b) => {
        const installedRank = (row: { installed?: InstalledPluginInfo }) => (row.installed ? 0 : 1);
        const supportedRank = (row: { installed?: InstalledPluginInfo; market?: MarketplaceSourceEntry }) => {
          if (row.installed) return 0;
          const platforms = row.market?.entry.platforms;
          return !platforms?.length || platforms.includes(currentPlatform) ? 0 : 1;
        };
        const kindRank = (row: { installed?: InstalledPluginInfo; market?: MarketplaceSourceEntry }) => {
          const target = row.installed?.manifest ?? row.market?.entry;
          return target && isFeaturePluginManifest(target) ? 0 : 1;
        };
        return (
          (installedRank(a) - installedRank(b))
          || (supportedRank(a) - supportedRank(b))
          || (kindRank(a) - kindRank(b))
          || a.id.localeCompare(b.id)
        );
      });
  }, [category, currentPlatform, locale, marketplaceById, marketplaceEntries, normalizedQuery, plugins]);

  const installedCount = plugins.length;
  useEffect(() => {
    if (category === 'installed' && installedCount === 0) {
      setCategory('all');
    }
  }, [category, installedCount]);
  const hasAnyInstalledAuthPlugin = plugins.some((p) => Boolean(p.manifest.auth && p.manifest.auth.type !== 'none'));
  const anyFeedLoading = devFeed.loading || sources.some((source) => sourceFeeds[source.url]?.loading);
  const allRemoteFailed =
    sources.length > 0
    && sources.every((source) => Boolean(sourceFeeds[source.url]?.error))
    && !anyFeedLoading;

  const renderInlineStagedPermissions = (
    preview: StagedPluginPreview,
    prevManifest?: SourcePluginManifest,
  ) => {
    const permDiff = prevManifest ? diffPluginPermissions(prevManifest, preview.manifest) : null;
    const authType = preview.manifest.auth?.type ?? 'none';
    const sig = preview.signatureVerification;
    return (
      <div className="mt-3 space-y-1.5 pt-1 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          {sig.status === 'verified-official' ? (
            <Badge tone="success">
              <Check className="size-3" aria-hidden="true" />
              <span>{translate('官方签名已验证')}</span>
              {sig.keyId && <code className="font-mono text-[11px] opacity-80">{sig.keyId}</code>}
            </Badge>
          ) : sig.status === 'verified-publisher' ? (
            <Badge tone="info">
              <Check className="size-3" aria-hidden="true" />
              <span>{translate('来源签名已验证')}</span>
              {sig.keyId && <code className="font-mono text-[11px] opacity-80">{sig.keyId}</code>}
            </Badge>
          ) : (
            <Badge tone="warning">
              <span>{translate('未签名插件包，安装前请确认来源可信。')}</span>
            </Badge>
          )}
        </div>
        {permDiff && (
          permDiff.hasEscalation ? (
            <div className="space-y-0.5 rounded-lg bg-[var(--plip-warning-soft)] px-2.5 py-1.5 text-[var(--plip-warning-ink)]">
              <p className="font-medium">{translate('本次更新新增了以下权限：')}</p>
              {permDiff.addedCapabilities.length > 0 && (
                <p>{translate('新增能力：{list}', { list: permDiff.addedCapabilities.map((cap) => formatCapabilityLabel(cap, locale)).join('、') })}</p>
              )}
              {permDiff.addedDomains.length > 0 && (
                <p className="break-all">{translate('新增域名：{list}', { list: permDiff.addedDomains.join(', ') })}</p>
              )}
              {permDiff.addedAssetDomains.length > 0 && (
                <p className="break-all">{translate('新增资源域名：{list}', { list: permDiff.addedAssetDomains.join(', ') })}</p>
              )}
              {permDiff.authChanged && (
                <p>{translate('登录方式已变更（{auth}）', { auth: formatAuthTypeLabel(authType) })}</p>
              )}
            </div>
          ) : (
            <p className="font-medium text-[var(--plip-success-ink)]">
              {translate('无新增权限（仅更新脚本或版本）')}
            </p>
          )
        )}
        <div className="space-y-0.5 text-[var(--plip-ink-soft)]">
          <p>{translate('插件 ID：{id}', { id: preview.manifest.id })}</p>
          {preview.manifest.domains.length > 0 && (
            <p className="break-all">
              {translate('允许访问域名：{list}', { list: preview.manifest.domains.join(', ') })}
            </p>
          )}
          {authType !== 'none' && (
            <p>{translate('登录方式：{auth}', { auth: formatAuthTypeLabel(authType) })}</p>
          )}
          {preview.manifest.auth?.type === 'webview-cookies' && preview.manifest.auth.allowBrowserCookieImport && (
            <p>{translate('支持从浏览器同步登录状态')}</p>
          )}
        </div>
      </div>
    );
  };

  const renderInlineConfirmButtons = () => (
    <>
      <button
        type="button"
        disabled={busyId !== null}
        onClick={() => void discardCurrentStaged()}
        data-variant="ghost"
        data-size="sm"
        className="plip-btn plip-nav-hit relative"
      >
        {translate('取消')}
      </button>
      <button
        type="button"
        disabled={busyId !== null}
        onClick={() => void handleConfirmInstall()}
        data-variant="primary"
        data-size="sm"
        className="plip-btn plip-press-control plip-nav-hit relative"
      >
        {busyId === '__install__' ? translate('安装中…') : translate('确认安装')}
      </button>
    </>
  );

  return (
    <SettingsModule
      icon={Grid2x2}
      label={translate('插件市场')}
      titleId="plip-settings-plugins"
      action={
        <SegmentedControl<MarketplaceTab>
          ariaLabel={translate('插件市场')}
          value={activeTab}
          onChange={setActiveTab}
          className="w-auto max-w-full"
          itemClassName="tabular-nums"
          options={[
            { value: 'market', label: translate('插件') },
            { value: 'sources', label: translate('插件源') },
          ]}
        />
      }
    >
        <input
          ref={inputRef}
          type="file"
          accept=".plipx,.zip"
          className="hidden"
          onChange={(event) => void handlePickFile(event)}
        />

        {error && (
          <p role="alert" className="break-words rounded-lg bg-[var(--plip-danger-soft)] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[var(--plip-danger)]">
            {error}
          </p>
        )}
        {!onToast && notice && (
          <p role="status" className="break-words rounded-lg bg-[var(--plip-accent-soft)] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[var(--plip-accent)]">
            {notice}
          </p>
        )}

        {/* ==================== Tab 1: Unified Plugins & Marketplace ==================== */}
        {activeTab === 'market' && (
          <div className="min-w-0 space-y-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 page-desktop:max-w-[34rem]">
              <div className="relative min-w-[10rem] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={translate('搜索插件…')}
                  className="plip-settings-field pl-8"
                />
              </div>
              <button
                type="button"
                disabled={anyFeedLoading}
                onClick={refreshAllFeeds}
                data-variant="secondary"
                data-size="md"
                className="plip-btn plip-press-control plip-nav-hit relative gap-1"
              >
                <RefreshCw className={`size-3.5 ${anyFeedLoading ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
                <span>{translate('刷新')}</span>
              </button>
            </div>

            <div role="group" aria-label={translate('插件')} className="flex flex-wrap items-center gap-1.5">
              {([
                { id: 'all' as MarketplaceCategory, label: translate('全部') },
                ...(installedCount > 0 ? [{ id: 'installed' as MarketplaceCategory, label: translate('已安装') }] : []),
                { id: 'feature' as MarketplaceCategory, label: translate('阅读增强') },
                { id: 'book' as MarketplaceCategory, label: translate('书源') },
                { id: 'media' as MarketplaceCategory, label: translate('媒体源') },
              ]).map((pill) => {
                const active = category === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={active}
                    data-variant="plain"
                    onClick={() => {
                      if (active) return;
                      triggerHaptic('selection');
                      setCategory(pill.id);
                    }}
                    className="plip-chip plip-press-control plip-nav-hit relative"
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>

            {allRemoteFailed && (
              <div className="plip-set-inset-box flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                <p className="min-w-0 flex-1 break-words">
                  {translate('暂时无法连接在线市场，当前仅显示本地插件。')}
                </p>
                <button
                  type="button"
                  disabled={anyFeedLoading}
                  onClick={refreshAllFeeds}
                  data-variant="soft"
                  className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>{translate('重试')}</span>
                </button>
              </div>
            )}

            {unifiedPluginRows.length === 0 ? (
              loading || anyFeedLoading ? (
                <div role="status" className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-[var(--plip-ink-muted)]">
                  <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  <span>{translate('正在加载…')}</span>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2.5 px-3 py-5 text-center text-xs text-[var(--plip-ink-muted)]">
                  <p>{translate('没有匹配的插件。')}</p>
                  {(Boolean(normalizedQuery) || category !== 'all') && (
                    <button
                      type="button"
                      onClick={() => {
                        setQuery('');
                        setCategory('all');
                      }}
                      data-variant="soft"
                      className="plip-btn plip-press-control plip-nav-hit relative"
                    >
                      {translate('清除筛选')}
                    </button>
                  )}
                </div>
              )
            ) : (
              <div className="space-y-4 pt-1.5">
              <div className="plip-set-list" data-dividers="true" data-inset="icon">
                {unifiedPluginRows.map((row) => {
                  const installedRecord = row.installed;
                  const marketItem = row.market;

                  if (installedRecord) {
                    const { manifest } = installedRecord;
                    const enabled = installedRecord.enabled !== false;
                    const displayName = resolvePluginDisplayName(manifest, locale);
                    const busy = busyId === manifest.id;
                    const recoveringThis = busyId === `__recover__:${manifest.id}`;
                    const stagingThis = busyId === `__reg__:${manifest.id}`;
                    const isStagedHere = staged?.manifest.id === manifest.id;
                    const isFeature = isFeaturePluginManifest(manifest);
                    const isSafeMode = isFeature && (safeModeIds.has(manifest.id) || featurePlugins.safeModePlugins.has(manifest.id));
                    const featureLoadError = enabled ? featurePlugins.errors[manifest.id] : undefined;
                    const hasUpdate = Boolean(marketItem && compareSemver(marketItem.entry.version, manifest.version) > 0);
                    const canRepairOrUpdate = Boolean(marketItem && (hasUpdate || featureLoadError));
                    const isTripped = enabled && !isFeature && healthTick >= 0 && getNativePluginRuntime().getHealth(manifest.id) === 'tripped';
                    const supportsAuth = Boolean(manifest.auth && manifest.auth.type !== 'none');
                    const supportsSettings = Boolean(manifest.settings && manifest.settings.length > 0);
                    const iconUrl = installedRecord.iconDataUrl ?? marketItem?.entry.icon ?? marketIconById.get(manifest.id);

                    return (
                      <div
                        key={manifest.id}
                        className={`min-w-0 transition-colors ${
                          isStagedHere
                            ? 'rounded-xl bg-[var(--plip-accent-soft)] p-3'
                            : ''
                        }`}
                      >
                        <div className="flex min-w-0 items-center justify-between gap-3.5 sm:gap-4">
                          <div className={`flex min-w-0 flex-1 items-center gap-3 transition-opacity ${enabled ? '' : 'opacity-60'}`}>
                            <ExternalPluginLogo iconDataUrl={iconUrl} capabilities={manifest.capabilities} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                                <span className="break-words text-[13px] font-medium text-[var(--plip-ink)]">{displayName}</span>
                                <span
                                  className={`shrink-0 text-[11px] tabular-nums ${
                                    hasUpdate ? 'font-medium text-[var(--plip-accent)]' : 'text-[var(--plip-ink-muted)]'
                                  }`}
                                >
                                  {hasUpdate && marketItem ? `v${manifest.version} → v${marketItem.entry.version}` : `v${manifest.version}`}
                                </span>
                                <Badge tone={isFeature ? 'accent' : 'neutral'}>
                                  {isFeature ? translate('阅读增强') : translate('内容源')}
                                </Badge>
                                {!enabled && (
                                  <Badge tone="neutral">
                                    {translate('已停用')}
                                  </Badge>
                                )}
                                {hasUpdate && (
                                  <Badge tone="warning">
                                    {translate('有更新')}
                                  </Badge>
                                )}
                                {isTripped && (
                                  <Badge tone="danger">
                                    {translate('已熔断')}
                                  </Badge>
                                )}
                                {isSafeMode && (
                                  <Badge tone="danger">
                                    {pickText(locale, {
                                      'zh-CN': '安全模式暂停',
                                      'zh-TW': '安全模式暫停',
                                      en: 'Safe-Mode Paused',
                                      ja: 'セーフモード一時停止',
                                    })}
                                  </Badge>
                                )}
                              </div>
                              {isSafeMode ? (
                                <p className="mt-0.5 break-words text-[11px] text-[var(--plip-danger)]">
                                  {pickText(locale, {
                                    'zh-CN': '因连续启动崩溃已暂停加载，可尝试恢复启用。',
                                    'zh-TW': '因連續啟動崩潰已暫停載入，可嘗試恢復啟用。',
                                    en: 'Paused after repeated startup crashes. Resume to retry.',
                                    ja: '連続した起動クラッシュのため一時停止中です。再開して再試行してください。',
                                  })}
                                </p>
                              ) : featureLoadError ? (
                                <p className="mt-0.5 line-clamp-2 text-[11px] leading-[1.45] text-[var(--plip-danger)] [overflow-wrap:anywhere]">
                                  {translate('加载未成功，可尝试重新安装。')}
                                </p>
                              ) : null}
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2.5 sm:gap-3">
                            {isStagedHere ? (
                              renderInlineConfirmButtons()
                            ) : (
                              <>
                                {canRepairOrUpdate && marketItem && (
                                  <button
                                    type="button"
                                    disabled={busyId !== null}
                                    onClick={() => void handleStageCatalogEntry(marketItem)}
                                    data-variant="soft"
                                    className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                                  >
                                    <Download className="size-3" aria-hidden="true" />
                                    <span>
                                      {stagingThis
                                        ? translate('安装中…')
                                        : hasUpdate
                                          ? translate('更新')
                                          : translate('重新安装')}
                                    </span>
                                  </button>
                                )}
                                {isSafeMode && (
                                  <button
                                    type="button"
                                    disabled={busyId !== null}
                                    onClick={() => void handleRecoverSafeMode(manifest.id, displayName, enabled)}
                                    data-variant="soft"
                                    className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                                  >
                                    {recoveringThis ? (
                                      <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                                    ) : (
                                      <Play className="size-3" aria-hidden="true" />
                                    )}
                                    <span>
                                      {recoveringThis
                                        ? pickText(locale, {
                                            'zh-CN': '恢复中…',
                                            'zh-TW': '恢復中…',
                                            en: 'Resuming…',
                                            ja: '再開中…',
                                          })
                                        : pickText(locale, {
                                            'zh-CN': '恢复启用',
                                            'zh-TW': '恢復啟用',
                                            en: 'Resume',
                                            ja: '再開',
                                          })}
                                    </span>
                                  </button>
                                )}
                                {isTripped && (
                                  <button
                                    type="button"
                                    disabled={busyId !== null}
                                    onClick={() => getNativePluginRuntime().resetHealth(manifest.id)}
                                    data-variant="danger"
                                    data-size="sm"
                                    className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                                  >
                                    <RotateCcw className="size-3.5" aria-hidden="true" />
                                    <span>{translate('重置插件状态')}</span>
                                  </button>
                                )}
                                <div className="flex flex-nowrap items-center gap-2.5">
                                  {supportsSettings && (
                                    <>
                                      <button
                                        type="button"
                                        disabled={busyId !== null}
                                        aria-expanded={expandedPanel?.pluginId === manifest.id && expandedPanel.kind === 'settings'}
                                        onClick={() => togglePluginPanel(manifest.id, 'settings')}
                                        className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                                        data-tone={expandedPanel?.pluginId === manifest.id && expandedPanel.kind === 'settings' ? 'primary' : 'muted'}
                                      >
                                        {translate('配置')}
                                      </button>
                                      <span className="plip-slash" aria-hidden="true">/</span>
                                    </>
                                  )}
                                  {supportsAuth && (
                                    <>
                                      <button
                                        type="button"
                                        disabled={busyId !== null}
                                        aria-expanded={expandedPanel?.pluginId === manifest.id && expandedPanel.kind === 'auth'}
                                        onClick={() => togglePluginPanel(manifest.id, 'auth')}
                                        className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                                        data-tone={expandedPanel?.pluginId === manifest.id && expandedPanel.kind === 'auth' ? 'primary' : 'muted'}
                                      >
                                        {translate('账号')}
                                      </button>
                                      <span className="plip-slash" aria-hidden="true">/</span>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    disabled={busyId !== null}
                                    onClick={() => void handleUninstall(manifest.id)}
                                    className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                                    data-tone="danger"
                                  >
                                    {busy ? translate('卸载中…') : translate('卸载')}
                                  </button>
                                </div>
                                <Switch
                                  checked={enabled}
                                  aria-label={translate('启用或停用「{name}」', { name: displayName })}
                                  disabled={busyId !== null}
                                  onCheckedChange={(next) => {
                                    void handleToggleEnabled(manifest.id, next, displayName);
                                  }}
                                  className="ml-2"
                                />
                              </>
                            )}
                          </div>
                        </div>
                        {isStagedHere && staged && renderInlineStagedPermissions(staged, manifest)}
                        {!isStagedHere && expandedPanel?.pluginId === manifest.id && (
                          expandedPanel.kind === 'settings' ? (
                            <PluginSettingsPanel
                              key={`settings:${manifest.id}`}
                              plugin={installedRecord}
                              onClose={() => setExpandedPanel(null)}
                            />
                          ) : (
                            <PluginAuthPanel
                              key={`auth:${manifest.id}`}
                              plugin={installedRecord}
                              onClose={() => setExpandedPanel(null)}
                            />
                          )
                        )}
                      </div>
                    );
                  }

                  if (!marketItem) return null;
                  const { entry } = marketItem;
                  const platformSupported = !entry.platforms?.length || entry.platforms.includes(currentPlatform);
                  const entryName = resolveRegistryEntryText(entry, 'name', locale);
                  const stagingThis = busyId === `__reg__:${entry.id}`;
                  const isStagedHere = staged?.manifest.id === entry.id;
                  const isFeature = isFeaturePluginManifest(entry);

                  return (
                    <div
                      key={entry.id}
                      className={`min-w-0 transition-colors ${
                        isStagedHere
                          ? 'rounded-xl bg-[var(--plip-accent-soft)] p-3'
                          : ''
                      }`}
                    >
                      <div className="flex min-w-0 items-center justify-between gap-3.5 sm:gap-4">
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <ExternalPluginLogo iconDataUrl={entry.icon} capabilities={entry.capabilities} />
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="break-words text-[13px] font-medium text-[var(--plip-ink)]">{entryName}</span>
                            <span className="text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                              v{entry.version}
                            </span>
                            <Badge tone={isFeature ? 'accent' : 'neutral'}>
                              {isFeature ? translate('阅读增强') : translate('内容源')}
                            </Badge>
                            {!platformSupported && (
                              <Badge tone="danger">
                                {translate('该插件不支持当前平台。')}
                              </Badge>
                            )}
                          </div>
                        </div>
                        <div className="flex w-auto shrink-0 items-center justify-end gap-1.5">
                          {isStagedHere ? (
                            renderInlineConfirmButtons()
                          ) : (
                            <button
                              type="button"
                              disabled={busyId !== null || !platformSupported}
                              onClick={() => void handleStageCatalogEntry(marketItem)}
                              data-variant="soft"
                              className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                            >
                              <Download className="size-3" aria-hidden="true" />
                              <span>{stagingThis ? translate('安装中…') : translate('安装')}</span>
                            </button>
                          )}
                        </div>
                      </div>
                      {isStagedHere && staged && renderInlineStagedPermissions(staged)}
                    </div>
                  );
                })}
              </div>

                {hasAnyInstalledAuthPlugin && (
                  <Checkbox
                    checked={clearAuthOnUninstall}
                    onCheckedChange={setClearAuthOnUninstall}
                    label={
                      <span className="text-[12px] text-[var(--plip-ink-muted)]">
                        {translate('卸载时清除登录状态')}
                      </span>
                    }
                    labelClassName="pt-1"
                  />
                )}
              </div>
            )}
          </div>
        )}

        {/* ==================== Tab 2: Marketplace Sources & Manual Install ==================== */}
        {activeTab === 'sources' && (
          <div className="min-w-0 space-y-5">
            {/* Active sources list — clean single-line uniform rows */}
            {!(import.meta.env.DEV && devFeed.index) && sources.length === 0 ? (
              <p className="text-[12px] text-[var(--plip-ink-muted)]">
                {translate('暂无插件源')}
              </p>
            ) : (
              <div className="plip-set-list" data-dividers="true" data-inset="icon">
                {import.meta.env.DEV && devFeed.index && (
                  <div className="flex min-w-0 items-center justify-between gap-3.5 sm:gap-4">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span className="plip-set-app-ico grid" aria-hidden="true">
                        <Globe className="size-full" />
                      </span>
                      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span className="truncate text-[12.5px] font-medium text-[var(--plip-ink)]">
                          {translate('本地开发市场')}
                        </span>
                        <span className="shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                          {devFeed.index.plugins.length}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={devFeed.loading}
                      onClick={() => void loadDevWorkspaceFeed()}
                      className="plip-inline-act plip-nav-hit relative shrink-0 text-[12px] disabled:opacity-50"
                      data-tone="muted"
                    >
                      {translate('刷新')}
                    </button>
                  </div>
                )}
                {sources.map((source) => {
                  const feed = sourceFeeds[source.url];
                  const title = feed?.index?.name ?? source.name ?? derivePluginSourceLabel(source.url);
                  const count = feed?.index?.plugins.length;
                  return (
                    <div key={source.url} className="min-w-0 space-y-1.5">
                      <div className="flex min-w-0 items-center justify-between gap-3.5 sm:gap-4">
                        <div className="flex min-w-0 flex-1 items-center gap-3" title={source.url}>
                          <span className="plip-set-app-ico grid" data-tone="emerald" aria-hidden="true">
                            <Globe className="size-full" />
                          </span>
                          <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                            <span className="truncate text-[12.5px] font-medium text-[var(--plip-ink)]">
                              {title}
                            </span>
                            {count !== undefined && (
                              <span className="shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                                {count}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            disabled={feed?.loading}
                            onClick={() => void loadSourceFeed(source.url, { force: true })}
                            className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                            data-tone="muted"
                          >
                            {translate('刷新')}
                          </button>
                          <span className="plip-slash" aria-hidden="true">/</span>
                          <button
                            type="button"
                            onClick={() => handleRemoveSource(source.url)}
                            className="plip-inline-act plip-nav-hit relative text-[12px]"
                            data-tone="danger"
                          >
                            {translate('移除')}
                          </button>
                        </div>
                      </div>
                      {feed?.error && (
                        <p className="break-words pl-[calc(var(--plip-settings-icon-size,1rem)+0.75rem)] text-[11.5px] leading-relaxed text-[var(--plip-danger)]">{feed.error}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Unified Swiss 2-column controls (stacks cleanly on narrow screens via @container) */}
            <div className="min-w-0 space-y-3.5 pt-1">
              <form onSubmit={(event) => void handleAddSource(event)} className="plip-set-kv">
                <span className="plip-set-kv-label">{translate('添加插件源')}</span>
                <div className="flex min-w-0 items-center gap-2">
                  <input
                    type="text"
                    enterKeyHint="done"
                    value={sourceUrlInput}
                    onChange={(event) => setSourceUrlInput(event.target.value)}
                    placeholder={translate('输入插件源链接')}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    className="plip-settings-field min-w-0 flex-1"
                  />
                  <button
                    type="submit"
                    disabled={busyId !== null || !sourceUrlInput.trim()}
                    data-variant="secondary"
                    data-size="md"
                    className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
                  >
                    {translate('添加')}
                  </button>
                </div>
              </form>

              <form onSubmit={(event) => void handleStageUrl(event)} className="plip-set-kv">
                <span className="plip-set-kv-label">{translate('手动安装')}</span>
                <div className="flex min-w-0 items-center gap-2">
                  <input
                    type="url"
                    inputMode="url"
                    enterKeyHint="go"
                    value={installUrl}
                    onChange={(event) => setInstallUrl(event.target.value)}
                    placeholder={translate('输入 .plipx 链接')}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    className="plip-settings-field min-w-0 flex-1"
                  />
                  <button
                    type="submit"
                    disabled={busyId !== null || !installUrl.trim()}
                    data-variant="secondary"
                    data-size="md"
                    className="plip-btn plip-press-control plip-nav-hit relative shrink-0"
                  >
                    {translate('安装')}
                  </button>
                </div>
              </form>

              <div className="plip-set-row pt-2" data-nowrap="true">
                <button
                  type="button"
                  onClick={handleResetDefaultSources}
                  className="plip-inline-act plip-nav-hit relative text-[12px]"
                  data-tone="muted"
                >
                  {translate('恢复默认')}
                </button>
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => inputRef.current?.click()}
                  data-variant="soft"
                  className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                >
                  <Upload className="size-3.5" aria-hidden="true" />
                  <span>{busyId === '__stage__' || busyId === '__install__' ? translate('安装中…') : translate('本地安装')}</span>
                </button>
              </div>
              {staged && (() => {
                const prevManifest = installedById.get(staged.manifest.id)?.manifest;
                const isFeature = isFeaturePluginManifest(staged.manifest);
                return (
                  <div className="min-w-0 rounded-xl bg-[var(--plip-accent-soft)] p-3">
                    <div className="flex min-w-0 flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <ExternalPluginLogo
                          iconDataUrl={staged.iconDataUrl ?? marketIconById.get(staged.manifest.id)}
                          capabilities={staged.manifest.capabilities}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="break-words text-[13px] font-semibold text-[var(--plip-ink)]">
                              {resolvePluginDisplayName(staged.manifest, locale)}
                            </span>
                            <Badge tone="neutral" size="sm" className="tabular-nums">
                              {prevManifest ? `v${prevManifest.version} → v${staged.manifest.version}` : `v${staged.manifest.version}`}
                            </Badge>
                            <Badge tone={isFeature ? 'accent' : 'neutral'}>
                              {isFeature ? translate('阅读增强') : translate('内容源')}
                            </Badge>
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {staged.manifest.capabilities.map((cap) => (
                              <Badge key={cap} tone="neutral" size="sm">
                                {formatCapabilityLabel(cap, locale)}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      </div>
                      <div className="flex w-full shrink-0 items-center justify-end gap-1.5 sm:w-auto">
                        {renderInlineConfirmButtons()}
                      </div>
                    </div>
                    {renderInlineStagedPermissions(staged, prevManifest)}
                  </div>
                );
              })()}
            </div>
          </div>
        )}
    </SettingsModule>
  );
}
