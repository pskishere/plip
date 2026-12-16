import { memo, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { Layers, Loader2, RefreshCw, UserRound } from '../icons/IconfontIcons';
import { YoutubeIcon } from '../icons/YoutubeIcon';
import { LinkIcon } from '../icons/LinkIcon';
import type {
  YoutubeBrowserProbe,
  YoutubeCaptionTrack,
  YoutubeChannelPlaylist,
  YoutubeEncryptionError,
  YoutubeSubscribedChannel,
  YoutubeVideoInfo,
} from '../../lib/native/youtube';
import type { YoutubePlaylistInfo, YoutubePlaylistItem, YoutubeSourceKind } from '../../lib/native/youtubeSource';
import { classifyYoutubeSource } from '../../lib/native/youtubeSource';
import { isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { normalizeImageUrl } from '../../lib/utils/imageUrl';
import { formatClockShort } from '../../lib/utils/clock.ts';
import {
  loadCachedYoutubeSubscriptions,
  saveCachedYoutubeSubscriptions,
} from '../../lib/native/youtubeSubscriptions';

const KIND_LABEL: Record<YoutubeSourceKind, '单个视频' | '播放列表' | '频道'> = {
  video: '单个视频',
  playlist: '播放列表',
  channel: '频道',
};

type Mode = 'link' | 'following' | 'search';

const MODE_LABEL: Record<Mode, '链接导入' | '关注频道' | '搜索频道'> = {
  link: '链接导入',
  following: '关注频道',
  search: '搜索频道',
};

/**
 * Give up on a call that never answers.
 *
 * Reading the subscriptions talks to YouTube, and a network that stalls
 * would leave the drawer waiting forever.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  // The timer is cleared either way: a call that answered in time should
  // not keep the drawer waiting for the timeout as well.
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** How long reading the subscriptions may take before it is given up on. */
const SUBSCRIPTION_TIMEOUT_MS = 30000;

/**
 * Which button is working right now.
 *
 * The one that asks for the administrator's rights waits for the prompt to
 * be answered, so it is counted apart from the plain one.
 */
function busyKey(id: string, elevated: boolean): string {
  return `${id}${elevated ? '@admin' : ''}`;
}

/**
 * The reason a command failed, when the app sent one.
 *
 * A command that fails for another reason has no code, and the panel shows
 * that reason as it is.
 */
function encryptionErrorCode(error: unknown): YoutubeEncryptionError['code'] | '' {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code as YoutubeEncryptionError['code'];
  }
  return '';
}

/**
 * The two buttons that switch a browser's cookie encryption.
 *
 * `enabled` is the state the policy should end up in: false turns the
 * protection off, true turns it back on.
 */
function EncryptionButtons({
  probe, enabled, busy, onToggle,
}: {
  probe: YoutubeBrowserProbe;
  enabled: boolean;
  busy: string;
  onToggle: (probe: YoutubeBrowserProbe, enabled: boolean, elevated: boolean) => void;
}) {
  const plain = busyKey(probe.id, false);
  const admin = busyKey(probe.id, true);
  const working = busy !== '';
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        disabled={working}
        onClick={() => onToggle(probe, enabled, false)}
        className="min-h-7 shrink-0 cursor-pointer rounded-md bg-[var(--plip-accent-soft)] px-2 text-[11px] font-semibold text-[var(--plip-accent)] transition hover:brightness-95 disabled:opacity-60"
      >
        {busy === plain
          ? translate('正在修改…')
          : enabled ? translate('恢复 Cookie 加密') : translate('关闭 Cookie 加密')}
      </button>
      <button
        type="button"
        disabled={working}
        onClick={() => onToggle(probe, enabled, true)}
        className="min-h-7 shrink-0 cursor-pointer rounded-md border border-[var(--plip-border)] px-2 text-[11px] font-semibold text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-60"
      >
        {busy === admin
          ? translate('等待管理员授权…')
          : enabled ? translate('以管理员身份恢复') : translate('以管理员身份关闭')}
      </button>
    </div>
  );
}

/**
 * Read the subscriptions and keep them on the device.
 *
 * The list is what the panel shows, and it is also what the next time the
 * panel opens starts from, so it is saved on the way.
 */
async function readSubscriptions(
  fetch: () => Promise<YoutubeSubscribedChannel[]>,
): Promise<YoutubeSubscribedChannel[]> {
  const list = await withTimeout(
    fetch(),
    SUBSCRIPTION_TIMEOUT_MS,
    translate('读取关注频道超时，请重试。'),
  );
  saveCachedYoutubeSubscriptions(list);
  return list;
}

/**
 * One drawer for every YouTube source.
 *
 * A pasted link is enough: the drawer tells a video from a playlist or a
 * channel on its own, so there is no need to pick the kind first. Only the
 * followed channels — which have no link at all — need their own entry.
 */
export const YoutubeImportDrawer = memo(function YoutubeImportDrawer({
  open, onClose, onImportYoutube, onFetchPlaylist, onCreateCollection, onImportCollectionItems,
  onFetchSubscriptions, onCreateChannelCollection, onOpenLogin, onImportCookies, onToast,
  onSearchChannels, onFetchChannelPlaylists,
}: {
  open: boolean;
  onClose: () => void;
  /** Import a single video as a book. */
  onImportYoutube: (
    url: string,
    track: YoutubeCaptionTrack | null,
    onStage: (status: string) => void,
  ) => Promise<void>;
  onFetchPlaylist: (url: string) => Promise<YoutubePlaylistInfo>;
  onCreateCollection: (info: YoutubePlaylistInfo, kind: YoutubeSourceKind) => Promise<string>;
  onImportCollectionItems: (videoIds: string[], collectionId: string) => Promise<void>;
  onFetchSubscriptions: () => Promise<YoutubeSubscribedChannel[]>;
  onCreateChannelCollection: (channel: YoutubeSubscribedChannel) => Promise<void>;
  onOpenLogin: () => Promise<boolean>;
  onImportCookies: (browser?: string) => Promise<{ browser: string; signedIn: boolean }>;
  /** Search YouTube for channels; works without a session. */
  onSearchChannels: (query: string) => Promise<YoutubeSubscribedChannel[]>;
  /** The playlists a channel publishes. */
  onFetchChannelPlaylists: (url: string) => Promise<YoutubeChannelPlaylist[]>;
  /** Report a finished import; the drawer closes itself afterwards. */
  onToast?: (message: string) => void;
}) {
  const [mode, setMode] = useState<Mode>('link');
  // A link the link panel opens with, set when a playlist was picked
  // somewhere else.
  const [presetUrl, setPresetUrl] = useState('');
  // The mobile build has no browser to lift a session from, so it searches
  // for channels instead of reading the subscriptions.
  const mobile = isAndroidRuntime() || isIosRuntime();
  const modes: Mode[] = mobile ? ['link', 'search', 'following'] : ['link', 'following'];

  // Show a playlist in the link panel.
  const openPlaylist = (url: string) => {
    setPresetUrl(url);
    setMode('link');
  };

  if (!open) return null;

  return (
    <Drawer label={translate('导入 YouTube')} onClose={onClose} width="sm:max-w-xl">
      <DrawerHeader title={translate('导入 YouTube')} onClose={onClose}
        icon={<YoutubeIcon className="size-5 shrink-0" />} />

      {/* A link and the followed channels are the two ways in; the kind of
          link is recognised on its own. */}
      <div className="shrink-0 border-b border-[var(--plip-border)] px-4 py-3 sm:px-5">
        {/* The two ways in sit in a field that looks like the address
            input below it, so the drawer reads as one form. */}
        <div className="flex h-8 w-full items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-1.5">
          {modes.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              className={`flex h-6 flex-1 items-center justify-center gap-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
                mode === value
                  ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs'
                  : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
              }`}
            >
              {value === 'link' && <LinkIcon className="h-3.5 w-3.5" />}
              {value === 'following' && <UserRound className="h-3.5 w-3.5" />}
              {value === 'search' && <UserRound className="h-3.5 w-3.5" />}
              {translate(MODE_LABEL[value])}
            </button>
          ))}
        </div>
      </div>

      {mode === 'link' && (
        <LinkPanel
          key="link"
          presetUrl={presetUrl}
          onImportYoutube={onImportYoutube}
          onFetch={onFetchPlaylist}
          onCreate={onCreateCollection}
          onImportItems={onImportCollectionItems}
          onFetchChannelPlaylists={onFetchChannelPlaylists}
          onOpenPlaylist={openPlaylist}
          onToast={onToast}
          onClose={onClose}
        />
      )}
      {mode === 'following' && (
        <FollowingPanel
          key="following"
          onFetch={onFetchSubscriptions}
          onPickChannel={onCreateChannelCollection}
          onOpenLogin={onOpenLogin}
          onImportCookies={onImportCookies}
          onToast={onToast}
          onClose={onClose}
        />
      )}
      {mode === 'search' && (
        <ChannelSearchPanel
          key="search"
          onSearch={onSearchChannels}
          onPickChannel={onCreateChannelCollection}
          onFetchChannelPlaylists={onFetchChannelPlaylists}
          onOpenPlaylist={openPlaylist}
          onToast={onToast}
          onClose={onClose}
        />
      )}
    </Drawer>
  );
});

// --------------------------------------------------------------- pasted link

/**
 * One input for every kind of YouTube link.
 *
 * The drawer recognises the link on its own: a video becomes a book, a
 * playlist or a channel becomes a collection. The user only has to paste.
 */
function LinkPanel({
  presetUrl, onImportYoutube, onFetch, onCreate, onImportItems, onFetchChannelPlaylists,
  onOpenPlaylist, onToast, onClose,
}: {
  /** A link the panel opens with, set when a playlist was picked elsewhere. */
  presetUrl?: string;
  onImportYoutube: (
    url: string,
    track: YoutubeCaptionTrack | null,
    onStage: (status: string) => void,
  ) => Promise<void>;
  onFetch: (url: string) => Promise<YoutubePlaylistInfo>;
  onCreate: (info: YoutubePlaylistInfo, kind: YoutubeSourceKind) => Promise<string>;
  onImportItems: (videoIds: string[], collectionId: string) => Promise<void>;
  onFetchChannelPlaylists: (url: string) => Promise<YoutubeChannelPlaylist[]>;
  onOpenPlaylist: (url: string) => void;
  onToast?: (message: string) => void;
  onClose: () => void;
}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  // What the link turned out to be.
  const [video, setVideo] = useState<YoutubeVideoInfo | null>(null);
  const [tracks, setTracks] = useState<YoutubeCaptionTrack[] | null>(null);
  const [listing, setListing] = useState<YoutubePlaylistInfo | null>(null);
  const [kind, setKind] = useState<YoutubeSourceKind>('playlist');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // The playlists a channel publishes, when they were asked for.
  const [playlists, setPlaylists] = useState<YoutubeChannelPlaylist[] | null>(null);
  const [playlistsBusy, setPlaylistsBusy] = useState(false);

  const detected = useMemo(() => classifyYoutubeSource(url.trim()), [url]);

  const reset = () => {
    setVideo(null);
    setTracks(null);
    setListing(null);
    setSelected(new Set());
    setPlaylists(null);
    setError('');
    setStatus('');
  };

  // Resolve the link: a video is fetched as a book, a playlist or a channel
  // is fetched as a listing.
  const resolveSource = useEffectEvent(async (source: ReturnType<typeof classifyYoutubeSource>) => {
    if (!source) {
      setError(translate('无法识别的 YouTube 链接'));
      return;
    }
    setBusy(true);
    setError('');
    setStatus(translate('正在获取视频信息…'));
    try {
      if (source.kind === 'video') {
        const { fetchYoutubeInfo } = await import('../../lib/native/youtube');
        const info = await fetchYoutubeInfo(source.url);
        setVideo(info);
        setTracks(info.captionTracks);
        setStatus('');
        return;
      }
      const info = await onFetch(source.url);
      setListing(info);
      setKind(source.kind);
      setSelected(new Set());
      setStatus('');
    } catch (fetchError) {
      setError(String(fetchError));
      setStatus('');
    } finally {
      setBusy(false);
    }
  });

  const resolve = async () => {
    await resolveSource(classifyYoutubeSource(url.trim()));
  };

  // A playlist picked elsewhere opens here.
  useEffect(() => {
    if (!presetUrl) return;
    const source = classifyYoutubeSource(presetUrl);
    if (!source) return;
    setUrl(presetUrl);
    void resolveSource(source);
  }, [presetUrl]);

  // The playlists a channel publishes.
  const loadPlaylists = async () => {
    if (playlistsBusy) return;
    setPlaylistsBusy(true);
    setError('');
    try {
      setPlaylists(await onFetchChannelPlaylists(url.trim()));
    } catch (playlistError) {
      setError(String(playlistError));
    } finally {
      setPlaylistsBusy(false);
    }
  };

  const importVideo = async (track: YoutubeCaptionTrack | null) => {
    if (!video || busy) return;
    setBusy(true);
    setError('');
    try {
      await onImportYoutube(url.trim(), track, setStatus);
      onToast?.(translate('已加入书架'));
      onClose();
    } catch (submitError) {
      setError(String(submitError));
      setStatus('');
    } finally {
      setBusy(false);
    }
  };

  const createOnly = async () => {
    if (!listing || busy) return;
    setBusy(true);
    setError('');
    try {
      await onCreate(listing, kind);
      onToast?.(translate('已创建合集'));
      onClose();
    } catch (createError) {
      setError(String(createError));
    } finally {
      setBusy(false);
    }
  };

  const createAndImport = async () => {
    if (!listing || !selected.size || busy) return;
    setBusy(true);
    setError('');
    try {
      const collectionId = await onCreate(listing, kind);
      await onImportItems(Array.from(selected), collectionId);
      onToast?.(translate('已导入 {count} 个视频', { count: selected.size }));
      onClose();
    } catch (importError) {
      setError(String(importError));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (videoId: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(videoId)) next.delete(videoId);
      else next.add(videoId);
      return next;
    });
  };

  const allSelected = Boolean(listing) && selected.size === listing?.items.length;

  return (
    <>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
        <label className="block text-xs font-medium text-[var(--plip-ink-soft)]">
          {translate('YouTube 链接')}
          <input
            value={url}
            readOnly={busy}
            onChange={(event) => { setUrl(event.target.value); reset(); }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !video && !listing) void resolve();
            }}
            placeholder={translate('粘贴视频、播放列表或频道链接…')}
            className="mt-1 block h-9 w-full rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-sm text-[var(--plip-ink)] transition focus:outline-none focus-visible:outline-none pointer-fine:h-8"
          />
        </label>
        {detected && (
          <p className="-mt-2.5 text-[11px] text-[var(--plip-ink-muted)]">
            {translate('识别为：{kind}', { kind: translate(KIND_LABEL[detected.kind]) })}
          </p>
        )}

        {status && (
          <p className="text-xs text-[var(--plip-ink-muted)]" role="status">{status}</p>
        )}

        {error && (
          <p role="alert" className="text-xs leading-relaxed text-[var(--plip-danger)]">{localizeNativeError(error)}</p>
        )}

        {video && (
          <div className="space-y-4">
            <div className="flex items-center gap-3 rounded-xl bg-[var(--plip-surface-muted)]/40 p-3">
              <img src={video.thumbnailUrl} alt="" className="h-14 w-24 shrink-0 rounded-lg object-cover" loading="lazy" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-[var(--plip-ink)]">{video.title}</p>
                <p className="mt-0.5 truncate text-[11px] text-[var(--plip-ink-muted)]">{video.author}</p>
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-[var(--plip-ink)]">{translate('选择字幕语言')}</p>
              {(tracks?.length ?? 0) > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {tracks!.slice(0, 8).map((track) => (
                    <button
                      key={`${track.languageCode}:${track.kind}`}
                      disabled={busy}
                      onClick={() => void importVideo(track)}
                      className="rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] disabled:opacity-40 cursor-pointer"
                    >
                      {track.name || track.languageCode}{track.kind === 'asr' ? ' (ASR)' : ''}
                    </button>
                  ))}
                  <button
                    disabled={busy}
                    onClick={() => void importVideo(null)}
                    className="rounded-lg px-2.5 py-1.5 text-[11px] text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] disabled:opacity-40 cursor-pointer"
                  >
                    {translate('不使用字幕')}
                  </button>
                </div>
              ) : (
                <button
                  disabled={busy}
                  onClick={() => void importVideo(null)}
                  className="rounded-lg bg-[var(--plip-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--plip-accent)] disabled:opacity-40 cursor-pointer"
                >
                  {translate('不使用字幕')} · {translate('加入书架')}
                </button>
              )}
            </div>
          </div>
        )}

        {listing && (
          <>
            <div className="flex items-center gap-3 rounded-xl bg-[var(--plip-surface-muted)]/60 p-3">
              {normalizeImageUrl(listing.thumbnail) ? (
                <img src={normalizeImageUrl(listing.thumbnail)} alt="" className="h-14 w-24 shrink-0 rounded-lg object-cover" loading="lazy" />
              ) : (
                <span className="grid h-14 w-24 shrink-0 place-items-center rounded-lg bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
                  <Layers className="size-5" aria-hidden="true" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-[var(--plip-ink)]">{listing.title}</p>
                <p className="mt-0.5 truncate text-[11px] text-[var(--plip-ink-muted)]">
                  {listing.author || translate(KIND_LABEL[kind])} · {listing.itemCount} {translate('个视频')}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-[var(--plip-ink)]">{translate('选择要导入的视频')}</p>
              <button
                type="button"
                onClick={() => setSelected(
                  allSelected ? new Set() : new Set(listing.items.map((item) => item.videoId)),
                )}
                className="cursor-pointer text-[11px] font-medium text-[var(--plip-accent)] transition hover:underline"
              >
                {allSelected ? translate('全不选') : translate('全选')}
              </button>
            </div>

            {/* A channel publishes playlists as well; they are listed on
                request, so the panel does not wait for them. */}
            {kind === 'channel' && (
              <div className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => void loadPlaylists()}
                  disabled={playlistsBusy}
                  className="min-h-7 cursor-pointer rounded-md border border-[var(--plip-border)] px-2.5 text-[11px] font-semibold text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-60"
                >
                  {playlistsBusy ? translate('正在获取…') : translate('浏览播放列表')}
                </button>
                {playlists && (
                  playlists.length === 0 ? (
                    <p className="text-[11px] text-[var(--plip-ink-muted)]">
                      {translate('该频道没有播放列表')}
                    </p>
                  ) : (
                    <ul className="max-h-48 space-y-0.5 overflow-y-auto overscroll-contain rounded-xl bg-[var(--plip-surface-muted)]/50 p-1">
                      {playlists.map((playlist) => (
                        <li key={playlist.playlistId}>
                          <button
                            type="button"
                            onClick={() => onOpenPlaylist(`https://www.youtube.com/playlist?list=${playlist.playlistId}`)}
                            className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-[var(--plip-surface-hover)]"
                          >
                            {normalizeImageUrl(playlist.thumbnail) ? (
                              <img src={normalizeImageUrl(playlist.thumbnail)} alt="" className="h-6 w-11 shrink-0 rounded object-cover" loading="lazy" />
                            ) : (
                              <span className="grid h-6 w-11 shrink-0 place-items-center rounded bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
                                <Layers className="h-4 w-4" />
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--plip-ink)]">
                              {playlist.title}
                            </span>
                            <span className="shrink-0 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                              {playlist.itemCount} {translate('个视频')}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                )}
              </div>
            )}

            <ul className="max-h-72 space-y-0.5 overflow-y-auto overscroll-contain rounded-xl bg-[var(--plip-surface-muted)]/50 p-1">
              {listing.items.map((item) => (
                <li key={item.videoId}>
                  <ItemRow
                    item={item}
                    checked={selected.has(item.videoId)}
                    disabled={busy}
                    onToggle={() => toggle(item.videoId)}
                  />
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      {!video && !listing && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--plip-border)] px-4 py-3 sm:px-5">
          <span className="text-[11px] text-[var(--plip-ink-muted)]">
            {translate('视频、播放列表与频道都能识别')}
          </span>
          <button
            type="button"
            onClick={() => void resolve()}
            disabled={!url.trim() || busy}
            className="min-h-9 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60"
          >
            {busy ? translate('正在获取…') : translate('获取')}
          </button>
        </div>
      )}

      {listing && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--plip-border)] px-4 py-3 sm:px-5">
          <span className="text-[11px] text-[var(--plip-ink-muted)]">
            {translate('已选 {count} / {total} 个', { count: selected.size, total: listing.itemCount })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void createOnly()}
              disabled={busy}
              className="min-h-9 cursor-pointer rounded-lg px-3 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-60"
            >
              {translate('仅创建合集')}
            </button>
            <button
              type="button"
              onClick={() => void createAndImport()}
              disabled={busy || !selected.size}
              className="min-h-9 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60"
            >
              {busy
                ? translate('正在导入…')
                : translate('创建并导入 {count} 个', { count: selected.size })}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------- following

/**
 * One registry command, with a button that copies it.
 *
 * A machine that keeps its policies for administrators only cannot be
 * changed by the app, so the command is what the user runs instead.
 */
function CommandRow({
  label, command,
}: {
  label: string;
  command: string;
}) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const codeRef = useRef<HTMLElement>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setManual(false);
    } catch {
      // A window that lost the focus may not write to the clipboard. Select
      // the command instead, so the user can copy it by hand.
      const node = codeRef.current;
      if (!node) return;
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setManual(true);
    }
  };

  if (!command) return null;
  return (
    <div className="mt-2">
      <div className="flex items-center justify-between gap-2">
        <p className="opacity-80">{label}</p>
        <button
          type="button"
          onClick={() => void copy()}
          className="min-h-6 shrink-0 cursor-pointer rounded-md border border-[var(--plip-border)] px-1.5 text-[10px] font-semibold text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
        >
          {copied ? translate('已复制') : translate('复制')}
        </button>
      </div>
      <code
        ref={codeRef}
        className="mt-1 block break-all rounded-md bg-[var(--plip-surface-muted)] px-2 py-1.5 font-mono text-[10px] leading-relaxed text-[var(--plip-ink)]"
      >
        {command}
      </code>
      {manual && (
        <p className="mt-1 text-[10px] opacity-80">{translate('请手动复制上面的命令。')}</p>
      )}
    </div>
  );
}

function FollowingPanel({
  onFetch, onPickChannel, onOpenLogin, onImportCookies, onToast, onClose,
}: {
  onFetch: () => Promise<YoutubeSubscribedChannel[]>;
  onPickChannel: (channel: YoutubeSubscribedChannel) => Promise<void>;
  onOpenLogin: () => Promise<boolean>;
  onImportCookies: (browser?: string) => Promise<{ browser: string; signedIn: boolean }>;
  onToast?: (message: string) => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<'signin' | 'listing'>('signin');
  const [probes, setProbes] = useState<YoutubeBrowserProbe[]>([]);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  // The browser is open and the user is signing in there.
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const [channels, setChannels] = useState<YoutubeSubscribedChannel[] | null>(null);
  // The channel that is being turned into a collection right now. The
  // button waits for the shelf, so a second click cannot start a second
  // collection.
  const [picking, setPicking] = useState('');
  const [query, setQuery] = useState('');
  // The browser whose cookie encryption is being switched right now.
  const [encryptionBusy, setEncryptionBusy] = useState('');
  // What the last change to the encryption said.
  const [encryptionNote, setEncryptionNote] = useState('');
  // Whether the commands to run by hand are shown.
  const [manualOpen, setManualOpen] = useState(false);
  // Why the last attempt to change the encryption failed.
  const [encryptionError, setEncryptionError] = useState('');

  // Put the list on the screen.
  const showChannels = (list: YoutubeSubscribedChannel[]) => {
    setChannels(list);
    setPhase('listing');
  };

  const loadFrom = async (browser?: string) => {
    setLoading(true);
    setError('');
    try {
      const result = await onImportCookies(browser);
      if (!result.signedIn) {
        setError(translate('没有在这个浏览器里找到已登录的 YouTube，请先完成登录。'));
        return;
      }
      showChannels(await readSubscriptions(onFetch));
    } catch (fetchError) {
      setError(String(fetchError));
    } finally {
      setLoading(false);
    }
  };

  // Sign in.
  //
  // The desktop build hands the sign-in to the system browser, so the
  // session still has to be lifted out of that browser afterwards. The
  // mobile build signs in inside the app and hands the session over, so the
  // list can be read right away.
  const signIn = async () => {
    setLoading(true);
    setError('');
    try {
      const ready = await onOpenLogin();
      if (!ready) {
        setWaiting(true);
        return;
      }
      showChannels(await readSubscriptions(onFetch));
    } catch (loginError) {
      setError(String(loginError));
    } finally {
      setLoading(false);
    }
  };

  // Read the list again on demand, whatever is on screen.
  const refresh = async () => {
    setLoading(true);
    setError('');
    try {
      showChannels(await readSubscriptions(onFetch));
    } catch (fetchError) {
      setError(String(fetchError));
    } finally {
      setLoading(false);
    }
  };

  // Take over a cookie jar the browser exported. This is the way in for a
  // browser whose own cookie store the app cannot read.
  const importCookieFile = async () => {
    setLoading(true);
    setError('');
    try {
      const { importYoutubeCookieFile, pickYoutubeCookieFile } =
        await import('../../lib/native/youtube');
      const path = await pickYoutubeCookieFile();
      if (!path) return;
      await importYoutubeCookieFile(path);
      showChannels(await readSubscriptions(onFetch));
    } catch (importError) {
      setError(String(importError));
    } finally {
      setLoading(false);
    }
  };

  // Ask the browsers again: the user may have signed in, or turned the
  // cookie encryption off, since the last look.
  const reprobe = async () => {
    setProbing(true);
    setError('');
    try {
      const { fetchYoutubeBrowserProbes } = await import('../../lib/native/youtube');
      setProbes(await fetchYoutubeBrowserProbes(true));
    } catch (probeError) {
      setError(String(probeError));
    } finally {
      setProbing(false);
    }
  };

  // Turn the browser's app-bound encryption off, or back on.
  //
  // `enabled` is the value the browser's policy should end up with: false
  // turns the protection off, true turns it back on. It has to be the value
  // the user asked for — handing over the value that is there now is what
  // leaves the browser encrypting its cookies.
  //
  // The browser has to be restarted afterwards, and the cookies it already
  // encrypted stay encrypted: the user signs in to YouTube again to get
  // cookies the app can read.
  const toggleEncryption = async (
    browser: YoutubeBrowserProbe,
    enabled: boolean,
    elevated = false,
  ) => {
    setEncryptionBusy(busyKey(browser.id, elevated));
    setError('');
    setEncryptionNote('');
    setEncryptionError('');
    try {
      const { setYoutubeBrowserEncryption, setYoutubeBrowserEncryptionElevated } =
        await import('../../lib/native/youtube');
      const state = elevated
        ? await setYoutubeBrowserEncryptionElevated(browser.id, enabled)
        : await setYoutubeBrowserEncryption(browser.id, enabled);
      const note = state.disabled
        ? translate('已关闭 {browser} 的 Cookie 加密。', { browser: browser.name })
        : translate('已恢复 {browser} 的 Cookie 加密。', { browser: browser.name });
      setEncryptionNote(note);
      onToast?.(note);
      await reprobe();
    } catch (toggleError) {
      const message = toggleError instanceof Error ? toggleError.message : String(toggleError);
      // The machine may keep the policies for administrators only. Point at
      // the button that asks for those rights, and at the commands that do
      // the same thing, so the user is not stuck.
      const code = encryptionErrorCode(toggleError);
      if (code === 'access_denied' || code === 'overridden') {
        setEncryptionError(message);
        setManualOpen(true);
        return;
      }
      setError(message);
    } finally {
      setEncryptionBusy('');
    }
  };

  // The panel probes once when it opens. The helpers it uses change on
  // every render, so `useEffectEvent` keeps them current without making the
  // effect fire again.
  const probeSubscriptions = useEffectEvent(async () => {
    const { fetchYoutubeBrowserProbes, hasYoutubeCookies } =
      await import('../../lib/native/youtube');
    // The app keeps the session it lifted earlier, so the common case is
    // a local file check: read the subscriptions right away.
    if (await hasYoutubeCookies()) {
      try {
        showChannels(await readSubscriptions(onFetch));
        return true;
      } catch (fetchError) {
        console.warn('The stored YouTube session did not work', fetchError);
      }
    }
    // The mobile build cannot read the browser cookie stores: the app has no
    // yt-dlp to lift them with, and the system's browser keeps its own.
    // The session comes from an exported cookies.txt there.
    if (isAndroidRuntime()) return false;
    // The iPhone build has no browser to ask at all.
    if (isIosRuntime()) return false;
    // Try the fastest path first: lift cookies from the first signed-in
    // browser (stops as soon as Chrome/Firefox answers instead of waiting for
    // every other browser probe) and load subscriptions right away.
    try {
      const imported = await onImportCookies();
      if (imported.signedIn) {
        showChannels(await readSubscriptions(onFetch));
        return true;
      }
    } catch (importError) {
      console.warn('Fast browser YouTube import did not find a session', importError);
    }
    // No browser yielded a usable session: probe every browser so the panel
    // can explain specifically why each one could not be read.
    const results = await fetchYoutubeBrowserProbes(true);
    setProbes(results);
    return false;
  });

  // Opening the panel shows the list kept on the device: reading it again
  // needs a signed-in YouTube session, which is slow and rate-limited.
  // The refresh button reads it anew.
  //
  // The probe runs once per panel. It answers with state of its own, so an
  // effect that re-ran on every render would restart the probe forever and
  // the panel would sit on "checking" for good.
  const probed = useRef(false);
  useEffect(() => {
    if (probed.current) return;
    const cached = loadCachedYoutubeSubscriptions();
    if (cached.length) {
      setChannels(cached);
      setPhase('listing');
      return;
    }
    probed.current = true;
    setProbing(true);
    void (async () => {
      try {
        await probeSubscriptions();
      } catch (error) {
        console.warn('The YouTube sign-in probe failed', error);
      } finally {
        setProbing(false);
      }
    })();
  }, []);

  // Turn a channel into a collection. Only one at a time: the shelf is
  // written at the end, and a second click before that would leave two
  // copies of the same channel behind.
  const pickChannel = async (channel: YoutubeSubscribedChannel) => {
    if (picking) return;
    setPicking(channel.channelId);
    try {
      await onPickChannel(channel);
      onToast?.(translate('已转为合集'));
      onClose();
    } catch (error) {
      setError(String(error));
    } finally {
      setPicking('');
    }
  };

  // The sign-in happens in the browser, not in the app, so the app has to
  // keep asking until the session shows up.
  useEffect(() => {
    if (!waiting) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void (async () => {
        const { fetchYoutubeBrowserProbes } = await import('../../lib/native/youtube');
        const results = await fetchYoutubeBrowserProbes(true);
        if (cancelled) return;
        setProbes(results);
        const signedIn = results.find((probe) => probe.signedIn);
        if (!signedIn) return;
        setWaiting(false);
        await loadFrom(signedIn.id);
      })().catch(() => {});
    }, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [waiting]);

  const signedInNames = probes
    .filter((probe) => probe.signedIn)
    .map((probe) => probe.name);
  const lockedProbes = probes.filter((probe) => probe.failure === 'locked');
  // The browser was still open, so its cookie database could not even be
  // copied. That is a different problem from an encrypted cookie store:
  // quitting the browser is all it takes.
  const runningProbes = probes.filter((probe) => probe.failure === 'running');
  const runningNames = runningProbes.map((probe) => probe.name);
  const permissionDeniedNames = probes
    .filter((probe) => probe.failure === 'permissionDenied')
    .map((probe) => probe.name);
  const missingNames = probes
    .filter((probe) => probe.failure === 'missing')
    .map((probe) => probe.name);
  const unsupportedNames = probes
    .filter((probe) => probe.failure === 'unsupported')
    .map((probe) => probe.name);
  // Anything else that went wrong, so that no browser ever disappears from
  // the panel without a word about it.
  const otherFailures = probes
    .filter((probe) => probe.failure !== null
      && probe.failure !== 'locked'
      && probe.failure !== 'running'
      && probe.failure !== 'permissionDenied'
      && probe.failure !== 'missing'
      && probe.failure !== 'unsupported')
    .map((probe) => probe.name);
  // Browsers the app could not read whose cookie encryption is still on:
  // these are the ones the guide below is for.
  const protectedProbes = probes.filter(
    (probe) => probe.failure === 'locked' && !!probe.encryption?.canDisable && !probe.encryption?.disabled,
  );
  // Browsers whose encryption is already off, but whose cookies are still
  // protected. The old cookies stay encrypted, so the user has to sign in
  // again.
  const switchedOffProbes = probes.filter(
    (probe) => probe.failure === 'locked' && !!probe.encryption?.canDisable && !!probe.encryption?.disabled,
  );
  // The locked browsers that have no switch to turn, so that the opening
  // line does not claim a protection that is already off.
  const lockedElsewhereNames = probes
    .filter((probe) => probe.failure === 'locked' && !probe.encryption?.canDisable)
    .map((probe) => probe.name);

  const needle = query.trim().toLowerCase();
  const visible = (channels ?? []).filter((channel) => {
    if (!needle) return true;
    return channel.title.toLowerCase().includes(needle)
      || channel.handle.toLowerCase().includes(needle);
  });

  if (phase !== 'listing') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5">
        <div className="mx-auto flex max-w-lg flex-col items-center px-1 pt-6 text-center">
          <div className="grid size-20 place-items-center rounded-full bg-[radial-gradient(circle,var(--plip-accent-soft),transparent_72%)]">
            <YoutubeIcon className="h-6 w-6" />
          </div>
          <h3 className="mt-3 text-sm font-semibold text-[var(--plip-ink)]">
            {translate('登录后读取你的关注频道')}
          </h3>
          <p className="mt-2 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {isAndroidRuntime() || isIosRuntime()
              ? translate('关注列表只对已登录的账号可见。点下面的「登录 YouTube」在应用内登录，登录完成后点「完成登录」即可。')
              : translate('关注列表只对已登录的账号可见。系统会打开浏览器让你登录 YouTube（支持通行密钥），登录完成后回到这里读取登录状态。')}
          </p>

          {probing && (
            <p role="status" className="mt-3 w-full rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2.5 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('正在检查浏览器的登录状态…')}
            </p>
          )}

          {waiting && (
            <p role="status" className="mt-3 w-full rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2.5 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('已打开浏览器，登录完成后这里会自动继续读取。')}
            </p>
          )}

          {signedInNames.length > 0 && (
            <p className="mt-3 w-full rounded-xl bg-[var(--plip-accent-soft)] px-3 py-2.5 text-xs leading-relaxed text-[var(--plip-accent)]">
              {translate('检测到 {browsers} 中已登录 YouTube。', { browsers: signedInNames.join('、') })}
            </p>
          )}

          {(lockedProbes.length > 0 || runningProbes.length > 0) && (
            <div className="mt-3 w-full rounded-xl bg-[var(--plip-surface-muted)] px-3 py-3 text-left text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {lockedElsewhereNames.length > 0 && (
                <p>
                  {translate('{browsers} 的登录信息被浏览器的应用绑定加密保护，其他程序无法读取。请改用 Firefox 登录 YouTube，或导出 cookies.txt 后导入。', { browsers: lockedElsewhereNames.join('、') })}
                </p>
              )}
              {runningNames.length > 0 && (
                <p className={lockedElsewhereNames.length > 0 ? 'mt-2' : ''}>
                  {translate('{browsers} 还在运行，Plip 无法读取它的登录数据。请完全退出浏览器（包括系统托盘里仍在运行的浏览器），再点「重新检测」。', { browsers: runningNames.join('、') })}
                </p>
              )}
              {protectedProbes.length > 0 && (
                <>
                  <p className="mt-2.5 font-medium text-[var(--plip-ink)]">
                    {translate('关掉浏览器的 Cookie 加密后，Plip 才能读到登录信息。照下面三步来：')}
                  </p>
                  <ol className="mt-1.5 list-decimal space-y-1.5 pl-5 marker:text-[var(--plip-ink-muted)]">
                    <li>{translate('点下面的按钮，把浏览器的「应用绑定加密」策略关掉。普通用户改不了注册表策略时，用「以管理员身份」那个按钮。')}</li>
                    <li>{translate('完全退出浏览器（包括系统托盘里仍在运行的浏览器），重新打开并登录一次 YouTube —— 已经加密的旧 Cookie 不会自动解开。')}</li>
                    <li>{translate('回到这里点「重新检测」。')}</li>
                  </ol>
                  <div className="mt-3 space-y-1.5">
                    {protectedProbes.map((probe) => (
                      <div
                        key={probe.id}
                        className="rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2.5 py-2"
                      >
                        <div className="flex items-center gap-2">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[11px] font-semibold text-[var(--plip-ink)]">{probe.name}</p>
                            {probe.encryption?.path && (
                              <p className="mt-0.5 truncate font-mono text-[10px] opacity-70">{probe.encryption.path}</p>
                            )}
                          </div>
                          <EncryptionButtons
                            probe={probe}
                            enabled={false}
                            busy={encryptionBusy}
                            onToggle={toggleEncryption}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {switchedOffProbes.map((probe) => (
                <div key={probe.id} className="mt-2 flex items-center gap-2">
                  <p className="min-w-0 flex-1 text-[11px]">
                    {translate('{browser} 的加密已经关掉了，重新登录一次 YouTube 就能读到。', { browser: probe.name })}
                  </p>
                  <EncryptionButtons
                    probe={probe}
                    enabled
                    busy={encryptionBusy}
                    onToggle={toggleEncryption}
                  />
                </div>
              ))}
              {encryptionNote && (
                <>
                  <p className="mt-2 text-[11px] text-[var(--plip-accent)]">{encryptionNote}</p>
                  <p className="mt-1 text-[11px]">
                    {translate('改完后完全退出浏览器再打开，并重新登录一次 YouTube。')}
                  </p>
                </>
              )}
              {encryptionError && (
                <p className="mt-2 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--plip-accent)]">
                  {encryptionError}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void reprobe()}
                  disabled={probing || encryptionBusy !== ''}
                  className="min-h-7 cursor-pointer rounded-md border border-[var(--plip-border)] px-2.5 text-[11px] font-semibold text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-60"
                >
                  {translate('重新检测')}
                </button>
                <button
                  type="button"
                  onClick={() => setManualOpen(!manualOpen)}
                  className="min-h-7 cursor-pointer rounded-md px-2.5 text-[11px] font-semibold text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                >
                  {manualOpen ? translate('收起手动命令') : translate('手动运行命令')}
                </button>
              </div>
              {manualOpen && protectedProbes.map((probe) => (
                <div key={probe.id} className="mt-2 rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] p-2.5 text-[11px]">
                  <p className="font-semibold text-[var(--plip-ink)]">{probe.name}</p>
                  <CommandRow
                    label={translate('当前用户：')}
                    command={probe.encryption?.command ?? ''}
                  />
                  <CommandRow
                    label={translate('整台电脑（需要管理员权限）：')}
                    command={probe.encryption?.adminCommand ?? ''}
                  />
                  <CommandRow
                    label={translate('恢复加密：')}
                    command={probe.encryption?.restoreCommand ?? ''}
                  />
                  <CommandRow
                    label={translate('恢复加密（整台电脑）：')}
                    command={probe.encryption?.adminRestoreCommand ?? ''}
                  />
                </div>
              ))}
            </div>
          )}

          {permissionDeniedNames.length > 0 && (
            <div className="mt-3 w-full rounded-xl bg-[var(--plip-surface-muted)] px-3 py-3 text-left text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              <p className="font-medium text-[var(--plip-ink)]">
                {translate('系统限制了 Plip 读取 {browsers} 的登录数据。', { browsers: permissionDeniedNames.join('、') })}
              </p>
              <p className="mt-1.5">
                {translate('请在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」（或允许 Plip 访问其他 App 的数据）中授权后点「重新检测」，也可以点击下方「导入 cookies.txt」。')}
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void reprobe()}
                  disabled={probing}
                  className="min-h-7 cursor-pointer rounded-md border border-[var(--plip-border)] px-2.5 text-[11px] font-semibold text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-60"
                >
                  {translate('重新检测')}
                </button>
              </div>
            </div>
          )}

          {missingNames.length > 0 && (
            <p className="mt-3 w-full text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('没有找到 {browsers} 的用户配置，请确认已安装并在其中登录 YouTube。', { browsers: missingNames.join('、') })}
            </p>
          )}

          {unsupportedNames.length > 0 && (
            <p className="mt-3 w-full text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('{browsers} 在当前系统不可用。', { browsers: unsupportedNames.join('、') })}
            </p>
          )}

          {otherFailures.length > 0 && (
            <p className="mt-3 w-full text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('{browsers} 的登录信息没有读到，请确认已在该浏览器中登录 YouTube。', { browsers: otherFailures.join('、') })}
            </p>
          )}

          {error && (
            <p role="alert" className="mt-3 w-full text-xs leading-relaxed text-[var(--plip-danger)]">{localizeNativeError(error)}</p>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {signedInNames.length > 0 ? (
              <button
                type="button"
                onClick={() => void loadFrom(probes.find((probe) => probe.signedIn)?.id)}
                disabled={loading || probing}
                className="min-h-9 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60"
              >
                {loading ? translate('正在加载…') : translate('用 {browser} 读取关注', { browser: signedInNames[0] })}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void signIn()}
                  disabled={loading || probing}
                  className="min-h-9 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60"
                >
                  {loading ? translate('正在打开…') : translate('登录 YouTube')}
                </button>
                <button
                  type="button"
                  onClick={() => void importCookieFile()}
                  disabled={loading || probing}
                  className="min-h-9 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60"
                >
                  {translate('导入 cookies.txt')}
                </button>
              </>
            )}
          </div>
          <p className="mt-2 w-full text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
            {isAndroidRuntime() || isIosRuntime()
              ? translate('在应用内弹出的窗口里登录：登录后点「完成登录」，登录状态就会保存下来。也可以用浏览器扩展导出 cookies.txt 后再到这里导入。')
              : protectedProbes.length > 0
                ? translate('Chrome 和 Edge 默认加密 Cookie，按上面的步骤关掉加密就能直接读取；也可以用扩展导出 cookies.txt 后在这里导入。')
                : translate('也可以用浏览器扩展导出 cookies.txt 后在这里导入。')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5">
        <div className="flex items-center gap-2">
          <label className="block min-w-0 flex-1 text-xs font-medium text-[var(--plip-ink-soft)]">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={translate('搜索频道…')}
              aria-label={translate('搜索频道…')}
              className="block h-9 w-full rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-sm text-[var(--plip-ink)] transition focus:outline-none focus-visible:outline-none pointer-fine:h-8"
            />
          </label>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            aria-label={translate('刷新')}
            title={translate('刷新')}
            className="mt-0.5 grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-60"
          >
            <RefreshCw className={loading ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
          </button>
        </div>

        {error && (
          <p role="alert" className="mt-3 text-xs text-[var(--plip-danger)]">{localizeNativeError(error)}</p>
        )}

        {visible.length === 0 ? (
          <div className="mx-auto flex max-w-sm flex-col items-center px-2 pt-10 text-center">
            <div className="grid size-16 place-items-center rounded-full bg-[var(--plip-surface-muted)]">
              <YoutubeIcon className="h-5 w-5 opacity-50" />
            </div>
            <p className="mt-3 text-xs text-[var(--plip-ink-muted)]">
              {translate('没有匹配的频道')}
            </p>
          </div>
        ) : (
          <ul className="mt-3 space-y-0.5">
            {visible.map((channel) => (
              <li key={channel.channelId}>
                <button
                  type="button"
                  onClick={() => { void pickChannel(channel); }}
                  disabled={picking !== ''}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-left transition hover:bg-[var(--plip-surface-hover)] disabled:cursor-default disabled:opacity-60"
                >
                  {normalizeImageUrl(channel.thumbnail) ? (
                    <img
                      src={normalizeImageUrl(channel.thumbnail)}
                      alt=""
                      className="size-8 shrink-0 rounded-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]">
                      <UserRound className="size-4" aria-hidden="true" />
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-[var(--plip-ink)]">
                      {channel.title}
                    </span>
                    {channel.handle && (
                      <span className="block truncate text-[11px] text-[var(--plip-ink-muted)]">
                        {channel.handle}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-[11px] font-medium text-[var(--plip-accent)]">
                    {picking === channel.channelId ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      translate('转为合集')
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--plip-border)] px-4 py-3 sm:px-5">
        <span className="text-[11px] text-[var(--plip-ink-muted)]">
          {translate('共 {count} 个频道', { count: visible.length })}
        </span>
        <span className="text-[11px] text-[var(--plip-ink-muted)]">{translate('选择频道即可转为合集')}</span>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------- search

/**
 * Find the channels to import on YouTube.
 *
 * The mobile build cannot read the subscriptions of a signed-in account: it
 * has no browser to lift the session from. Searching needs no session at
 * all, so the channels are looked up by name instead.
 */
function ChannelSearchPanel({
  onSearch, onPickChannel, onFetchChannelPlaylists, onOpenPlaylist, onToast, onClose,
}: {
  onSearch: (query: string) => Promise<YoutubeSubscribedChannel[]>;
  onPickChannel: (channel: YoutubeSubscribedChannel) => Promise<void>;
  onFetchChannelPlaylists: (url: string) => Promise<YoutubeChannelPlaylist[]>;
  onOpenPlaylist: (url: string) => void;
  onToast?: (message: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<YoutubeSubscribedChannel[] | null>(null);
  // The channel that is being turned into a collection right now.
  const [picking, setPicking] = useState('');
  // The playlists of the channel whose playlists were asked for.
  const [playlists, setPlaylists] = useState<YoutubeChannelPlaylist[] | null>(null);
  const [playlistsFor, setPlaylistsFor] = useState('');

  const search = async () => {
    if (!query.trim() || busy) return;
    setBusy(true);
    setError('');
    setPlaylists(null);
    setPlaylistsFor('');
    try {
      setResults(await onSearch(query.trim()));
    } catch (searchError) {
      setError(String(searchError));
      setResults(null);
    } finally {
      setBusy(false);
    }
  };

  // Turn a channel into a collection.
  const pickChannel = async (channel: YoutubeSubscribedChannel) => {
    if (picking) return;
    setPicking(channel.channelId);
    setError('');
    try {
      await onPickChannel(channel);
      onToast?.(translate('已转为合集'));
      onClose();
    } catch (pickError) {
      setError(String(pickError));
    } finally {
      setPicking('');
    }
  };

  // The playlists a channel publishes.
  const loadPlaylists = async (channel: YoutubeSubscribedChannel) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const list = await onFetchChannelPlaylists(`https://www.youtube.com/channel/${channel.channelId}`);
      setPlaylists(list);
      setPlaylistsFor(channel.channelId);
    } catch (playlistError) {
      setError(String(playlistError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5">
        <div className="flex items-center gap-2">
          <label className="block min-w-0 flex-1 text-xs font-medium text-[var(--plip-ink-soft)]">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') void search(); }}
              placeholder={translate('搜索频道…')}
              aria-label={translate('搜索频道…')}
              className="block h-9 w-full rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-sm text-[var(--plip-ink)] transition focus:outline-none focus-visible:outline-none pointer-fine:h-8"
            />
          </label>
          <button
            type="button"
            onClick={() => void search()}
            disabled={busy || !query.trim()}
            className="min-h-9 shrink-0 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60"
          >
            {busy ? translate('正在搜索…') : translate('搜索')}
          </button>
        </div>

        {error && (
          <p role="alert" className="mt-3 text-xs text-[var(--plip-danger)]">{localizeNativeError(error)}</p>
        )}

        {results && results.length === 0 && (
          <p className="mt-4 text-xs text-[var(--plip-ink-muted)]">{translate('没有匹配的频道')}</p>
        )}

        {results && results.length > 0 && (
          <ul className="mt-3 space-y-0.5">
            {results.map((channel) => (
              <li key={channel.channelId}>
                <div className="flex items-center gap-2.5 rounded-lg px-2 py-2 transition hover:bg-[var(--plip-surface-hover)]">
                  {normalizeImageUrl(channel.thumbnail) ? (
                    <img
                      src={normalizeImageUrl(channel.thumbnail)}
                      alt=""
                      className="size-8 shrink-0 rounded-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]">
                      <UserRound className="size-4" aria-hidden="true" />
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-[var(--plip-ink)]">
                      {channel.title}
                    </span>
                    {channel.handle && (
                      <span className="block truncate text-[11px] text-[var(--plip-ink-muted)]">
                        {channel.handle}
                      </span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void loadPlaylists(channel)}
                      disabled={busy || picking !== ''}
                      className="cursor-pointer text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-ink)] disabled:opacity-60"
                    >
                      {translate('浏览播放列表')}
                    </button>
                    <button
                      type="button"
                      onClick={() => { void pickChannel(channel); }}
                      disabled={busy || picking !== ''}
                      className="cursor-pointer text-[11px] font-medium text-[var(--plip-accent)] transition hover:underline disabled:opacity-60"
                    >
                      {picking === channel.channelId ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        translate('转为合集')
                      )}
                    </button>
                  </span>
                </div>
                {playlistsFor === channel.channelId && playlists && (
                  playlists.length === 0 ? (
                    <p className="px-2 pb-2 text-[11px] text-[var(--plip-ink-muted)]">
                      {translate('该频道没有播放列表')}
                    </p>
                  ) : (
                    <ul className="mx-2 mb-2 max-h-48 space-y-0.5 overflow-y-auto overscroll-contain rounded-xl bg-[var(--plip-surface-muted)]/50 p-1">
                      {playlists.map((playlist) => (
                        <li key={playlist.playlistId}>
                          <button
                            type="button"
                            onClick={() => onOpenPlaylist(`https://www.youtube.com/playlist?list=${playlist.playlistId}`)}
                            className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-[var(--plip-surface-hover)]"
                          >
                            {normalizeImageUrl(playlist.thumbnail) ? (
                              <img src={normalizeImageUrl(playlist.thumbnail)} alt="" className="h-6 w-11 shrink-0 rounded object-cover" loading="lazy" />
                            ) : (
                              <span className="grid h-6 w-11 shrink-0 place-items-center rounded bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
                                <Layers className="h-4 w-4" />
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--plip-ink)]">
                              {playlist.title}
                            </span>
                            <span className="shrink-0 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                              {playlist.itemCount} {translate('个视频')}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--plip-border)] px-4 py-3 sm:px-5">
        <span className="text-[11px] text-[var(--plip-ink-muted)]">
          {results ? translate('共 {count} 个频道', { count: results.length }) : translate('搜索 YouTube 频道')}
        </span>
        <span className="text-[11px] text-[var(--plip-ink-muted)]">{translate('选择频道即可转为合集')}</span>
      </div>
    </>
  );
}

function ItemRow({
  item, checked, disabled, onToggle,
}: {
  item: YoutubePlaylistItem;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 transition hover:bg-[var(--plip-surface-hover)]">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onToggle}
        className="size-3.5 shrink-0 accent-[var(--plip-accent)]"
      />
      {normalizeImageUrl(item.thumbnail) ? (
        <img src={normalizeImageUrl(item.thumbnail)} alt="" className="h-6 w-11 shrink-0 rounded object-cover" loading="lazy" />
      ) : (
        <span className="grid h-6 w-11 shrink-0 place-items-center rounded bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]">
          <YoutubeIcon className="h-4 w-4" />
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--plip-ink)]">{item.title}</span>
      {item.durationSeconds > 0 && (
        <span className="shrink-0 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
          {formatClockShort(item.durationSeconds)}
        </span>
      )}
    </label>
  );
}
