import type { CollectionMeta, ParsedBookResult } from '../../types/book';
import type { SubtitleCue } from '../parsers/subtitleParser';
import { translate, type Message } from '../i18n';
import {
  buildPluginMediaBook,
  importPluginCollectionItem,
  normalizeExternalMediaUrl,
  pickPreferredCaptionTrack,
  refreshPluginCollection,
  resolvePluginMediaUrl,
  type PluginCollectionItemImportOutcome,
  type PluginCollectionRefreshOutcome,
  type PluginMediaImportOutcome,
  type ResolvedPluginCollection,
  type ResolvedPluginMedia,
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
  invalid_response: '暂时无法识别这个链接，请检查后重试。',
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
    resolvingStatus: translate('正在获取内容…'),
    captionsStatus: translate('正在获取字幕…'),
  };
}

export type PluginMediaPreviewOutcome =
  | {
      kind: 'media';
      pluginId: string;
      sourceUrl: string;
      media: ResolvedPluginMedia;
      coverDataUrl?: string;
    }
  | {
      kind: 'collection';
      pluginId: string;
      sourceUrl: string;
      collection: ResolvedPluginCollection;
      coverDataUrl?: string;
    };

const PREVIEW_SKIP_FALLBACK_ERRORS: ReadonlySet<string> = new Set([
  'auth_required',
  'network',
  'rate_limited',
  'timeout',
  'plugin_tripped',
]);

/**
 * Preview a pasted URL through a specific installed `.plipx` media plugin without
 * importing yet, so the drawer can display video subtitle options or collection items.
 */
export async function tryPreviewPluginMediaUrl(
  pluginId: string,
  rawUrl: string,
  capabilities: ReadonlyArray<string>,
): Promise<PluginMediaPreviewOutcome> {
  const normalizedUrl = normalizeExternalMediaUrl(rawUrl);
  if (!normalizedUrl) {
    throw toMediaPluginError('invalid_response');
  }
  const runtime = getNativePluginRuntime();
  await runtime.refresh();
  const canMedia = capabilities.includes('media-resolve');
  const canCollection = capabilities.includes('media-collection');

  const fetchCover = async (coverUrl?: string): Promise<string | undefined> => {
    if (!coverUrl) return undefined;
    try {
      return await fetchPluginAsset(pluginId, coverUrl);
    } catch {
      return undefined;
    }
  };

  const resolveCollection = async (): Promise<PluginMediaPreviewOutcome> => {
    const collection = await runtime.resolveCollection(pluginId, normalizedUrl);
    const coverDataUrl = await fetchCover(collection.coverUrl);
    return { kind: 'collection', pluginId, sourceUrl: normalizedUrl, collection, coverDataUrl };
  };

  try {
    if (!canMedia && canCollection) {
      return await resolveCollection();
    }
    try {
      const media = await runtime.resolveMedia(pluginId, normalizedUrl);
      const coverDataUrl = await fetchCover(media.coverUrl);
      return { kind: 'media', pluginId, sourceUrl: normalizedUrl, media, coverDataUrl };
    } catch (mediaError) {
      const msg = mediaError instanceof Error ? mediaError.message : String(mediaError);
      if (canCollection && !PREVIEW_SKIP_FALLBACK_ERRORS.has(msg)) {
        try {
          return await resolveCollection();
        } catch (colError) {
          const colMsg = colError instanceof Error ? colError.message : String(colError);
          if (PREVIEW_SKIP_FALLBACK_ERRORS.has(colMsg)) {
            throw colError;
          }
        }
      }
      throw mediaError;
    }
  } catch (error) {
    throw toMediaPluginError(error);
  }
}

/**
 * Build a `ParsedBookResult` from an already-previewed `.plipx` media item using an
 * explicitly chosen subtitle track (or `null` for no subtitles).
 */
export async function tryBuildPluginMediaBookWithTrack(input: {
  pluginId: string;
  sourceUrl: string;
  media: ResolvedPluginMedia;
  trackId: string | null;
  coverDataUrl?: string;
  supportsSubtitles: boolean;
}): Promise<{ parsed: ParsedBookResult; cuesCount: number }> {
  let cues: SubtitleCue[] = [];
  if (input.trackId && input.supportsSubtitles) {
    try {
      cues = await getNativePluginRuntime().fetchCaptions(input.pluginId, input.trackId);
    } catch {
      // Proceed without subtitles when captions cannot be fetched.
    }
  }
  const parsed = buildPluginMediaBook({
    pluginId: input.pluginId,
    sourceUrl: input.sourceUrl,
    media: input.media,
    cues,
    coverDataUrl: input.coverDataUrl,
    labels: mediaLabels(),
  });
  return { parsed, cuesCount: cues.length };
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
