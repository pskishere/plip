import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  normalizeExternalMediaUrl,
  type ResolvedPluginCollection,
  type ResolvedPluginMedia,
} from '../../core/plugins/mediaBookBuilder';
import {
  matchUrlPattern,
  normalizeSourceError,
  resolvePluginDisplayName,
  resolvePluginText,
  type MediaChannelPlaylistItem,
  type MediaSubscriptionItem,
} from '../../core/plugins/sourceProtocol';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../../lib/media/mediaSourceIdentity';
import { hasMacOverlayTitlebar, isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import {
  clearPluginAuthCookies,
  clearPluginSession,
  fetchPluginAsset,
  getNativePluginRuntime,
  importPluginBrowserCookies,
  openMacosPrivacySettings,
  openPluginWebviewLogin,
  type InstalledPluginInfo,
} from '../../lib/native/pluginHost';
import {
  tryBuildPluginMediaBookWithTrack,
  tryPreviewPluginMediaUrl,
  type PluginMediaPreviewOutcome,
} from '../../lib/native/pluginMediaImport';
import { formatClockShort } from '../../lib/utils/clock';
import { normalizeImageUrl } from '../../lib/utils/imageUrl';
import type { ParsedBookResult } from '../../types/book';
import { Checkbox } from '../common/Checkbox';
import { useMotionClosing } from '../common/MotionPresence';
import { NavBackButton } from '../common/NavBackButton';
import { PluginGlyph } from '../common/PluginGlyph';
import { SegmentedControl } from '../common/SegmentedControl';
import { YoutubeIcon } from '../icons/YoutubeIcon';
import { ChevronDown, Layers, Link2, Loader2, RefreshCw, RotateCcw, Search, UserRound, X } from '../icons/IconfontIcons';

function LinkMark({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return <Link2 className={className} aria-hidden="true" />;
}

export interface ExternalMediaSourceDrawerProps {
  plugin: InstalledPluginInfo;
  onClose: () => void;
  onSaveMediaBook?: (parsed: ParsedBookResult, cuesCount: number) => Promise<void>;
  onSaveMediaCollection?: (params: {
    pluginId: string;
    sourceUrl: string;
    collection: ResolvedPluginCollection;
    coverDataUrl?: string;
    selectedItemIds: string[];
  }) => Promise<void>;
  onImportMediaUrl?: (url: string, openAfterImport?: boolean) => Promise<unknown>;
}

/**
 * Unified drawer for external `.plipx` media source plugins (such as `plip.youtube`),
 * restoring the original two-step resolve → preview → subtitle/item selection UX and
 * searchable subscriptions view with inline sign-in (no nested secondary drawer).
 */
export function ExternalMediaSourceDrawer({
  plugin,
  onClose,
  onSaveMediaBook,
  onSaveMediaCollection,
  onImportMediaUrl,
}: ExternalMediaSourceDrawerProps) {
  const closing = useMotionClosing();
  const locale = useLocale();
  const { manifest } = plugin;
  const auth = manifest.auth;
  const isYoutube = manifest.id === YOUTUBE_SOURCE_PLUGIN_ID;
  const isMobileRuntime = isIosRuntime() || isAndroidRuntime();
  const isMacDesktop = hasMacOverlayTitlebar();
  const displayName = resolvePluginDisplayName(manifest, locale);
  const drawerTitle = isYoutube ? translate('导入 YouTube') : displayName;
  const supportsCollections = manifest.capabilities.includes('media-collection');
  const supportsSubtitles = manifest.capabilities.includes('media-subtitles');
  const supportsAuth = Boolean(auth && auth.type !== 'none');

  const [tab, setTab] = useState<'link' | 'following'>('link');
  const [followingSupported, setFollowingSupported] = useState(supportsCollections);
  const [pageScrolled, setPageScrolled] = useState(false);
  const pageTopInset = 'plip-safe-top';

  useEffect(() => {
    if (closing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      if (document.querySelector('[role="listbox"], [role="menu"], .plip-menu, [data-app-drawer], [role="dialog"]')) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closing, onClose]);

  // Link tab state
  const [urlInput, setUrlInput] = useState('');
  const [resolving, setResolving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [status, setStatus] = useState('');
  const [preview, setPreview] = useState<PluginMediaPreviewOutcome | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [channelPlaylists, setChannelPlaylists] = useState<MediaChannelPlaylistItem[] | null>(null);
  const [channelPlaylistsBusy, setChannelPlaylistsBusy] = useState(false);

  // Following tab state
  const [subsQuery, setSubsQuery] = useState('');
  const [subsLoading, setSubsLoading] = useState(false);
  const [subs, setSubs] = useState<MediaSubscriptionItem[] | null>(null);
  const [subAvatars, setSubAvatars] = useState<Record<string, string>>({});
  const [expandedChannelId, setExpandedChannelId] = useState<string | null>(null);
  const [playlistsByChannel, setPlaylistsByChannel] = useState<Record<string, MediaChannelPlaylistItem[]>>({});
  const [channelLoadingId, setChannelLoadingId] = useState<string | null>(null);
  const [busySubUrl, setBusySubUrl] = useState<string | null>(null);

  // Inline sign-in state (never opens a nested secondary drawer)
  const [authBusy, setAuthBusy] = useState<'login' | 'browser' | 'logout' | null>(null);
  const [authFormValues, setAuthFormValues] = useState<Record<string, string>>({});
  const [authHint, setAuthHint] = useState('');
  const [browserPermissionDenied, setBrowserPermissionDenied] = useState(false);
  const [probingBrowser, setProbingBrowser] = useState(false);

  // Shared status
  const [tripped, setTripped] = useState(() => getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
  const [authNeeded, setAuthNeeded] = useState(false);
  const [error, setError] = useState('');

  const reqSeqRef = useRef(0);
  const subsSeqRef = useRef(0);
  const channelReqRef = useRef(0);
  const signedOutRef = useRef(false);
  const autoBrowserTriedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      subsSeqRef.current += 1;
      channelReqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    const syncHealth = () => setTripped(runtime.getHealth(manifest.id) === 'tripped');
    syncHealth();
    return runtime.subscribe(syncHealth);
  }, [manifest.id]);

  const resetPreview = () => {
    reqSeqRef.current += 1;
    setPreview(null);
    setSelectedIds(new Set());
    setChannelPlaylists(null);
    setChannelPlaylistsBusy(false);
    setError('');
    setStatus('');
    setAuthNeeded(false);
  };

  const resolveLink = useCallback(async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;
    const normalizedUrl = normalizeExternalMediaUrl(trimmed);
    const patterns = manifest.urlMatchPatterns ?? [];
    if (!normalizedUrl || (patterns.length > 0 && !patterns.some((p) => matchUrlPattern(p, normalizedUrl)))) {
      setError(translate('暂不支持这个链接，请检查后重试。'));
      setAuthNeeded(false);
      return;
    }
    const seq = ++reqSeqRef.current;
    setResolving(true);
    setError('');
    setAuthNeeded(false);
    setPreview(null);
    setSelectedIds(new Set());
    setChannelPlaylists(null);
    setStatus(translate('正在获取视频信息…'));
    try {
      const outcome = await tryPreviewPluginMediaUrl(manifest.id, normalizedUrl, manifest.capabilities);
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      setPreview(outcome);
      setStatus('');
      setTripped(false);
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string } | null)?.code;
      const isAuth = code === 'auth_required' || normalizeSourceError(err) === 'auth_required';
      setTripped(getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
      setAuthNeeded(isAuth);
      setError(msg || translate('媒体源暂时无法访问，请稍后重试。'));
      setStatus('');
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setResolving(false);
      }
    }
  }, [manifest.capabilities, manifest.id, manifest.urlMatchPatterns]);

  const openPlaylistInLinkTab = useCallback((playlistUrl: string) => {
    setUrlInput(playlistUrl);
    setTab('link');
    void resolveLink(playlistUrl);
  }, [resolveLink]);

  const handleImportSingleMedia = async (
    media: ResolvedPluginMedia,
    sourceUrl: string,
    coverDataUrl: string | undefined,
    trackId: string | null,
  ) => {
    if (importing) return;
    setImporting(true);
    setError('');
    setStatus(translate('正在导入…'));
    try {
      if (onSaveMediaBook) {
        const { parsed, cuesCount } = await tryBuildPluginMediaBookWithTrack({
          pluginId: manifest.id,
          sourceUrl,
          media,
          trackId,
          coverDataUrl,
          supportsSubtitles,
        });
        await onSaveMediaBook(parsed, cuesCount);
        if (!mountedRef.current) return;
        onClose();
      } else if (onImportMediaUrl) {
        await onImportMediaUrl(sourceUrl, false);
        if (!mountedRef.current) return;
        onClose();
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || translate('媒体源暂时无法访问，请稍后重试。'));
      setStatus('');
    } finally {
      if (mountedRef.current) setImporting(false);
    }
  };

  const handleCommitCollection = async (
    collection: ResolvedPluginCollection,
    sourceUrl: string,
    coverDataUrl: string | undefined,
    chosenIds: string[],
  ) => {
    if (importing) return;
    setImporting(true);
    setError('');
    setStatus(translate('正在导入…'));
    try {
      if (onSaveMediaCollection) {
        await onSaveMediaCollection({
          pluginId: manifest.id,
          sourceUrl,
          collection,
          coverDataUrl,
          selectedItemIds: chosenIds,
        });
        if (!mountedRef.current) return;
        onClose();
      } else if (onImportMediaUrl) {
        await onImportMediaUrl(sourceUrl, false);
        if (!mountedRef.current) return;
        onClose();
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || translate('媒体源暂时无法访问，请稍后重试。'));
      setStatus('');
    } finally {
      if (mountedRef.current) setImporting(false);
    }
  };

  const handleLoadChannelPlaylistsForPreview = async (channelUrl: string) => {
    if (channelPlaylistsBusy) return;
    setChannelPlaylistsBusy(true);
    setError('');
    try {
      const list = await getNativePluginRuntime().listMediaChannelPlaylists(manifest.id, channelUrl);
      if (mountedRef.current) setChannelPlaylists(list);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || translate('读取该频道播放列表失败，请稍后重试。'));
    } finally {
      if (mountedRef.current) setChannelPlaylistsBusy(false);
    }
  };

  const loadSubscriptions = useCallback(async () => {
    const seq = ++subsSeqRef.current;
    setSubsLoading(true);
    setError('');
    setAuthHint('');
    setBrowserPermissionDenied(false);
    setAuthNeeded(false);
    setPlaylistsByChannel({});
    setExpandedChannelId(null);
    channelReqRef.current += 1;
    setChannelLoadingId(null);
    try {
      const runtime = getNativePluginRuntime();
      await runtime.refresh();
      const list = await runtime.listMediaSubscriptions(manifest.id);
      if (!mountedRef.current || subsSeqRef.current !== seq) return;
      setSubs(list);
      setTripped(false);

      const avatarTargets = list.filter((ch) => Boolean(ch.coverUrl)).slice(0, 40);
      void Promise.allSettled(
        avatarTargets.map(async (ch) => {
          const dataUrl = await fetchPluginAsset(manifest.id, ch.coverUrl!);
          if (!mountedRef.current || subsSeqRef.current !== seq) return;
          setSubAvatars((prev) => (prev[ch.externalId] === dataUrl ? prev : { ...prev, [ch.externalId]: dataUrl }));
        }),
      );
    } catch (err) {
      if (!mountedRef.current || subsSeqRef.current !== seq) return;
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
        // On desktop, automatically lift an already signed-in local browser session once
        // (matching original YouTube drawer behavior) unless the user explicitly signed out.
        if (
          !isMobileRuntime
          && auth?.type === 'webview-cookies'
          && auth.allowBrowserCookieImport
          && !signedOutRef.current
          && !autoBrowserTriedRef.current
        ) {
          autoBrowserTriedRef.current = true;
          setProbingBrowser(true);
          try {
            await importPluginBrowserCookies(manifest.id);
            if (!mountedRef.current || subsSeqRef.current !== seq) return;
            const retryList = await getNativePluginRuntime().listMediaSubscriptions(manifest.id);
            if (!mountedRef.current || subsSeqRef.current !== seq) return;
            setSubs(retryList);
            setAuthNeeded(false);
            setTripped(false);
            const avatarTargets = retryList.filter((ch) => Boolean(ch.coverUrl)).slice(0, 40);
            void Promise.allSettled(
              avatarTargets.map(async (ch) => {
                const dataUrl = await fetchPluginAsset(manifest.id, ch.coverUrl!);
                if (!mountedRef.current || subsSeqRef.current !== seq) return;
                setSubAvatars((prev) => (prev[ch.externalId] === dataUrl ? prev : { ...prev, [ch.externalId]: dataUrl }));
              }),
            );
            return;
          } catch (probeErr) {
            if (!mountedRef.current || subsSeqRef.current !== seq) return;
            const probeCode = typeof probeErr === 'string'
              ? probeErr
              : probeErr instanceof Error
                ? probeErr.message
                : '';
            if (probeCode === 'browser_permission_denied') {
              setBrowserPermissionDenied(true);
              setAuthNeeded(true);
              setError(translate('系统未允许读取浏览器数据。请先在系统设置中开启完全磁盘访问权限，或直接使用应用内登录。'));
              return;
            }
          } finally {
            if (mountedRef.current && subsSeqRef.current === seq) setProbingBrowser(false);
          }
        }
        setAuthNeeded(true);
        setError('');
      } else {
        setError(translate('读取关注频道失败，请稍后重试。'));
      }
    } finally {
      if (mountedRef.current && subsSeqRef.current === seq) setSubsLoading(false);
    }
  }, [auth, isMobileRuntime, manifest.id]);

  const handleInlineInAppLogin = async () => {
    if (auth?.type !== 'webview-cookies' || authBusy !== null) return;
    setAuthBusy('login');
    setError('');
    setAuthHint('');
    setBrowserPermissionDenied(false);
    try {
      const ok = await openPluginWebviewLogin(manifest.id);
      if (!mountedRef.current) return;
      if (ok) {
        signedOutRef.current = false;
        setAuthNeeded(false);
        if (tab === 'following') {
          void loadSubscriptions();
        } else if (urlInput.trim()) {
          void resolveLink(urlInput);
        }
      } else {
        setAuthHint(translate('登录窗口已关闭，尚未检测到登录状态。'));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      setError(
        code === 'webview_login_desktop_only'
          ? translate('桌面端才支持应用内 WebView 登录窗口。')
          : code === 'signed_in_cookies_missing'
            ? translate('登录窗口已关闭，尚未检测到登录状态。')
            : translate('登录未能完成，请重试。'),
      );
    } finally {
      if (mountedRef.current) setAuthBusy(null);
    }
  };

  const handleInlineBrowserImport = async () => {
    if (auth?.type !== 'webview-cookies' || !auth.allowBrowserCookieImport || authBusy !== null) return;
    setAuthBusy('browser');
    setError('');
    setAuthHint('');
    setBrowserPermissionDenied(false);
    try {
      await importPluginBrowserCookies(manifest.id);
      if (!mountedRef.current) return;
      signedOutRef.current = false;
      setAuthNeeded(false);
      if (tab === 'following') {
        void loadSubscriptions();
      } else if (urlInput.trim()) {
        void resolveLink(urlInput);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      if (code === 'browser_permission_denied') {
        setBrowserPermissionDenied(true);
        setError(translate('系统未允许读取浏览器数据。请先在系统设置中开启完全磁盘访问权限，或直接使用应用内登录。'));
      } else if (code === 'browser_running') {
        setError(translate('请先关闭浏览器窗口后再重试，或直接使用应用内登录。'));
      } else if (code === 'browser_locked') {
        setError(translate('无法读取浏览器登录信息，请先在系统弹窗中允许访问，或直接使用应用内登录。'));
      } else if (code === 'browser_session_not_found') {
        setError(translate('未在本地浏览器中检测到已登录账号，请先在浏览器中登录。'));
      } else if (code === 'browser_cookie_import_desktop_only') {
        setError(translate('桌面端才支持从本地浏览器导入登录。'));
      } else {
        setError(translate('未能读取浏览器登录状态，请重试。'));
      }
    } finally {
      if (mountedRef.current) setAuthBusy(null);
    }
  };

  const handleInlineFormLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (auth?.type !== 'form' || authBusy !== null) return;
    setAuthBusy('login');
    setError('');
    setAuthHint('');
    setBrowserPermissionDenied(false);
    try {
      const result = await getNativePluginRuntime().loginPlugin(manifest.id, authFormValues);
      if (!mountedRef.current) return;
      if (!result?.signedIn) {
        setError(translate('账号或密码不正确，请检查后重试。'));
        return;
      }
      signedOutRef.current = false;
      setAuthFormValues({});
      setAuthNeeded(false);
      if (tab === 'following') void loadSubscriptions();
    } catch {
      if (mountedRef.current) setError(translate('账号或密码不正确，请检查后重试。'));
    } finally {
      if (mountedRef.current) setAuthBusy(null);
    }
  };

  const handleInlineSignOut = async () => {
    if (authBusy !== null) return;
    setAuthBusy('logout');
    setError('');
    setAuthHint('');
    try {
      if (auth?.type === 'form') {
        await getNativePluginRuntime().logoutPlugin(manifest.id).catch(() => {});
      }
      await Promise.allSettled([
        clearPluginSession(manifest.id),
        clearPluginAuthCookies(manifest.id),
      ]);
      if (!mountedRef.current) return;
      signedOutRef.current = true;
      setSubs(null);
      setSubsQuery('');
      setExpandedChannelId(null);
      setPlaylistsByChannel({});
      setAuthNeeded(true);
    } catch {
      if (mountedRef.current) setError(translate('退出登录失败。'));
    } finally {
      if (mountedRef.current) setAuthBusy(null);
    }
  };

  const loadChannelPlaylistsForSub = async (channel: MediaSubscriptionItem) => {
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
    try {
      const list = await getNativePluginRuntime().listMediaChannelPlaylists(manifest.id, channel.url);
      if (!mountedRef.current || channelReqRef.current !== reqId) return;
      setPlaylistsByChannel((prev) => ({ ...prev, [channel.externalId]: list }));
    } catch (err) {
      if (!mountedRef.current || channelReqRef.current !== reqId) return;
      setExpandedChannelId((cur) => (cur === channel.externalId ? null : cur));
      const code = (err as { code?: string } | null)?.code;
      if (code === 'auth_required' || normalizeSourceError(err) === 'auth_required') {
        setAuthNeeded(true);
      } else {
        setError(translate('读取该频道播放列表失败，请稍后重试。'));
      }
    } finally {
      if (mountedRef.current && channelReqRef.current === reqId) setChannelLoadingId(null);
    }
  };

  const handleQuickAddChannel = async (channel: MediaSubscriptionItem) => {
    if (!onImportMediaUrl || busySubUrl !== null) return;
    setBusySubUrl(channel.url);
    setError('');
    try {
      await onImportMediaUrl(channel.url, false);
      if (!mountedRef.current) return;
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || translate('媒体源暂时无法访问，请稍后重试。'));
    } finally {
      if (mountedRef.current) setBusySubUrl(null);
    }
  };

  const visibleSubs = useMemo(() => {
    if (!subs) return [];
    const q = subsQuery.trim().toLowerCase();
    if (!q) return subs;
    return subs.filter(
      (ch) =>
        ch.title.toLowerCase().includes(q)
        || (ch.handle && ch.handle.toLowerCase().includes(q)),
    );
  }, [subs, subsQuery]);

  const previewCollection = preview?.kind === 'collection' ? preview.collection : null;
  const previewMedia = preview?.kind === 'media' ? preview.media : null;
  const allSelected = Boolean(previewCollection && previewCollection.items.length > 0 && selectedIds.size === previewCollection.items.length);

  const toggleItemSelection = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      data-opaque-subpage="true"
      data-ios-back-screen=""
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing || undefined}
      aria-hidden={closing || undefined}
      className={`${pageTopInset} plip-motion-screen absolute inset-0 z-30 flex min-h-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]`}
    >
      <header
        data-tauri-drag-region="deep"
        data-scrolled={pageScrolled ? 'true' : undefined}
        className="plip-nav-bar plip-page-gutter shrink-0 select-none page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex h-11 items-center gap-2 page-desktop:h-auto page-desktop:min-h-[var(--plip-control-h-lg)] page-desktop:gap-2">
          <div className="flex shrink-0 items-center gap-2">
            <NavBackButton
              onClick={onClose}
              label={translate('返回书架')}
              desktopLabel={translate('书架')}
            />
            <span aria-hidden="true" className="plip-breadcrumb-slash hidden page-desktop:inline">/</span>
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {isYoutube ? (
              <YoutubeIcon className="size-5 shrink-0" />
            ) : (
              <span className="inline-flex shrink-0 items-center justify-center text-[var(--plip-accent)]">
                <PluginGlyph iconDataUrl={plugin.iconDataUrl} fallback={Layers} className="size-4" />
              </span>
            )}
            <h1 className="truncate text-[16px] pointer-coarse:text-[17px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
              {drawerTitle}
            </h1>
          </div>
          {supportsCollections && followingSupported && (
            <SegmentedControl<'link' | 'following'>
              ariaLabel={drawerTitle}
              size="lg"
              value={tab}
              onChange={(next) => {
                setTab(next);
                setPageScrolled(false);
                if (next === 'following' && subs === null && !subsLoading) void loadSubscriptions();
              }}
              className="ms-auto shrink-0"
              itemClassName="gap-1.5 @[520px]/page:px-3.5"
              options={[
                {
                  value: 'link',
                  label: (
                    <>
                      <LinkMark className="size-3.5" />
                      <span>{translate('链接导入')}</span>
                    </>
                  ),
                },
                {
                  value: 'following',
                  label: (
                    <>
                      <UserRound className="size-3.5" aria-hidden="true" />
                      <span>{translate('关注频道')}</span>
                    </>
                  ),
                },
              ]}
            />
          )}
        </div>
      </header>

      <div className="flex w-full min-h-0 flex-1 flex-col pb-[var(--plip-bottom-chrome-height,0px)]">
      {/* ==================== Tab 1: Paste Link → Preview → Import ==================== */}
      {tab === 'link' && (
        <>
          <div
            data-scrolled={pageScrolled ? 'true' : undefined}
            style={{ '--plip-mask-bottom': '24px' } as CSSProperties}
            className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
          >
          <div
            onScroll={(event) => {
              const next = event.currentTarget.scrollTop > 4;
              setPageScrolled((prev) => (prev === next ? prev : next));
            }}
            className="plip-page-gutter min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain pt-2.5 pb-6"
          >
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!resolving && !importing) void resolveLink(urlInput);
              }}
              className="plip-aura-controls flex items-center gap-2 page-desktop:max-w-[540px]"
            >
              <div className="plip-search-bar relative flex min-w-0 flex-1 items-center">
                <LinkMark className="pointer-events-none absolute left-3 size-4 text-[var(--plip-ink-muted)]" />
                <input
                  data-drawer-autofocus
                  type="text"
                  inputMode="url"
                  value={urlInput}
                  readOnly={resolving || importing}
                  onChange={(event) => {
                    setUrlInput(event.target.value);
                    resetPreview();
                  }}
                  placeholder={translate('粘贴视频、播放列表或频道链接…')}
                  aria-label={displayName}
                  spellCheck={false}
                  className="h-full w-full min-w-0 bg-transparent pl-9 pr-8 text-[length:inherit] text-[var(--plip-ink)] focus:outline-none placeholder:text-[var(--plip-ink-muted)]"
                />
                {urlInput && !resolving && !importing && (
                  <button
                    type="button"
                    onClick={() => {
                      setUrlInput('');
                      resetPreview();
                    }}
                    aria-label={translate('清空输入')}
                    className="plip-close-button plip-close-clear absolute right-1.5 grid cursor-pointer place-items-center"
                  >
                    <X aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                data-variant="soft"
                data-size="lg"
                disabled={!urlInput.trim() || resolving || importing}
                className="plip-btn plip-press-control"
              >
                {resolving && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                <span>{resolving ? translate('正在获取…') : translate('获取')}</span>
              </button>
            </form>

            {status && (
              <p className="inline-flex items-center gap-1.5 text-[13px] text-[var(--plip-ink-muted)]" role="status">
                <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                <span>{status}</span>
              </p>
            )}

            {!preview && !status && !error && (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <div className="grid size-12 place-items-center rounded-xl bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]">
                  {isYoutube ? <YoutubeIcon className="size-5.5 opacity-75" /> : <LinkMark className="size-5" />}
                </div>
                <p className="mt-3 text-[13px] text-[var(--plip-ink-muted)]">
                  {translate('视频、播放列表与频道都能识别')}
                </p>
              </div>
            )}

            {error && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--plip-danger-soft)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--plip-danger)]">
                <span>{error}</span>
                <div className="flex items-center gap-2">
                  {authNeeded && supportsAuth && (
                    <button
                      type="button"
                      disabled={authBusy !== null}
                      onClick={() => {
                        if (auth?.type === 'webview-cookies') {
                          void handleInlineInAppLogin();
                        } else if (supportsCollections && followingSupported) {
                          setTab('following');
                        }
                      }}
                      data-variant="secondary"
                      data-size="sm"
                      className="plip-btn plip-press-control"
                    >
                      <UserRound className="size-3.5" aria-hidden="true" />
                      <span>{authBusy === 'login' ? translate('等待登录完成…') : translate('登录')}</span>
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
                      data-variant="secondary"
                      data-size="sm"
                      className="plip-btn plip-press-control"
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      <span>{translate('重置插件状态')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {previewMedia && preview?.kind === 'media' && (
              <div className="space-y-4">
                <div className="flex items-center gap-3.5 rounded-xl bg-[var(--plip-surface-muted)] p-3.5">
                  {preview.coverDataUrl || normalizeImageUrl(previewMedia.coverUrl) ? (
                    <img
                      src={preview.coverDataUrl || normalizeImageUrl(previewMedia.coverUrl)}
                      alt=""
                      className="h-14 w-24 shrink-0 rounded-lg object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span className="grid h-14 w-24 shrink-0 place-items-center rounded-lg bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
                      <Layers className="size-5" aria-hidden="true" />
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-[13.5px] font-semibold leading-snug text-[var(--plip-ink)] [overflow-wrap:anywhere]">{previewMedia.title}</p>
                    <p className="mt-1 break-words text-[12px] tabular-nums text-[var(--plip-ink-muted)]">
                      {[
                        previewMedia.author,
                        previewMedia.duration ? formatClockShort(previewMedia.duration) : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <p className="text-[13px] font-medium text-[var(--plip-ink)]">{translate('选择字幕语言')}</p>
                  {supportsSubtitles && (previewMedia.captionTracks?.length ?? 0) > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {previewMedia.captionTracks!.slice(0, 8).map((track) => (
                        <button
                          key={track.id}
                          type="button"
                          disabled={importing}
                          onClick={() => void handleImportSingleMedia(previewMedia, preview.sourceUrl, preview.coverDataUrl, track.id)}
                          data-size="md"
                          className="plip-chip plip-press-control"
                        >
                          {track.label || track.language}
                        </button>
                      ))}
                      <button
                        type="button"
                        disabled={importing}
                        onClick={() => void handleImportSingleMedia(previewMedia, preview.sourceUrl, preview.coverDataUrl, null)}
                        data-size="md"
                        className="plip-chip plip-press-control"
                      >
                        {translate('不使用字幕')}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={importing}
                      onClick={() => void handleImportSingleMedia(previewMedia, preview.sourceUrl, preview.coverDataUrl, null)}
                      data-variant="soft"
                      data-size="lg"
                      className="plip-btn plip-press-control"
                    >
                      {translate('不使用字幕')} · {translate('加入书架')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {previewCollection && preview?.kind === 'collection' && (
              <div className="space-y-4">
                <div className="flex items-center gap-3.5 rounded-xl bg-[var(--plip-surface-muted)] p-3.5">
                  {preview.coverDataUrl || normalizeImageUrl(previewCollection.coverUrl) ? (
                    <img
                      src={preview.coverDataUrl || normalizeImageUrl(previewCollection.coverUrl)}
                      alt=""
                      className="h-14 w-24 shrink-0 rounded-lg object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span className="grid h-14 w-24 shrink-0 place-items-center rounded-lg bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
                      <Layers className="size-5" aria-hidden="true" />
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-[13.5px] font-semibold leading-snug text-[var(--plip-ink)] [overflow-wrap:anywhere]">{previewCollection.title}</p>
                    <p className="mt-1 break-words text-[12px] tabular-nums text-[var(--plip-ink-muted)]">
                      {[
                        previewCollection.author,
                        `${previewCollection.items.length} ${translate('个视频')}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                </div>

                {previewCollection.kind === 'channel' && (
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => void handleLoadChannelPlaylistsForPreview(preview.sourceUrl)}
                      disabled={channelPlaylistsBusy}
                      data-variant="secondary"
                      data-size="md"
                      className="plip-btn plip-press-control"
                    >
                      {channelPlaylistsBusy ? translate('正在获取…') : translate('浏览播放列表')}
                    </button>
                    {channelPlaylists && (
                      channelPlaylists.length === 0 ? (
                        <p className="text-[12.5px] text-[var(--plip-ink-muted)]">{translate('该频道没有播放列表')}</p>
                      ) : (
                        <ul className="max-h-52 space-y-0.5 overflow-y-auto overscroll-contain rounded-xl bg-[var(--plip-surface-muted)] p-1.5">
                          {channelPlaylists.map((pl) => (
                            <li key={pl.externalId}>
                              <button
                                type="button"
                                onClick={() => openPlaylistInLinkTab(pl.url)}
                                className="flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--plip-surface-hover)]"
                              >
                                <span className="grid h-7 w-12 shrink-0 place-items-center rounded bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
                                  <Layers className="h-4 w-4" aria-hidden="true" />
                                </span>
                                <span className="min-w-0 flex-1 text-[13px] leading-snug text-[var(--plip-ink)] [overflow-wrap:anywhere]">
                                  {pl.title}
                                </span>
                                {typeof pl.itemCount === 'number' && (
                                  <span className="shrink-0 text-[12px] tabular-nums text-[var(--plip-ink-muted)]">
                                    {pl.itemCount} {translate('个视频')}
                                  </span>
                                )}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <p className="text-[13px] font-medium text-[var(--plip-ink)]">{translate('选择要导入的视频')}</p>
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedIds(
                        allSelected ? new Set() : new Set(previewCollection.items.map((item) => item.externalId)),
                      )
                    }
                    className="cursor-pointer text-[12.5px] font-medium text-[var(--plip-accent)] transition hover:underline"
                  >
                    {allSelected ? translate('全不选') : translate('全选')}
                  </button>
                </div>

                <ul className="max-h-72 space-y-0.5 overflow-y-auto overscroll-contain rounded-xl bg-[var(--plip-surface-muted)] p-1.5">
                  {previewCollection.items.map((item) => {
                    const checked = selectedIds.has(item.externalId);
                    const thumb = normalizeImageUrl(item.thumbnail);
                    return (
                      <li key={item.externalId}>
                        <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 transition hover:bg-[var(--plip-surface-hover)]">
                          <Checkbox
                            checked={checked}
                            disabled={importing}
                            onCheckedChange={() => toggleItemSelection(item.externalId)}
                          />
                          {thumb ? (
                            <img src={thumb} alt="" className="h-8 w-14 shrink-0 rounded object-cover" loading="lazy" />
                          ) : (
                            <span className="grid h-8 w-14 shrink-0 place-items-center rounded bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
                              <Layers className="size-4" aria-hidden="true" />
                            </span>
                          )}
                          <span className="min-w-0 flex-1 text-[13px] leading-snug text-[var(--plip-ink)] [overflow-wrap:anywhere]">
                            {item.title}
                          </span>
                          {item.durationSeconds > 0 && (
                            <span className="shrink-0 text-[12px] tabular-nums text-[var(--plip-ink-muted)]">
                              {formatClockShort(item.durationSeconds)}
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
          </div>

          {previewCollection && preview?.kind === 'collection' && (
            <div className="plip-page-gutter shrink-0 pt-2.5 pb-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12.5px] tabular-nums text-[var(--plip-ink-muted)]">
                  {translate('已选 {count} / {total} 个', {
                    count: selectedIds.size,
                    total: previewCollection.items.length,
                  })}
                </span>
                <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCommitCollection(previewCollection, preview.sourceUrl, preview.coverDataUrl, [])}
                    disabled={importing}
                    data-variant="ghost"
                    data-size="lg"
                    className="plip-btn plip-nav-hit relative"
                  >
                    {translate('仅创建合集')}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCommitCollection(
                        previewCollection,
                        preview.sourceUrl,
                        preview.coverDataUrl,
                        Array.from(selectedIds),
                      )
                    }
                    disabled={importing || selectedIds.size === 0}
                    data-variant="primary"
                    data-size="lg"
                    className="plip-btn plip-press-control plip-nav-hit relative tabular-nums"
                  >
                    {importing
                      ? translate('正在导入…')
                      : translate('创建并导入 {count} 个', { count: selectedIds.size })}
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== Tab 2: Followed Channels ==================== */}
      {tab === 'following' && (
        authNeeded ? (
          <div
            data-scrolled={pageScrolled ? 'true' : undefined}
            style={{ '--plip-mask-bottom': '24px' } as CSSProperties}
            className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
          >
          <div
            onScroll={(event) => {
              const next = event.currentTarget.scrollTop > 4;
              setPageScrolled((prev) => (prev === next ? prev : next));
            }}
            className="plip-page-gutter min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3 pb-6"
          >
            <div className="mx-auto flex max-w-lg flex-col items-center px-1 pt-4 text-center">
              <div className="grid size-14 place-items-center rounded-full bg-[radial-gradient(circle,var(--plip-accent-soft),transparent_72%)]">
                {isYoutube
                  ? <YoutubeIcon className="h-5 w-5" />
                  : <UserRound className="h-5 w-5 text-[var(--plip-accent)]" />}
              </div>
              <h3 className="mt-3 text-[15px] font-semibold text-[var(--plip-ink)]">
                {translate('登录后读取你的关注频道')}
              </h3>
              <p className="mt-2 text-[13px] leading-relaxed text-[var(--plip-ink-soft)]">
                {isMobileRuntime
                  ? translate('关注频道需要登录后才能读取。请先在应用内登录。')
                  : translate('关注频道需要登录后才能读取。可在应用内登录，或从浏览器同步登录状态。')}
              </p>

              {authHint && (
                <p role="status" className="mt-3 w-full rounded-xl bg-[var(--plip-surface-muted)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                  {authHint}
                </p>
              )}

              {error && (
                <p role="alert" className="mt-3 w-full text-[12.5px] leading-relaxed text-[var(--plip-danger)]">
                  {error}
                </p>
              )}

              {auth?.type === 'webview-cookies' && (
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                  <button
                    type="button"
                    disabled={authBusy !== null}
                    onClick={() => void handleInlineInAppLogin()}
                    data-variant="primary"
                    data-size="lg"
                    className="plip-btn plip-press-control plip-nav-hit relative"
                  >
                    {authBusy === 'login' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                    <span>
                      {authBusy === 'login'
                        ? translate('等待登录完成…')
                        : isYoutube
                          ? translate('应用内登录 YouTube')
                          : translate('应用内登录')}
                    </span>
                  </button>
                  {!isMobileRuntime && auth.allowBrowserCookieImport && (
                    <button
                      type="button"
                      disabled={authBusy !== null}
                      onClick={() => void handleInlineBrowserImport()}
                      data-variant="soft"
                      data-size="lg"
                      className="plip-btn plip-press-control plip-nav-hit relative"
                    >
                      {authBusy === 'browser' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                      <span>{authBusy === 'browser' ? translate('正在读取浏览器…') : translate('从浏览器同步登录')}</span>
                    </button>
                  )}
                  {browserPermissionDenied && isMacDesktop && (
                    <button
                      type="button"
                      onClick={() => void openMacosPrivacySettings().catch(() => {})}
                      data-variant="secondary"
                      data-size="lg"
                      className="plip-btn plip-press-control plip-nav-hit relative"
                    >
                      <span>{translate('打开系统设置')}</span>
                    </button>
                  )}
                </div>
              )}

              {auth?.type === 'form' && (
                <form onSubmit={(event) => void handleInlineFormLogin(event)} className="mt-4 w-full max-w-xs space-y-3.5 text-left">
                  {(auth.fields ?? []).map((field) => {
                    const label = resolvePluginText(field.name, locale, manifest.locales) !== field.name
                      ? resolvePluginText(field.name, locale, manifest.locales)
                      : field.label;
                    return (
                      <label key={field.name} className="block space-y-1.5">
                        <span className="block text-[13px] font-medium text-[var(--plip-ink)]">{label}</span>
                        <input
                          type={field.type}
                          required
                          autoComplete={field.type === 'password' ? 'current-password' : field.type === 'email' ? 'email' : 'off'}
                          value={authFormValues[field.name] ?? ''}
                          onChange={(event) =>
                            setAuthFormValues((prev) => ({ ...prev, [field.name]: event.target.value }))
                          }
                          data-size="form"
                          className="plip-settings-field"
                        />
                      </label>
                    );
                  })}
                  <button
                    type="submit"
                    disabled={authBusy !== null}
                    data-variant="primary"
                    data-size="lg"
                    className="plip-btn plip-press-control plip-nav-hit relative w-full"
                  >
                    {authBusy === 'login' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                    <span>{authBusy === 'login' ? translate('登录中…') : translate('登录')}</span>
                  </button>
                </form>
              )}
            </div>
          </div>
          </div>
        ) : (
          <>
            <div
              data-scrolled={pageScrolled ? 'true' : undefined}
              style={{ '--plip-mask-bottom': '24px' } as CSSProperties}
              className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
            >
            <div
              onScroll={(event) => {
                const next = event.currentTarget.scrollTop > 4;
                setPageScrolled((prev) => (prev === next ? prev : next));
              }}
              className="plip-page-gutter min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2.5 pb-6"
            >
              <div className="plip-aura-controls flex items-center gap-2 page-desktop:max-w-[440px]">
                <div className="plip-search-bar relative flex min-w-0 flex-1 items-center">
                  <Search className="pointer-events-none absolute left-3 size-4 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                  <input
                    value={subsQuery}
                    onChange={(event) => setSubsQuery(event.target.value)}
                    placeholder={translate('搜索频道…')}
                    aria-label={translate('搜索频道…')}
                    className="h-full w-full min-w-0 bg-transparent pl-9 pr-3 text-[length:inherit] text-[var(--plip-ink)] focus:outline-none placeholder:text-[var(--plip-ink-muted)]"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void loadSubscriptions()}
                  disabled={subsLoading}
                  aria-label={translate('刷新')}
                  title={translate('刷新')}
                  className="plip-press-control grid size-[var(--plip-search-h,2.125rem)] shrink-0 cursor-pointer place-items-center rounded-full bg-[var(--plip-btn-secondary-bg)] text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)] disabled:opacity-60"
                >
                  <RefreshCw className={subsLoading ? 'size-4 motion-safe:animate-spin' : 'size-4'} aria-hidden="true" />
                </button>
              </div>

              {error && (
                <p role="alert" className="mt-3 text-[13px] text-[var(--plip-danger)]">{error}</p>
              )}

              {subsLoading && !subs ? (
                <div role="status" className="flex items-center justify-center gap-2 py-10 text-[13px] text-[var(--plip-ink-muted)]">
                  <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                  <span>{probingBrowser ? translate('正在检查本地浏览器登录状态…') : translate('正在读取关注频道…')}</span>
                </div>
              ) : subs && visibleSubs.length === 0 ? (
                <div className="mx-auto flex max-w-sm flex-col items-center px-2 pt-10 text-center">
                  <div className="grid size-16 place-items-center rounded-full bg-[var(--plip-surface-muted)]">
                    {isYoutube
                      ? <YoutubeIcon className="h-5 w-5 opacity-50" />
                      : <Layers className="h-5 w-5 text-[var(--plip-ink-muted)]" />}
                  </div>
                  <p className="mt-3 text-[13px] text-[var(--plip-ink-muted)]">
                    {subs.length === 0 ? translate('暂无关注频道。') : translate('没有匹配的频道')}
                  </p>
                </div>
              ) : subs ? (
                <ul className="mt-3.5 space-y-2">
                  {visibleSubs.map((channel) => {
                    const expanded = expandedChannelId === channel.externalId;
                    const playlists = playlistsByChannel[channel.externalId];
                    const loadingPl = channelLoadingId === channel.externalId;
                    const avatar = subAvatars[channel.externalId] || normalizeImageUrl(channel.coverUrl);
                    return (
                      <li
                        key={channel.externalId}
                        className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)] px-3.5 py-3 transition hover:bg-[var(--plip-surface-hover)]"
                      >
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:gap-3">
                          <div className="flex min-w-0 flex-1 items-center gap-3">
                            {avatar ? (
                              <img src={avatar} alt="" className="size-10 shrink-0 rounded-full object-cover" loading="lazy" />
                            ) : (
                              <span className="grid size-10 shrink-0 place-items-center rounded-full bg-[var(--plip-surface)] text-[13px] font-semibold text-[var(--plip-ink-muted)]">
                                {channel.title.slice(0, 1).toUpperCase()}
                              </span>
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="text-[13.5px] font-semibold leading-snug text-[var(--plip-ink)] [overflow-wrap:anywhere]">{channel.title}</p>
                              {channel.handle && (
                                <p className="mt-0.5 break-all text-[12px] text-[var(--plip-ink-muted)]">{channel.handle}</p>
                              )}
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 sm:justify-start">
                            <button
                              type="button"
                              data-variant="soft"
                              data-size="md"
                              disabled={busySubUrl !== null || !onImportMediaUrl}
                              onClick={() => void handleQuickAddChannel(channel)}
                              className="plip-btn plip-press-control"
                            >
                              {busySubUrl === channel.url && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                              <span>{busySubUrl === channel.url ? translate('导入中…') : translate('导入频道')}</span>
                            </button>
                            <button
                              type="button"
                              data-variant="secondary"
                              data-size="md"
                              aria-expanded={expanded}
                              onClick={() => void loadChannelPlaylistsForSub(channel)}
                              className="plip-btn plip-press-control gap-1.5"
                            >
                              <span>
                                {loadingPl
                                  ? translate('正在获取…')
                                  : expanded
                                    ? translate('收起播放列表')
                                    : translate('浏览播放列表')}
                              </span>
                              {!loadingPl && (
                                <span className="plip-collapse-chev" aria-hidden="true">
                                  <ChevronDown className="size-3.5" />
                                </span>
                              )}
                            </button>
                          </div>
                        </div>

                        <div
                          data-open={expanded && playlists ? 'true' : undefined}
                          inert={!(expanded && playlists) || undefined}
                          className="plip-collapse-body"
                        >
                          <div className="plip-collapse-inner">
                            {playlists && (
                              playlists.length === 0 ? (
                                <p className="pt-2.5 pl-13 text-[12px] text-[var(--plip-ink-muted)]">{translate('该频道没有播放列表')}</p>
                              ) : (
                                <ul className="plip-hairline-list pt-2.5 pl-13">
                                  {playlists.map((pl) => (
                                    <li key={pl.externalId}>
                                      <button
                                        type="button"
                                        onClick={() => openPlaylistInLinkTab(pl.url)}
                                        className="flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--plip-surface)]"
                                      >
                                        <span className="min-w-0 flex-1 text-[13px] leading-snug text-[var(--plip-ink)] [overflow-wrap:anywhere]">
                                          {pl.title}
                                        </span>
                                        {typeof pl.itemCount === 'number' && (
                                          <span className="shrink-0 text-[12px] tabular-nums text-[var(--plip-ink-muted)]">
                                            {pl.itemCount} {translate('个视频')}
                                          </span>
                                        )}
                                      </button>
                                    </li>
                                  ))}
                                </ul>
                              )
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
            </div>

            {subs && (
              <div className="plip-page-gutter shrink-0 pt-2.5 pb-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] tabular-nums text-[var(--plip-ink-muted)]">
                    {translate('共 {count} 个频道', { count: visibleSubs.length })}
                  </span>
                  {supportsAuth && (
                    <button
                      type="button"
                      disabled={authBusy !== null || subsLoading}
                      onClick={() => void handleInlineSignOut()}
                      data-variant="secondary"
                      data-size="md"
                      className="plip-btn plip-press-control"
                    >
                      {authBusy === 'logout' ? translate('退出中…') : translate('退出登录')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )
      )}
      </div>
    </div>
  );
}
