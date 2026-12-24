import type { CollectionMeta } from '../../types/book';
import type { SubtitleCue } from '../parsers/subtitleParser';
import { translate, type Message } from '../i18n';
import {
  importPluginCollectionItem,
  pickPreferredCaptionTrack,
  refreshPluginCollection,
  resolvePluginMediaUrl,
  type PluginCollectionItemImportOutcome,
  type PluginCollectionRefreshOutcome,
  type PluginMediaImportOutcome,
} from '../../core/plugins/mediaBookBuilder';
import {
  normalizeSourceError,
  SOURCE_ERROR_CODES,
  type SourceErrorCode,
} from '../../core/plugins/sourceProtocol';
import { fetchPluginAsset, getNativePluginRuntime } from './pluginHost';

export type MediaPluginErrorCode = SourceErrorCode | 'plugin_tripped';

export interface MediaPluginError extends Error {
  code: MediaPluginErrorCode;
}

const MEDIA_PLUGIN_ERRORS: Record<SourceErrorCode, Message> = {
  network: '媒体源连接失败，请检查网络后重试。',
  timeout: '媒体源响应超时，请重试。',
  rate_limited: '媒体源请求过于频繁，请稍后再试。',
  auth_required: '该媒体源需要登录后才能导入。',
  quota: '今天的媒体源额度已用完，请稍后再试。',
  unavailable: '媒体源暂时无法访问，请稍后重试。',
  invalid_response: '插件无法解析该媒体链接，请检查链接格式。',
  file_unavailable: '该媒体内容当前不可用。',
};

function resolveMediaPluginErrorCode(error: unknown): MediaPluginErrorCode {
  if (error && typeof error === 'object' && 'code' in error) {
    const existing = (error as { code?: unknown }).code;
    if (existing === 'plugin_tripped') return 'plugin_tripped';
    if (typeof existing === 'string' && SOURCE_ERROR_CODES.has(existing as SourceErrorCode)) {
      return existing as SourceErrorCode;
    }
  }
  const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (raw === 'plugin_tripped') return 'plugin_tripped';
  return normalizeSourceError(error);
}

function toMediaPluginError(error: unknown): MediaPluginError {
  const code = resolveMediaPluginErrorCode(error);
  const message =
    code === 'plugin_tripped'
      ? translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。')
      : translate(MEDIA_PLUGIN_ERRORS[code]);
  const wrapped = new Error(message) as MediaPluginError;
  wrapped.code = code;
  return wrapped;
}

function mediaLabels() {
  return {
    videoSectionTitle: translate('视频'),
    emptyTranscriptPlaceholder: translate('该视频暂无字幕文本，可直接播放。'),
    resolvingStatus: translate('正在通过插件解析媒体…'),
    captionsStatus: translate('正在抓取字幕…'),
  };
}

/**
 * Attempt to import a pasted URL through any installed `.plipx` media plugin.
 * Dynamically imported only in non-App-Store native builds so App Store bundles stay clean.
 */
export async function tryImportPluginMediaUrl(
  rawUrl: string,
  options?: { onStatus?: (status: string) => void },
): Promise<PluginMediaImportOutcome> {
  try {
    return await resolvePluginMediaUrl({
      rawUrl,
      runtime: getNativePluginRuntime(),
      fetchAsset: fetchPluginAsset,
      labels: mediaLabels(),
      onStatus: options?.onStatus,
    });
  } catch (error) {
    throw toMediaPluginError(error);
  }
}

/**
 * Attempt to refresh an existing collection through its owning `.plipx` media plugin
 * (or installed `plip.youtube` for YouTube collections).
 */
export async function tryRefreshPluginCollection(
  collection: CollectionMeta,
): Promise<PluginCollectionRefreshOutcome> {
  try {
    return await refreshPluginCollection({
      collection,
      runtime: getNativePluginRuntime(),
      fetchAsset: fetchPluginAsset,
    });
  } catch (error) {
    throw toMediaPluginError(error);
  }
}

/**
 * Attempt to import one pending item inside a collection through the owning
 * `.plipx` media plugin (or installed `plip.youtube`).
 */
export async function tryImportPluginCollectionItem(
  collection: CollectionMeta,
  itemId: string,
  itemUrl?: string,
  options?: { onStatus?: (status: string) => void },
): Promise<PluginCollectionItemImportOutcome> {
  try {
    return await importPluginCollectionItem({
      collection,
      itemId,
      itemUrl,
      runtime: getNativePluginRuntime(),
      fetchAsset: fetchPluginAsset,
      labels: mediaLabels(),
      onStatus: options?.onStatus,
    });
  } catch (error) {
    throw toMediaPluginError(error);
  }
}

/**
 * Attempt to fetch online subtitles for a media item through an installed `.plipx`
 * plugin declaring `media-resolve` and `media-subtitles`.
 * Returns `null` when the plugin is not installed or caption resolution fails.
 */
export async function tryFetchPluginCaptions(
  pluginId: string,
  sourceUrl: string,
): Promise<SubtitleCue[] | null> {
  if (!pluginId || !sourceUrl) return null;
  try {
    const runtime = getNativePluginRuntime();
    const installed = await runtime.refresh();
    const plugin = installed.find(
      (item) =>
        item.manifest.id === pluginId
        && item.manifest.capabilities.includes('media-resolve')
        && item.manifest.capabilities.includes('media-subtitles'),
    );
    if (!plugin) return null;
    const media = await runtime.resolveMedia(plugin.manifest.id, sourceUrl);
    const track = pickPreferredCaptionTrack(media.captionTracks);
    if (!track) return [];
    const cues = await runtime.fetchCaptions(plugin.manifest.id, track.id);
    return Array.isArray(cues) ? cues : [];
  } catch {
    return null;
  }
}

/**
 * Check whether a media item requires a local download rather than embedded
 * playback, according to its owning `.plipx` plugin's `resolveMedia` result.
 * Returns `false` when the plugin is absent or unreachable so the embed is tried.
 */
export async function tryCheckPluginMediaRestricted(
  pluginId: string,
  sourceUrl: string,
): Promise<boolean> {
  if (!pluginId || !sourceUrl) return false;
  try {
    const runtime = getNativePluginRuntime();
    const installed = await runtime.refresh();
    const plugin = installed.find(
      (item) =>
        item.manifest.id === pluginId
        && item.manifest.capabilities.includes('media-resolve'),
    );
    if (!plugin) return false;
    const media = await runtime.resolveMedia(plugin.manifest.id, sourceUrl);
    return Boolean(media.restricted || media.playable.kind === 'download-required');
  } catch {
    return false;
  }
}
