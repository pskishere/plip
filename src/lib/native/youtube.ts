import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import type { YoutubePlaylistInfo, YoutubeSubscribedChannel } from './youtubeSource';
import type { BookBlock, ParsedBookResult } from '../../types/book';
import { createBookId } from '../parsers/coverGenerator';
import { cueSections, type SubtitleCue } from '../parsers/subtitleParser';
import { isTauriApp, isAndroidRuntime, isIosRuntime } from './tauriBridge';
import { formatClock } from '../utils/clock.ts';
export { classifyYoutubeSource } from './youtubeSource';
export type { YoutubePlaylistInfo, YoutubePlaylistItem, YoutubeSubscribedChannel } from './youtubeSource';
export type { YoutubeSource, YoutubeSourceKind } from './youtubeSource';

export interface YoutubeCaptionTrack {
  languageCode: string;
  kind: string;
  name: string;
  baseUrl: string;
}

export interface YoutubeVideoInfo {
  videoId: string;
  title: string;
  author: string;
  durationSeconds: number;
  thumbnailUrl: string;
  /** JPEG bytes of hqdefault.jpg for the shelf cover. */
  coverJpeg: ArrayBuffer | number[] | Uint8Array;
  captionTracks: YoutubeCaptionTrack[];
  /** The owner forbids embedding, or the video is members-only. */
  restrictedPlayback?: boolean;
  /** Why the playback is restricted, for the UI to explain. */
  restrictionReason?: string | null;
}

export interface YoutubeCue {
  start: number;
  end: number;
  text: string;
}

/**
 * List the entries of a playlist or of a channel's uploads.
 *
 * The desktop app drives the bundled yt-dlp binary; the Android build ships
 * no binary at all, so there the listing is read from YouTube's own browse
 * API instead.
 */
export async function fetchYoutubePlaylist(source: string): Promise<YoutubePlaylistInfo> {
  if (!isTauriApp()) {
    throw new Error(translate('YouTube 合集导入目前需要在桌面客户端中使用。'));
  }
  if (isAndroidRuntime() || isIosRuntime()) {
    return innertube<YoutubePlaylistInfo>('youtube_playlist_info_http', { source });
  }
  return invoke<YoutubePlaylistInfo>('youtube_playlist_info', { source });
}

/**
 * List the channels the signed-in account subscribes to. Needs the YouTube
 * login cookies, so the user has to sign in first.
 */
export async function fetchYoutubeSubscriptions(): Promise<YoutubeSubscribedChannel[]> {
  if (!isTauriApp()) {
    throw new Error(translate('关注频道获取目前需要在桌面客户端中使用。'));
  }
  // The phone has no yt-dlp binary, so the list is read over plain HTTP.
  if (isAndroidRuntime() || isIosRuntime()) {
    return innertube<YoutubeSubscribedChannel[]>('youtube_subscriptions_http');
  }
  return invoke<YoutubeSubscribedChannel[]>('youtube_subscriptions');
}

/** A playlist a channel publishes. */
export interface YoutubeChannelPlaylist {
  playlistId: string;
  title: string;
  itemCount: number;
  thumbnail: string;
}

/**
 * The playlists a channel publishes.
 *
 * This one is always read over plain HTTP: the mobile build has no binary to
 * list them with, and the desktop build does not need one either.
 */
export async function fetchYoutubeChannelPlaylists(source: string): Promise<YoutubeChannelPlaylist[]> {
  if (!isTauriApp()) {
    throw new Error(translate('YouTube 合集导入目前需要在桌面客户端中使用。'));
  }
  return innertube<YoutubeChannelPlaylist[]>('youtube_channel_playlists_http', { source });
}

/**
 * Search YouTube for channels.
 *
 * The search needs no session, so it works on the mobile build as well.
 */
export async function searchYoutubeChannels(query: string): Promise<YoutubeSubscribedChannel[]> {
  if (!isTauriApp()) {
    throw new Error(translate('YouTube 导入目前需要在桌面或移动客户端中使用。'));
  }
  return innertube<YoutubeSubscribedChannel[]>('youtube_channel_search_http', { query });
}

/**
 * The reasons the InnerTube collectors can refuse with.
 *
 * The backend says what went wrong; the reader's language decides how to
 * say it. Each key is the Chinese sentence the translation table holds, so
 * the reason survives the trip.
 */
const INNERTUBE_ERRORS = {
  unknown_source: '无法识别的 YouTube 链接。',
  not_a_collection: '该链接是单个视频，不是合集。',
  not_a_channel: '该链接不是 YouTube 频道。',
  unknown_channel: '无法识别该 YouTube 频道。',
  no_uploads: '该频道没有可列出的投稿。',
  unreadable_playlist: '无法读取该播放列表。',
  unreadable_subscriptions: '无法读取订阅频道列表。',
  not_signed_in: '请先登录 YouTube 账号后再获取订阅频道。',
  session_expired: 'YouTube 登录状态已失效，请重新登录后再获取订阅频道。',
  network: '无法连接 YouTube，请检查网络后重试。',
  http_status: 'YouTube 拒绝了这次请求，请稍后再试。',
  bad_payload: 'YouTube 返回的数据无法解析，请稍后再试。',
  unknown: 'YouTube 请求失败，请稍后再试。',
} as const;

/**
 * Call one of the InnerTube collectors and turn a refusal into a sentence.
 *
 * The backend reports a reason as a code next to its own message; the
 * message is only the fallback for a reason the table does not know.
 */
async function innertube<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (raw) {
    const detail = raw as { code?: string; message?: string } | null;
    const code = detail && typeof detail === 'object' ? detail.code : undefined;
    if (code && code in INNERTUBE_ERRORS) {
      const known = code as keyof typeof INNERTUBE_ERRORS;
      throw new Error(translate(INNERTUBE_ERRORS[known]));
    }
    throw new Error(
      typeof raw === 'string'
        ? raw
        : detail?.message || translate(INNERTUBE_ERRORS.unknown),
    );
  }
}

/** Extract a YouTube video id from any common URL shape (or a bare id). */
export function youtubeVideoIdOf(source: string): string | undefined {
  const trimmed = source.trim();
  if (/^[\w-]{11}$/.test(trimmed) && !trimmed.includes('/') && !trimmed.includes('.')) {
    return trimmed;
  }
  let host = '';
  let path = '';
  let params: URLSearchParams | null = null;
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    host = url.hostname.toLowerCase();
    path = url.pathname.replace(/^\//, '');
    params = url.searchParams;
  } catch {
    return undefined;
  }
  const idFrom = (value: string | null | undefined) => {
    if (!value) return undefined;
    const id = value.split('&')[0]!;
    return /^[\w-]{11}$/.test(id) ? id : undefined;
  };
  if (host === 'youtu.be') return idFrom(path);
  if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
    const fromQuery = idFrom(params?.get('v'));
    if (fromQuery) return fromQuery;
    for (const kind of ['shorts/', 'embed/', 'live/']) {
      if (path.startsWith(kind)) return idFrom(path.slice(kind.length));
    }
  }
  return undefined;
}

/** Resolve metadata + caption tracks via the Rust backend (watch page scrape). */
export async function fetchYoutubeInfo(source: string): Promise<YoutubeVideoInfo> {
  if (!isTauriApp()) {
    throw new Error(translate('YouTube 导入目前需要在桌面或移动客户端中使用。'));
  }
  const info = await invoke<YoutubeVideoInfo>('youtube_video_info', { source });
  // Normalize ArrayBuffer-ish payload from the IPC bridge.
  if (Array.isArray(info.coverJpeg)) info.coverJpeg = new Uint8Array(info.coverJpeg);
  return info;
}

/**
 * Whether a video can be played in an embedded player.
 * Members-only videos do not raise an error there: the player only shows a
 * paywall, so the check has to come from the page itself.
 */
export async function isYoutubePlaybackRestricted(source: string): Promise<boolean> {
  if (!isTauriApp()) return false;
  try {
    return await invoke<boolean>('youtube_playback_restricted', { source });
  } catch {
    return false;
  }
}

export interface YoutubeCueSummary {
  count: number;
  chunked: boolean;
}

/** Pull the cached transcript back in small chunks (big IPC payloads get dropped on macOS WKWebView). */
async function fetchCachedCues(videoId: string, count: number): Promise<YoutubeCue[]> {
  const chunks: YoutubeCue[] = [];
  for (let offset = 0; offset < count; offset += 40) {
    const part = await invoke<YoutubeCue[]>('youtube_transcript_chunk', { videoId, offset });
    chunks.push(...part);
  }
  return chunks;
}

/**
 * Pick the caption track to import.
 *
 * English first (it is the language the translation pipeline expects), then
 * Chinese, then whatever the video offers. Members-only videos often expose
 * only a Chinese track, so the fallback matters.
 */
export function pickYoutubeCaptionTrack(
  tracks: YoutubeCaptionTrack[],
): YoutubeCaptionTrack | undefined {
  if (tracks.length === 0) return undefined;
  const english = tracks.findIndex((track) => track.languageCode.startsWith('en'));
  if (english >= 0) return tracks[english];
  const chinese = tracks.findIndex((track) => track.languageCode.startsWith('zh'));
  if (chinese >= 0) return tracks[chinese];
  return tracks[0];
}

export async function fetchYoutubeCues(track: YoutubeCaptionTrack): Promise<YoutubeCue[]> {
  // Try the in-app timedtext path first; on empty/blocked responses fall back to
  // the local yt-dlp binary (works where datacenter HTTP is bot-gated).
  try {
    const cues = await invoke<YoutubeCue[]>('youtube_caption_cues', { baseUrl: track.baseUrl });
    if (cues.length > 0) return cues;
  } catch (error) {
    console.warn('timedtext path failed, falling back to yt-dlp', error);
  }
  const videoId = extractIdFromBaseUrl(track.baseUrl) ?? '';
  const summary = await invoke<YoutubeCueSummary>('youtube_transcript_with_fallback', { baseUrl: track.baseUrl, videoId });
  if (summary.chunked && summary.count > 0) {
    return fetchCachedCues(videoId, summary.count);
  }
  return [];
}

/**
 * Re-fetch a video book's transcript and rebuild its chapters.
 *
 * The transcript is captured through the InnerTube (visionOS client) flow,
 * which mints caption URLs without the browser PO-Token gate; the plain
 * timedtext URL from the watch page often comes back empty or rate-limited.
 * Returns the number of cues written, or 0 when nothing could be fetched.
 */
export async function refreshYoutubeSubtitles(
  videoId: string,
): Promise<number> {
  const info = await fetchYoutubeInfo(videoId);
  if (info.captionTracks.length === 0) return 0;
  const english = info.captionTracks.findIndex((track) => track.languageCode.startsWith('en'));
  const track = info.captionTracks[english >= 0 ? english : 0]!;
  const cues = await fetchYoutubeCues(track);
  return cues.length;
}

function extractIdFromBaseUrl(baseUrl: string): string | undefined {
  const match = /[?&]v=([\w-]{11})/.exec(baseUrl);
  return match?.[1];
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('cover read failed'));
    reader.readAsDataURL(blob);
  });
}

/**
 * The line that stands in for a missing transcript.
 *
 * On Android the app has no downloader to fall back on, so a video whose
 * captions could not be fetched has to say so instead of pretending the
 * video simply has none: the reader can retry from the reading page, but
 * only if the book tells them why it is empty.
 */
function placeholderText(
  info: YoutubeVideoInfo,
): '该视频暂无字幕文本，可直接播放。' | '这个视频没有可用的字幕，只能直接播放。' | '没能取到这个视频的字幕，可以在阅读页重试。' {
  if (!isAndroidRuntime() && !isIosRuntime()) return '该视频暂无字幕文本，可直接播放。';
  return info.captionTracks.length === 0
    ? '这个视频没有可用的字幕，只能直接播放。'
    : '没能取到这个视频的字幕，可以在阅读页重试。';
}

/** Build the YouTube video book: chapters from cues, thumbnail cover, meta.youtubeVideoId. */
export async function buildYoutubeBook(
  info: YoutubeVideoInfo,
  cues: SubtitleCue[],
): Promise<ParsedBookResult> {
  const { buildImportedBook } = await import('../parsers/importedBook');
  const { parseTitleAndAuthorFromFilename } = await import('../parsers/coverGenerator');
  const guessed = parseTitleAndAuthorFromFilename(info.title);
  const sections: { title: string; blocks: BookBlock[] }[] = cues.length
    ? cueSections(cues).map((section, index) => ({
      title: `${index + 1} · ${formatClock(section.cues[0]!.start)} – ${formatClock(section.cues[section.cues.length - 1]!.end)}`,
      blocks: section.cues.map((cue) => ({
        type: 'paragraph',
        text: cue.text,
        cueStart: Math.round(cue.start * 1000) / 1000,
        cueEnd: Math.round(cue.end * 1000) / 1000,
      } satisfies BookBlock)),
    }))
    : [{
      title: translate('视频'),
      blocks: [{
        type: 'paragraph',
        text: translate(placeholderText(info)),
        cueStart: 0,
        cueEnd: info.durationSeconds || 0,
        isPlaceholder: true,
      } satisfies BookBlock],
    }];
  const coverDataUrl = await coverDataUrlOf(info);
  const parsed = buildImportedBook(
    { name: `${info.title}.yt`, size: info.durationSeconds || 1 },
    'video',
    sections,
    {
      title: info.title,
      author: info.author || guessed.author,
      coverDataUrl,
    },
    createBookId(info.videoId, 0),
  );
  parsed.meta.youtubeVideoId = info.videoId;
  // Remember when the embed will not play the video, so the reader can
  // fetch a local copy straight away.
  parsed.meta.youtubeRestricted = info.restrictedPlayback || undefined;
  parsed.meta.mediaDuration = info.durationSeconds || lastEnd(cues);
  parsed.meta.mediaHasVideo = true;
  return parsed;
}

async function coverDataUrlOf(info: YoutubeVideoInfo): Promise<string | undefined> {
  try {
    if (info.coverJpeg && (info.coverJpeg instanceof Uint8Array || Array.isArray(info.coverJpeg))) {
      const bytes = info.coverJpeg instanceof Uint8Array ? info.coverJpeg : new Uint8Array(info.coverJpeg);
      if (bytes.length > 0) return await blobToDataUrl(new Blob([bytes.slice()], { type: 'image/jpeg' }));
    }
    const response = await fetch(info.thumbnailUrl, { mode: 'cors' });
    if (response.ok) return await blobToDataUrl(await response.blob());
  } catch {
    // Shelf falls back to the theme cover when no artwork is available.
  }
  return undefined;
}


function lastEnd(cues: SubtitleCue[]): number {
  return cues.length ? cues[cues.length - 1]!.end : 0;
}

// ---------------------------------------------------------------------------
// Video download (embed-restricted videos): in-app cookie login + yt-dlp
// ---------------------------------------------------------------------------

export interface YoutubeDownloadProgress {
  bookId: string;
  phase: 'resolving' | 'downloading' | 'merging' | 'done' | 'error';
  percent: number;
  message: string;
}

export interface YoutubeDownloadResult {
  fileName: string;
  sizeBytes: number;
}

/**
 * Open the sign-in window.
 *
 * The desktop build opens the system browser and reads the session out of a
 * local browser afterwards, so it answers `false`: the session still has to
 * be lifted. The mobile build opens a window of its own and hands the
 * session over, so it answers `true` and the session is ready to use.
 */
export async function openYoutubeLogin(): Promise<boolean> {
  return invoke<boolean>('youtube_open_login');
}

/** The outcome of lifting a browser's YouTube cookies. */
export interface YoutubeBrowserLogin {
  browser: string;
  signedIn: boolean;
}
/**
 * Why a browser's cookies could not be read.
 *
 * `locked` is the interesting one: Chrome and Edge encrypt their cookie
 * store, so no third-party program can read the session out of them.
 * `running` means the browser was still open and kept its cookie database
 * locked, so the app never even got as far as the encryption.
 */
export type YoutubeProbeFailure =
  | 'locked'
  | 'running'
  | 'missing'
  | 'unsupported'
  | 'timeout'
  | 'unknown';

/**
 * How a browser protects its cookie store.
 *
 * Chrome and Edge bind the cookie key to the browser process (app-bound
 * encryption). The browser has an enterprise policy for that, and the app
 * can turn it off for the current user — the browser then stores cookies
 * the app can read.
 */
export interface YoutubeBrowserEncryption {
  /** The app knows how to turn this browser's protection off. */
  canDisable: boolean;
  /** The protection is already off. */
  disabled: boolean;
  /** Where the switch lives, for a user who would rather edit it by hand. */
  path: string | null;
  /** The command that turns the switch off for the current user. */
  command: string | null;
  /** The command that turns it off machine-wide. */
  adminCommand: string | null;
  /** The command that turns the switch back on. */
  restoreCommand: string | null;
  /** The command that turns it back on machine-wide. */
  adminRestoreCommand: string | null;
}

/**
 * Why the app could not flip the browser's encryption switch.
 *
 * `access_denied` is the interesting one: the machine keeps policies for
 * administrators only, so the user has to allow the app to ask for those
 * rights. `overridden` means a machine-wide policy is in charge,
 * `cancelled` that the user closed the administrator prompt, and `timeout`
 * that the prompt was left standing for too long.
 */
export interface YoutubeEncryptionError {
  code:
    | 'not_supported'
    | 'access_denied'
    | 'overridden'
    | 'cancelled'
    | 'timeout'
    | 'unknown';
  number: number | null;
  message: string;
}

/** What probing one browser for a YouTube sign-in found. */
export interface YoutubeBrowserProbe {
  id: string;
  name: string;
  signedIn: boolean;
  failure: YoutubeProbeFailure | null;
  /** How the browser protects its cookies, when the app knows. */
  encryption?: YoutubeBrowserEncryption | null;
}

/** How long a probe answer is reused before the browsers are asked again. */
const PROBE_TTL = 120_000;

let probeCache: { at: number; probes: YoutubeBrowserProbe[] } | null = null;

/**
 * Ask every browser at once whether it holds a YouTube sign-in, and why
 * the ones that do not could not be read.
 *
 * The reasons matter: a browser the user never signed in to needs a click,
 * a browser whose cookies are encrypted needs a different browser.
 *
 * The answer is kept for a while: probing starts yt-dlp for every browser
 * the user has, and that takes a few seconds.
 */
export async function fetchYoutubeBrowserProbes(force = false): Promise<YoutubeBrowserProbe[]> {
  if (!isTauriApp()) return [];
  if (!force && probeCache && Date.now() - probeCache.at < PROBE_TTL) return probeCache.probes;
  try {
    const probes = await invoke<YoutubeBrowserProbe[]>('youtube_probe_browsers');
    probeCache = { at: Date.now(), probes };
    return probes;
  } catch {
    return [];
  }
}

/**
 * Lift the YouTube session a browser already holds.
 *
 * The sign-in itself happens in the system browser (it is the only one that
 * can show the system's passkey prompt); the app only reads the cookies
 * that result from it.
 */
export async function importYoutubeBrowserCookies(browser?: string): Promise<YoutubeBrowserLogin> {
  if (!isTauriApp()) {
    throw new Error(translate('YouTube 登录目前需要在桌面客户端中使用。'));
  }
  if (browser) {
    return invoke<YoutubeBrowserLogin>('youtube_import_browser_cookies_from', { browser });
  }
  return invoke<YoutubeBrowserLogin>('youtube_import_browser_cookies');
}

/**
 * Turn the browser's app-bound encryption off (or back on).
 *
 * `enabled` is the value of the browser's policy itself: `false` turns the
 * protection off, `true` turns it back on. It is not "should the button be
 * pressed" — handing over the current state instead of the wanted one is
 * what leaves the browser encrypting its cookies.
 *
 * The browser has to be restarted afterwards, and the cookies it already
 * encrypted stay encrypted: the user signs in to YouTube again to get
 * cookies the app can read.
 */
export async function setYoutubeBrowserEncryption(
  browser: string,
  enabled: boolean,
): Promise<YoutubeBrowserEncryption> {
  if (!isTauriApp()) {
    throw new Error(translate('当前系统无法修改浏览器的加密设置。'));
  }
  try {
    return await invoke<YoutubeBrowserEncryption>('youtube_set_browser_encryption', { browser, enabled });
  } catch (raw) {
    throw encryptionError(raw);
  }
}

/**
 * Turn the browser's app-bound encryption off (or back on) with the rights
 * an administrator has.
 *
 * The machine-wide policy is what the browser reads first, and writing it
 * needs the administrator's consent, which Windows asks for when the app
 * hands the write over.
 */
export async function setYoutubeBrowserEncryptionElevated(
  browser: string,
  enabled: boolean,
): Promise<YoutubeBrowserEncryption> {
  if (!isTauriApp()) {
    throw new Error(translate('当前系统无法修改浏览器的加密设置。'));
  }
  try {
    return await invoke<YoutubeBrowserEncryption>('youtube_set_browser_encryption_elevated', { browser, enabled });
  } catch (raw) {
    throw encryptionError(raw);
  }
}

/**
 * Turn what the backend refused into an error the interface can read.
 *
 * A refused write is not a dead end: the interface offers the command that
 * does the same thing, so the user is not stuck at an error message.
 */
function encryptionError(raw: unknown): Error & { code?: string } {
  const detail = raw as Partial<YoutubeEncryptionError> | null;
  if (detail && typeof detail === 'object' && typeof detail.code === 'string') {
    const error = new Error(
      encryptionMessage(detail.code, detail.number ?? null, detail.message),
    ) as Error & { code?: string };
    error.code = detail.code;
    return error;
  }
  return new Error(String(raw));
}

/**
 * The sentence that goes with the backend's reason.
 *
 * The backend answers with a code so that every language can say it its
 * own way.
 */
function encryptionMessage(code: string, number: number | null, fallback?: string): string {
  if (code === 'access_denied') {
    return translate('当前用户没有写入注册表策略的权限，请用「以管理员身份」那个按钮。');
  }
  if (code === 'overridden') {
    return translate('这台电脑的管理员策略盖过了你的修改，请用「以管理员身份」那个按钮。');
  }
  if (code === 'cancelled') {
    return translate('你取消了管理员授权，注册表策略没有修改。');
  }
  if (code === 'not_supported') {
    return translate('该浏览器没有可以关闭的 Cookie 加密保护。');
  }
  if (code === 'unknown') {
    return translate('无法写入注册表策略（错误码 {number}）。', { number: number ?? '?' });
  }
  return fallback || translate('当前系统无法修改浏览器的加密设置。');
}

/**
 * Take over a cookie jar the browser exported (a cookies.txt file).
 *
 * This is the way in for a browser whose cookie store the app cannot read:
 * Chrome and Edge encrypt theirs, but an extension can export them.
 */
export async function importYoutubeCookieFile(path: string): Promise<boolean> {
  if (!isTauriApp()) {
    throw new Error(translate('YouTube 登录目前需要在桌面客户端中使用。'));
  }
  return invoke<boolean>('youtube_import_cookies_file', { path });
}

/** Ask the user for a cookies.txt file exported from their browser. */
export async function pickYoutubeCookieFile(): Promise<string | null> {
  if (!isTauriApp()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [{ name: 'Cookie 文件', extensions: ['txt', 'cookies'] }],
  });
  return typeof picked === 'string' ? picked : null;
}

export async function saveYoutubeCookies(): Promise<boolean> {
  return invoke<boolean>('youtube_save_cookies');
}

export async function hasYoutubeCookies(): Promise<boolean> {
  if (!('__TAURI_INTERNALS__' in window)) return false;
  try {
    return await invoke<boolean>('youtube_has_cookies');
  } catch {
    return false;
  }
}

export async function clearYoutubeCookies(): Promise<void> {
  await invoke('youtube_clear_cookies');
}

export async function downloadYoutubeVideo(
  videoId: string,
  bookId: string,
  audioOnly = false,
): Promise<YoutubeDownloadResult> {
  // The mobile build ships no downloader, so a local copy of the video is
  // not something it can offer.
  if (isAndroidRuntime() || isIosRuntime()) {
    throw new Error(translate('当前平台不支持下载 YouTube 视频，请改用字幕导入。'));
  }
  return invoke<YoutubeDownloadResult>('youtube_download_video', { videoId, bookId, audioOnly });
}

/** Subscribe to download progress events; returns an unsubscribe function. */
export function onYoutubeDownloadProgress(
  handler: (progress: YoutubeDownloadProgress) => void,
): () => void {
  if (!('__TAURI_INTERNALS__' in window)) return () => undefined;
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void import('@tauri-apps/api/event').then(({ listen }) =>
    listen<YoutubeDownloadProgress>('youtube-download', (event) => {
      if (!cancelled) handler(event.payload);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }),
  );
  return () => {
    cancelled = true;
    unlisten?.();
  };
}
