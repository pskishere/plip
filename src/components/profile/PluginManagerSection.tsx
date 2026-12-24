import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  compareSemver,
  normalizePublicHttpsUrl,
  resolveRegistryEntryText,
  type PluginRegistryEntry,
  type PluginRegistryIndex,
  type SavedPluginSource,
} from '../../core/plugins/pluginRegistry';
import { diffPluginPermissions, resolvePluginText } from '../../core/plugins/sourceProtocol';
import {
  commitStagedPlugin,
  discardStagedPlugin,
  fetchPluginRegistry,
  getNativePluginRuntime,
  listInstalledPlugins,
  loadSavedPluginSources,
  rollbackPlugin,
  saveSavedPluginSources,
  stagePluginArchive,
  stagePluginUrl,
  uninstallPlugin,
  type InstalledPluginInfo,
  type StagedPluginPreview,
} from '../../lib/native/pluginHost';
import { MotionPresence } from '../common/MotionPresence';
import { Check, Download, Layers, Plus, RefreshCw, RotateCcw, Search, Trash2, Upload, UserRound } from '../icons/IconfontIcons';
import { ExternalBookSourceDrawer, type ExternalBookImportMeta } from './ExternalBookSourceDrawer';
import { ExternalMediaSourceDrawer } from './ExternalMediaSourceDrawer';
import { PluginAuthDrawer } from './PluginAuthDrawer';
import { SettingsModule } from './SettingsModule';

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;

export function PluginManagerSection({
  onImportExternalBook,
  onImportExternalMediaUrl,
}: {
  onImportExternalBook?: (file: File, meta?: ExternalBookImportMeta) => Promise<void>;
  onImportExternalMediaUrl?: (url: string, openAfterImport?: boolean) => Promise<unknown>;
}) {
  const locale = useLocale();
  const inputRef = useRef<HTMLInputElement>(null);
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
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const installedById = useMemo(
    () => new Map(plugins.map((entry) => [entry.manifest.id, entry.manifest])),
    [plugins],
  );

  const loadSourceFeed = useCallback(async (url: string) => {
    setSourceFeeds((prev) => ({ ...prev, [url]: { ...prev[url], loading: true, error: undefined } }));
    try {
      const index = await fetchPluginRegistry(url);
      setSourceFeeds((prev) => ({ ...prev, [url]: { loading: false, index } }));
      setSources((prev) => {
        const next = prev.map((item) => (item.url === url && item.name !== index.name ? { ...item, name: index.name } : item));
        saveSavedPluginSources(next);
        return next;
      });
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : 'network';
      setSourceFeeds((prev) => ({
        ...prev,
        [url]: { ...prev[url], loading: false, error: translate('读取插件源失败：{code}', { code }) },
      }));
    }
  }, []);

  const initialSourcesRef = useRef(sources);
  useEffect(() => {
    for (const source of initialSourcesRef.current) {
      void loadSourceFeed(source.url);
    }
  }, [loadSourceFeed]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setPlugins(await listInstalledPlugins());
      setError('');
    } catch {
      setError(translate('读取已安装插件失败。'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const discardCurrentStaged = useCallback(async (stageId?: string) => {
    const id = stageId ?? staged?.stageId;
    setStaged(null);
    if (id) {
      await discardStagedPlugin(id).catch(() => {});
    }
  }, [staged?.stageId]);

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
      if (staged) await discardStagedPlugin(staged.stageId).catch(() => {});
      const bytes = new Uint8Array(await file.arrayBuffer());
      const preview = await stagePluginArchive(bytes, expectedSha256 || undefined);
      setStaged(preview);
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(code
        ? translate('插件安装失败：{code}', { code })
        : translate('插件安装失败，请检查插件包格式。'));
    } finally {
      setBusyId(null);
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
      if (staged) await discardStagedPlugin(staged.stageId).catch(() => {});
      const preview = await stagePluginUrl(url, expectedSha256 || undefined);
      setStaged(preview);
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(code
        ? translate('插件安装失败：{code}', { code })
        : translate('插件安装失败，请检查插件包格式。'));
    } finally {
      setBusyId(null);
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
      setStaged(null);
      setInstallUrl('');
      setExpectedSha256('');
      const runtime = getNativePluginRuntime();
      runtime.invalidate(manifest.id);
      void runtime.refresh().catch(() => {});
      setNotice(translate('已安装插件「{name}」v{version}', {
        name: resolvePluginText(manifest.name, locale, manifest.locales),
        version: manifest.version,
      }));
      await refresh();
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(code
        ? translate('插件安装失败：{code}', { code })
        : translate('插件安装失败，请检查插件包格式。'));
    } finally {
      setBusyId(null);
    }
  };

  const handleRollback = async (pluginId: string) => {
    setBusyId(pluginId);
    setError('');
    setNotice('');
    try {
      const manifest = await rollbackPlugin(pluginId);
      const runtime = getNativePluginRuntime();
      runtime.invalidate(pluginId);
      void runtime.refresh().catch(() => {});
      setNotice(translate('已回滚至 v{version}', { version: manifest.version }));
      await refresh();
    } catch {
      setError(translate('回滚失败。'));
    } finally {
      setBusyId(null);
    }
  };

  const handleUninstall = async (pluginId: string) => {
    setBusyId(pluginId);
    setError('');
    setNotice('');
    try {
      await uninstallPlugin(pluginId, { clearAuth: clearAuthOnUninstall });
      const runtime = getNativePluginRuntime();
      runtime.invalidate(pluginId);
      void runtime.refresh().catch(() => {});
      if (searchPlugin?.manifest.id === pluginId) setSearchPlugin(null);
      if (mediaPlugin?.manifest.id === pluginId) setMediaPlugin(null);
      if (authPlugin?.manifest.id === pluginId) setAuthPlugin(null);
      setNotice(translate('已卸载插件，已导入的书籍与合集仍保留在书架中。'));
      await refresh();
    } catch {
      setError(translate('卸载失败。'));
    } finally {
      setBusyId(null);
    }
  };

  const handleAddSource = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busyId !== null) return;
    const normalized = normalizePublicHttpsUrl(sourceUrlInput);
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
        { url: normalized, name: index.name, addedAt: Date.now() },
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
      setBusyId(null);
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

  const handleStageFromRegistry = async (entry: PluginRegistryEntry) => {
    if (busyId !== null) return;
    setBusyId(`__reg__:${entry.id}`);
    setError('');
    setNotice('');
    try {
      if (staged) await discardStagedPlugin(staged.stageId).catch(() => {});
      const preview = await stagePluginUrl(entry.downloadUrl, entry.sha256);
      setStaged(preview);
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(code
        ? translate('插件安装失败：{code}', { code })
        : translate('插件安装失败，请检查插件包格式。'));
    } finally {
      setBusyId(null);
    }
  };

  const stagedAuthType = staged?.manifest.auth?.type ?? 'none';

  return (
    <>
      <SettingsModule
        icon={Layers}
        label={translate('扩展插件')}
        titleId="plip-settings-plugins"
        action={
          <>
            <input
              ref={inputRef}
              type="file"
              accept=".plipx,.zip"
              className="hidden"
              onChange={(event) => void handlePickFile(event)}
            />
            <button
              type="button"
              disabled={busyId !== null}
              onClick={() => inputRef.current?.click()}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
            >
              <Upload className="size-3.5" aria-hidden="true" />
              <span>{busyId === '__stage__' || busyId === '__install__' ? translate('安装中…') : translate('安装插件包')}</span>
            </button>
          </>
        }
      >
        <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
          {translate('仅运行经过校验的 .plipx 内容源包（书源 / 媒体源），插件无法直接访问私钥、数据库或私密书架。')}
        </p>

        {/* Install from HTTPS URL + optional SHA-256 verification */}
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

        {/* Pre-install permission confirmation card */}
        {staged && (() => {
          const prevManifest = installedById.get(staged.manifest.id);
          const permDiff = prevManifest ? diffPluginPermissions(prevManifest, staged.manifest) : null;
          return (
          <div className="space-y-2 rounded-xl border border-[var(--plip-accent)]/40 bg-[var(--plip-accent-soft)]/25 p-3 text-[11.5px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-[var(--plip-ink)]">
                {prevManifest ? translate('确认更新权限') : translate('确认安装权限')} · {resolvePluginText(staged.manifest.name, locale, staged.manifest.locales)}{' '}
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
                    <p>{translate('登录认证配置已变更（{auth}）', { auth: stagedAuthType })}</p>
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
              <p>{translate('登录方式：{auth}', { auth: stagedAuthType })}</p>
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

        {loading ? (
          <p className="text-xs text-[var(--plip-ink-muted)]">{translate('正在加载…')}</p>
        ) : plugins.length === 0 ? (
          <p className="rounded-xl bg-[var(--plip-surface-muted)]/50 px-3 py-3 text-xs text-[var(--plip-ink-muted)]">
            {translate('暂未安装外部内容源插件。')}
          </p>
        ) : (
          <div className="space-y-2">
            <ul className="space-y-1.5">
              {plugins.map((entry) => {
                const { manifest, hasBackup } = entry;
                const displayName = resolvePluginText(manifest.name, locale, manifest.locales);
                const busy = busyId === manifest.id;
                const canSearchBooks = manifest.capabilities.includes('book-search');
                const canResolveMedia =
                  manifest.capabilities.includes('media-resolve')
                  || manifest.capabilities.includes('media-collection');
                const supportsAuth = Boolean(manifest.auth && manifest.auth.type !== 'none');
                return (
                  <li
                    key={manifest.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--plip-ink)]">{displayName}</span>
                        <span className="shrink-0 rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                          v{manifest.version}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-[10.5px] text-[var(--plip-ink-muted)]">
                        {manifest.id} · {manifest.domains.slice(0, 3).join(', ')}
                        {manifest.domains.length > 3 ? ` +${manifest.domains.length - 3}` : ''}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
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
                  </li>
                );
              })}
            </ul>
            <label className="flex cursor-pointer items-center gap-2 text-[11px] text-[var(--plip-ink-muted)]">
              <input
                type="checkbox"
                checked={clearAuthOnUninstall}
                onChange={(event) => setClearAuthOnUninstall(event.target.checked)}
                className="accent-[var(--plip-accent)]"
              />
              <span>{translate('卸载时同时清除该插件保存的登录 Cookie')}</span>
            </label>
          </div>
        )}

        {/* Decentralized third-party plugin source subscriptions (registry.json) */}
        <div className="space-y-2 border-t border-[var(--plip-border)]/70 pt-3">
          <div className="text-xs font-semibold text-[var(--plip-ink)]">
            {translate('插件源（registry.json）')}
          </div>
          <form onSubmit={(event) => void handleAddSource(event)} className="grid gap-1.5 sm:grid-cols-[1fr_auto]">
            <input
              type="url"
              value={sourceUrlInput}
              onChange={(event) => setSourceUrlInput(event.target.value)}
              placeholder={translate('输入第三方插件源 https://…/registry.json 链接')}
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

          {sources.length === 0 ? (
            <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
              {translate('尚未添加插件源。可添加第三方托管的 registry.json 以浏览并一键更新插件。')}
            </p>
          ) : (
            <div className="space-y-2">
              {sources.map((source) => {
                const feed = sourceFeeds[source.url];
                const title = feed?.index?.name ?? source.name ?? source.url;
                return (
                  <div
                    key={source.url}
                    className="space-y-2 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/25 p-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-semibold text-[var(--plip-ink)]">{title}</div>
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

                    {feed?.index && (
                      feed.index.plugins.length === 0 ? (
                        <p className="text-[11px] text-[var(--plip-ink-muted)]">{translate('暂无可用插件。')}</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {feed.index.plugins.map((entry) => {
                            const installed = installedById.get(entry.id);
                            const hasUpdate = Boolean(installed && compareSemver(entry.version, installed.version) > 0);
                            const upToDate = Boolean(installed && !hasUpdate);
                            const entryName = resolveRegistryEntryText(entry, 'name', locale);
                            const entryDesc = resolveRegistryEntryText(entry, 'description', locale);
                            const stagingThis = busyId === `__reg__:${entry.id}`;
                            return (
                              <li
                                key={`${source.url}:${entry.id}`}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--plip-surface)]/80 px-2.5 py-2"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate text-xs font-medium text-[var(--plip-ink)]">{entryName}</span>
                                    <span className="shrink-0 rounded bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                                      {hasUpdate && installed ? `v${installed.version} → v${entry.version}` : `v${entry.version}`}
                                    </span>
                                  </div>
                                  {entryDesc && (
                                    <p className="mt-0.5 truncate text-[10.5px] text-[var(--plip-ink-soft)]">{entryDesc}</p>
                                  )}
                                  <p className="mt-0.5 truncate text-[10px] text-[var(--plip-ink-muted)]">
                                    {entry.id} · {entry.capabilities.join(', ')}
                                  </p>
                                </div>
                                {upToDate ? (
                                  <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-[11px] text-[var(--plip-ink-muted)]">
                                    <Check className="size-3" aria-hidden="true" />
                                    <span>{translate('已安装')}</span>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={busyId !== null}
                                    onClick={() => void handleStageFromRegistry(entry)}
                                    className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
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
                              </li>
                            );
                          })}
                        </ul>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SettingsModule>

      <MotionPresence>
        {searchPlugin && (
          <ExternalBookSourceDrawer
            key={searchPlugin.manifest.id}
            plugin={searchPlugin}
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
            onClose={() => setAuthPlugin(null)}
          />
        )}
      </MotionPresence>
    </>
  );
}
