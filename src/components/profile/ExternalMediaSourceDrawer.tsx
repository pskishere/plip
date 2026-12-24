import { useCallback, useEffect, useRef, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import { normalizeExternalMediaUrl } from '../../core/plugins/mediaBookBuilder';
import {
  matchUrlPattern,
  normalizeSourceError,
  resolvePluginDisplayName,
  type MediaChannelPlaylistItem,
  type MediaSubscriptionItem,
} from '../../core/plugins/sourceProtocol';
import {
  getNativePluginRuntime,
  type InstalledPluginInfo,
} from '../../lib/native/pluginHost';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { Download, Layers, Loader2, RefreshCw, RotateCcw, UserRound } from '../icons/IconfontIcons';

export function ExternalMediaSourceDrawer({
  plugin,
  authVersion,
  onClose,
  onImportMediaUrl,
  onOpenAuth,
}: {
  plugin: InstalledPluginInfo;
  authVersion?: number;
  onClose: () => void;
  onImportMediaUrl?: (url: string, openAfterImport?: boolean) => Promise<unknown>;
  onOpenAuth?: () => void;
}) {
  const locale = useLocale();
  const { manifest } = plugin;
  const displayName = resolvePluginDisplayName(manifest, locale);
  const supportsCollections = manifest.capabilities.includes('media-collection');
  const [followingSupported, setFollowingSupported] = useState(true);
  const [tab, setTab] = useState<'link' | 'following'>('link');
  const [urlInput, setUrlInput] = useState('');
  const [busyUrl, setBusyUrl] = useState<string | null>(null);
  const [subsLoading, setSubsLoading] = useState(false);
  const [subs, setSubs] = useState<MediaSubscriptionItem[] | null>(null);
  const [expandedChannelId, setExpandedChannelId] = useState<string | null>(null);
  const [playlistsByChannel, setPlaylistsByChannel] = useState<Record<string, MediaChannelPlaylistItem[]>>({});
  const [channelLoadingId, setChannelLoadingId] = useState<string | null>(null);
  const [tripped, setTripped] = useState(() => getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
  const [authNeeded, setAuthNeeded] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const subsSeqRef = useRef(0);
  const channelReqRef = useRef(0);
  const prevAuthVersionRef = useRef(authVersion);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const followingSupportedRef = useRef(followingSupported);
  followingSupportedRef.current = followingSupported;

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    const syncHealth = () => setTripped(runtime.getHealth(manifest.id) === 'tripped');
    syncHealth();
    return runtime.subscribe(syncHealth);
  }, [manifest.id]);

  useEffect(() => {
    return () => {
      subsSeqRef.current += 1;
      channelReqRef.current += 1;
    };
  }, []);

  const handleImportUrl = async (targetUrl: string) => {
    const trimmed = targetUrl.trim();
    if (!trimmed || !onImportMediaUrl || busyUrl !== null) return;
    const normalizedUrl = normalizeExternalMediaUrl(trimmed);
    const patterns = manifest.urlMatchPatterns ?? [];
    if (!normalizedUrl || !patterns.some((pattern) => matchUrlPattern(pattern, normalizedUrl))) {
      setAuthNeeded(false);
      setNotice('');
      setError(translate('该链接不符合当前插件的匹配规则。'));
      return;
    }
    setBusyUrl(trimmed);
    setError('');
    setNotice('');
    setAuthNeeded(false);
    try {
      await onImportMediaUrl(normalizedUrl, false);
      setNotice(translate('已通过插件导入到书架。'));
      if (trimmed === urlInput.trim()) setUrlInput('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAuthRequired =
        (err as { code?: string } | null)?.code === 'auth_required'
        || normalizeSourceError(err) === 'auth_required';
      setTripped(getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
      setAuthNeeded(isAuthRequired);
      setError(
        msg === 'plugin_tripped'
          ? translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。')
          : msg || translate('媒体源暂时无法访问，请稍后重试。'),
      );
    } finally {
      setBusyUrl(null);
    }
  };

  const loadSubscriptions = useCallback(async () => {
    const seq = ++subsSeqRef.current;
    setSubsLoading(true);
    setError('');
    setNotice('');
    setAuthNeeded(false);
    setPlaylistsByChannel({});
    setExpandedChannelId(null);
    channelReqRef.current += 1;
    setChannelLoadingId(null);
    try {
      const runtime = getNativePluginRuntime();
      await runtime.refresh();
      const list = await runtime.listMediaSubscriptions(manifest.id);
      if (subsSeqRef.current !== seq) return;
      setSubs(list);
      setTripped(false);
    } catch (err) {
      if (subsSeqRef.current !== seq) return;
      const raw = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string } | null)?.code;
      setTripped(getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
      if (raw === 'method_not_found' || code === 'method_not_found') {
        setFollowingSupported(false);
        setTab('link');
        setSubs(null);
        setError('');
        return;
      }
      if (raw === 'plugin_tripped') {
        setError(translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。'));
      } else if (code === 'auth_required' || normalizeSourceError(err) === 'auth_required') {
        setAuthNeeded(true);
        setError(translate('该媒体源需要登录后才能读取关注频道。'));
      } else {
        setError(translate('读取关注频道失败，请稍后重试。'));
      }
    } finally {
      if (subsSeqRef.current === seq) setSubsLoading(false);
    }
  }, [manifest.id]);

  useEffect(() => {
    if (authVersion === undefined || authVersion === prevAuthVersionRef.current) return;
    prevAuthVersionRef.current = authVersion;
    setAuthNeeded(false);
    setError('');
    setPlaylistsByChannel({});
    setExpandedChannelId(null);
    channelReqRef.current += 1;
    setChannelLoadingId(null);
    setSubs(null);
    if (tabRef.current === 'following' && followingSupportedRef.current) {
      void loadSubscriptions();
    }
  }, [authVersion, loadSubscriptions]);

  const loadChannelPlaylists = async (channel: MediaSubscriptionItem) => {
    if (expandedChannelId === channel.externalId) {
      channelReqRef.current += 1;
      setChannelLoadingId(null);
      setExpandedChannelId(null);
      return;
    }
    setExpandedChannelId(channel.externalId);
    if (playlistsByChannel[channel.externalId]) {
      channelReqRef.current += 1;
      setChannelLoadingId(null);
      return;
    }
    const reqId = ++channelReqRef.current;
    setChannelLoadingId(channel.externalId);
    setError('');
    setAuthNeeded(false);
    try {
      const runtime = getNativePluginRuntime();
      const list = await runtime.listMediaChannelPlaylists(manifest.id, channel.url);
      if (channelReqRef.current !== reqId) return;
      setPlaylistsByChannel((prev) => ({ ...prev, [channel.externalId]: list }));
      setTripped(false);
    } catch (err) {
      if (channelReqRef.current !== reqId) return;
      const raw = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string } | null)?.code;
      setExpandedChannelId((current) => (current === channel.externalId ? null : current));
      setTripped(getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
      if (raw === 'plugin_tripped') {
        setError(translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。'));
      } else if (code === 'auth_required' || normalizeSourceError(err) === 'auth_required') {
        setAuthNeeded(true);
        setError(translate('该媒体源需要登录后才能读取关注频道。'));
      } else {
        setError(translate('读取该频道播放列表失败，请稍后重试。'));
      }
    } finally {
      if (channelReqRef.current === reqId) setChannelLoadingId(null);
    }
  };

  return (
    <Drawer label={displayName} width="sm:max-w-xl" onClose={onClose}>
      <DrawerHeader
        title={`${displayName} · v${manifest.version}`}
        icon={<Layers className="size-4 text-[var(--plip-accent)]" />}
        onClose={onClose}
      />

      <div className="flex items-center justify-between gap-2 border-b border-[var(--plip-border)] px-4 py-2.5">
        <div className="flex flex-1 items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] p-1">
          <button
            type="button"
            onClick={() => setTab('link')}
            className={`h-6 flex-1 cursor-pointer rounded-md text-xs font-medium transition ${
              tab === 'link'
                ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs'
                : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
            }`}
          >
            {translate('链接导入')}
          </button>
          {supportsCollections && followingSupported && (
            <button
              type="button"
              onClick={() => {
                setTab('following');
                if (subs === null) void loadSubscriptions();
              }}
              className={`h-6 flex-1 cursor-pointer rounded-md text-xs font-medium transition ${
                tab === 'following'
                  ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs'
                  : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
              }`}
            >
              {translate('关注频道')}
            </button>
          )}
        </div>
        {onOpenAuth && (
          <button
            type="button"
            onClick={onOpenAuth}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            <UserRound className="size-3.5" aria-hidden="true" />
            <span>{translate('账号')}</span>
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 text-xs">
        {error && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--plip-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--plip-danger)]">
            <span>{error}</span>
            <div className="flex items-center gap-1.5">
              {authNeeded && onOpenAuth && (
                <button
                  type="button"
                  onClick={onOpenAuth}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink)]"
                >
                  <UserRound className="size-3" aria-hidden="true" />
                  <span>{translate('登录')}</span>
                </button>
              )}
              {tripped && (
                <button
                  type="button"
                  onClick={() => {
                    getNativePluginRuntime().resetHealth(manifest.id);
                    setTripped(false);
                    setError('');
                  }}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink)]"
                >
                  <RotateCcw className="size-3" aria-hidden="true" />
                  <span>{translate('重置插件状态')}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {notice && (
          <p role="status" className="rounded-xl bg-[var(--plip-accent-soft)]/60 px-3 py-2 text-[11.5px] text-[var(--plip-accent)]">
            {notice}
          </p>
        )}

        {tab === 'link' ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void handleImportUrl(urlInput);
            }}
            className="space-y-2.5"
          >
            <input
              data-drawer-autofocus
              type="text"
              inputMode="url"
              value={urlInput}
              onChange={(event) => setUrlInput(event.target.value)}
              placeholder={translate('输入该插件支持的媒体或合集 HTTPS 链接…')}
              spellCheck={false}
              className="h-9 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-3 text-xs text-[var(--plip-ink)] outline-none focus:border-[var(--plip-accent)] placeholder:text-[var(--plip-ink-muted)]"
            />
            {Boolean(manifest.urlMatchPatterns?.length) && (
              <p className="text-[11px] text-[var(--plip-ink-muted)]">
                {translate('匹配规则：{list}', { list: manifest.urlMatchPatterns!.join(', ') })}
              </p>
            )}
            <button
              type="submit"
              disabled={busyUrl !== null || !urlInput.trim() || !onImportMediaUrl}
              className="inline-flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {busyUrl !== null
                ? <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                : <Download className="size-3.5" aria-hidden="true" />}
              <span>{busyUrl !== null ? translate('导入中…') : translate('加入书架')}</span>
            </button>
          </form>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-end">
              <button
                type="button"
                disabled={subsLoading}
                onClick={() => void loadSubscriptions()}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
              >
                <RefreshCw className={`size-3 ${subsLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>{translate('刷新')}</span>
              </button>
            </div>

            {subsLoading && !subs ? (
              <p className="py-6 text-center text-xs text-[var(--plip-ink-muted)]">{translate('正在读取关注频道…')}</p>
            ) : subs && subs.length === 0 ? (
              <p className="rounded-xl bg-[var(--plip-surface-muted)]/50 px-3 py-6 text-center text-xs text-[var(--plip-ink-muted)]">
                {translate('暂无关注频道。')}
              </p>
            ) : subs ? (
              <ul className="space-y-1.5">
                {subs.map((channel) => {
                  const expanded = expandedChannelId === channel.externalId;
                  const playlists = playlistsByChannel[channel.externalId];
                  const loadingPlaylists = channelLoadingId === channel.externalId;
                  return (
                    <li
                      key={channel.externalId}
                      className="space-y-2 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/30 p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-semibold text-[var(--plip-ink)]">{channel.title}</p>
                          {channel.handle && (
                            <p className="truncate text-[10.5px] text-[var(--plip-ink-muted)]">{channel.handle}</p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyUrl !== null || !onImportMediaUrl}
                            onClick={() => void handleImportUrl(channel.url)}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                          >
                            {busyUrl === channel.url && <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" />}
                            <span>{busyUrl === channel.url ? translate('导入中…') : translate('导入频道')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void loadChannelPlaylists(channel)}
                            className="h-7 shrink-0 cursor-pointer rounded-lg bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
                          >
                            {loadingPlaylists
                              ? translate('正在加载…')
                              : expanded
                                ? translate('收起播放列表')
                                : translate('查看播放列表')}
                          </button>
                        </div>
                      </div>

                      {expanded && playlists && (
                        playlists.length === 0 ? (
                          <p className="text-[11px] text-[var(--plip-ink-muted)]">{translate('该频道暂无公开播放列表。')}</p>
                        ) : (
                          <ul className="space-y-1 border-t border-[var(--plip-border)]/60 pt-2">
                            {playlists.map((pl) => {
                              const importing = busyUrl === pl.url;
                              return (
                                <li
                                  key={pl.externalId}
                                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--plip-surface)]/80 px-2.5 py-1.5"
                                >
                                  <div className="min-w-0 flex-1">
                                    <p className="truncate text-[11.5px] font-medium text-[var(--plip-ink)]">{pl.title}</p>
                                    {typeof pl.itemCount === 'number' && (
                                      <p className="text-[10px] text-[var(--plip-ink-muted)]">
                                        {pl.itemCount} {translate('个条目')}
                                      </p>
                                    )}
                                  </div>
                                  <button
                                    type="button"
                                    disabled={busyUrl !== null || !onImportMediaUrl}
                                    onClick={() => void handleImportUrl(pl.url)}
                                    className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-[var(--plip-accent-soft)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                                  >
                                    {importing && <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" />}
                                    <span>{importing ? translate('导入中…') : translate('导入合集')}</span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        )}
      </div>
    </Drawer>
  );
}
