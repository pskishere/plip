import type { BookBlock, CollectionMeta, ParsedBookResult } from '../../types/book';
import { createBookId, parseTitleAndAuthorFromFilename } from '../../lib/parsers/coverGenerator';
import { buildImportedBook } from '../../lib/parsers/importedBook';
import { cueSections, type SubtitleCue } from '../../lib/parsers/subtitleParser';
import { formatClock } from '../../lib/utils/clock';
import { isPrivateOrLocalHostname, type MediaSourceAdapter } from './sourceProtocol';
import type { ManagedPluginRecord } from './pluginRuntime';
import { collectionSourcePluginId, YOUTUBE_SOURCE_PLUGIN_ID } from '../../lib/media/mediaSourceIdentity';

export type ResolvedPluginMedia = Awaited<ReturnType<MediaSourceAdapter['resolveMedia']>>;
export type ResolvedPluginCollection = Awaited<ReturnType<NonNullable<MediaSourceAdapter['resolveCollection']>>>;
export type PluginCaptionTrack = NonNullable<ResolvedPluginMedia['captionTracks']>[number];

export interface PluginMediaBookLabels {
  videoSectionTitle: string;
  emptyTranscriptPlaceholder: string;
}

export interface PluginMediaRuntimeLike {
  refresh: () => Promise<ReadonlyArray<ManagedPluginRecord>>;
  getInstalled?: () => ReadonlyArray<ManagedPluginRecord>;
  findMediaPluginForUrl: (rawUrl: string) => ManagedPluginRecord | null;
  resolveMedia: (pluginId: string, url: string) => Promise<ResolvedPluginMedia>;
  resolveCollection?: (pluginId: string, url: string) => Promise<ResolvedPluginCollection>;
  fetchCaptions: (pluginId: string, trackId: string) => Promise<SubtitleCue[]>;
}

export type PluginMediaImportOutcome =
  | { matched: false }
  | {
      matched: true;
      kind: 'book';
      pluginId: string;
      parsed: ParsedBookResult;
      cuesCount: number;
    }
  | {
      matched: true;
      kind: 'collection';
      pluginId: string;
      sourceUrl: string;
      collection: ResolvedPluginCollection;
      coverDataUrl?: string;
    };

export type PluginCollectionRefreshOutcome =
  | { handled: false }
  | {
      handled: true;
      pluginId: string;
      sourceUrl: string;
      collection: ResolvedPluginCollection;
      coverDataUrl?: string;
    };

export type PluginCollectionItemImportOutcome =
  | { handled: false }
  | { handled: true; error: 'invalid_item_url' }
  | {
      handled: true;
      error?: undefined;
      pluginId: string;
      parsed: ParsedBookResult;
      cuesCount: number;
    };

/**
 * Deterministic collection id shared across devices for external `.plipx` media plugins:
 * `col_<pluginId>_<externalId>` with safe identifier normalization.
 */
export function canonicalPluginCollectionId(pluginId: string, externalId: string): string {
  const safePlugin = pluginId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeExternal = externalId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return `col_${safePlugin}_${safeExternal}`;
}

const YOUTUBE_VIDEO_ID_RE = /^[\w-]{11}$/;

/**
 * Normalize a user-pasted URL into a safe `https://` URL for plugin matching.
 * Returns null for non-HTTPS schemes, credentials in URLs, or malformed URLs.
 */
export function normalizeExternalMediaUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : !trimmed.includes(':') && trimmed.includes('.')
      ? `https://${trimmed}`
      : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  return parsed.href;
}

/** Validate a direct HTTPS media stream URL returned by a `.plipx` plugin. */
export function isSafeHttpsStreamUrl(rawUrl: string): boolean {
  return normalizeExternalMediaUrl(rawUrl) !== null;
}

/** Extract a YouTube 11-character video id from an embed URL when present. */
export function extractYoutubeEmbedVideoId(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'www.youtube.com' && host !== 'youtube.com' && host !== 'www.youtube-nocookie.com') {
    return null;
  }
  const match = /^\/embed\/([\w-]{11})(?:\/|$)/.exec(parsed.pathname);
  return match?.[1] ?? null;
}

/** Prefer English captions first, then Chinese, then the first available track. */
export function pickPreferredCaptionTrack(
  tracks: ReadonlyArray<PluginCaptionTrack> | undefined,
): PluginCaptionTrack | undefined {
  if (!tracks || tracks.length === 0) return undefined;
  const usable = tracks.filter(
    (track): track is PluginCaptionTrack =>
      Boolean(track && typeof track.id === 'string' && track.id.trim()),
  );
  if (usable.length === 0) return undefined;
  const langOf = (track: PluginCaptionTrack) =>
    typeof track.language === 'string' ? track.language.toLowerCase() : '';
  const english = usable.find((track) => langOf(track).startsWith('en'));
  if (english) return english;
  const chinese = usable.find((track) => langOf(track).startsWith('zh'));
  if (chinese) return chinese;
  return usable[0];
}

function sanitizeCues(cues: ReadonlyArray<SubtitleCue> | undefined): SubtitleCue[] {
  if (!Array.isArray(cues)) return [];
  const valid: SubtitleCue[] = [];
  for (const cue of cues) {
    if (!cue || typeof cue.text !== 'string') continue;
    const text = cue.text.trim();
    const start = Number(cue.start);
    const end = Number(cue.end);
    if (!text || !Number.isFinite(start) || start < 0) continue;
    valid.push({
      start,
      end: Number.isFinite(end) && end >= start ? end : start,
      text,
    });
  }
  return valid;
}

function lastCueEnd(cues: ReadonlyArray<SubtitleCue>): number {
  return cues.length > 0 ? cues[cues.length - 1]!.end : 0;
}

export function buildPluginMediaBook(input: {
  pluginId: string;
  sourceUrl: string;
  media: ResolvedPluginMedia;
  cues?: ReadonlyArray<SubtitleCue>;
  coverDataUrl?: string;
  labels: PluginMediaBookLabels;
}): ParsedBookResult {
  const { pluginId, sourceUrl, media, coverDataUrl, labels } = input;
  const cues = sanitizeCues(input.cues);
  const title = media.title.trim() || media.externalId;
  const guessed = parseTitleAndAuthorFromFilename(title);
  const durationSeconds = typeof media.duration === 'number' && Number.isFinite(media.duration) && media.duration > 0
    ? media.duration
    : lastCueEnd(cues);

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
        title: labels.videoSectionTitle,
        blocks: [{
          type: 'paragraph',
          text: labels.emptyTranscriptPlaceholder,
          cueStart: 0,
          cueEnd: durationSeconds,
          isPlaceholder: true,
        } satisfies BookBlock],
      }];

  const youtubeVideoId =
    (media.playable.kind === 'embed' ? extractYoutubeEmbedVideoId(media.playable.url) : null)
    ?? (pluginId === YOUTUBE_SOURCE_PLUGIN_ID && YOUTUBE_VIDEO_ID_RE.test(media.externalId) ? media.externalId : null);

  const directStreamUrl =
    !youtubeVideoId
    && media.playable.kind === 'stream'
    && /^https:\/\//i.test(media.playable.url.trim())
    && isSafeHttpsStreamUrl(media.playable.url)
      ? media.playable.url.trim()
      : undefined;

  const safeEmbedUrl =
    !youtubeVideoId
    && media.playable.kind === 'embed'
    && /^https:\/\//i.test(media.playable.url.trim())
    && isSafeHttpsStreamUrl(media.playable.url)
      ? media.playable.url.trim()
      : undefined;

  const downloadRequired = !youtubeVideoId && media.playable.kind === 'download-required';

  const isPlayableVideo = Boolean(youtubeVideoId || directStreamUrl || safeEmbedUrl || downloadRequired);
  const bookId = youtubeVideoId
    ? createBookId(youtubeVideoId, 0)
    : createBookId(`${pluginId}:${media.externalId}`, 0);

  const parsed = buildImportedBook(
    { name: `${title}.${youtubeVideoId ? 'yt' : isPlayableVideo ? 'mp4' : 'html'}`, size: Math.max(1, Math.round(durationSeconds || 1)) },
    isPlayableVideo ? 'video' : 'html',
    sections,
    {
      title,
      author: media.author?.trim() || guessed.author,
      ...(coverDataUrl ? { coverDataUrl } : {}),
    },
    bookId,
  );

  parsed.meta.mediaPluginId = pluginId;
  parsed.meta.mediaExternalId = media.externalId;
  if (sourceUrl) {
    parsed.meta.sourceUrl = sourceUrl;
  }
  if (durationSeconds > 0) {
    parsed.meta.mediaDuration = durationSeconds;
  }
  if (youtubeVideoId) {
    parsed.meta.youtubeVideoId = youtubeVideoId;
    parsed.meta.youtubeRestricted = Boolean(media.restricted || media.playable.kind === 'download-required') || undefined;
    if (media.playable.kind === 'download-required') {
      parsed.meta.mediaDownloadRequired = true;
    }
    parsed.meta.mediaHasVideo = true;
  } else if (directStreamUrl) {
    parsed.meta.mediaStreamUrl = directStreamUrl;
    parsed.meta.mediaHasVideo = true;
  } else if (safeEmbedUrl) {
    parsed.meta.mediaEmbedUrl = safeEmbedUrl;
    parsed.meta.mediaHasVideo = true;
  } else if (downloadRequired) {
    parsed.meta.mediaDownloadRequired = true;
    parsed.meta.mediaHasVideo = true;
  }

  return parsed;
}

const SKIP_COLLECTION_FALLBACK_ERRORS: ReadonlySet<string> = new Set([
  'auth_required',
  'network',
  'rate_limited',
  'timeout',
  'plugin_tripped',
]);

const REAL_COLLECTION_ERRORS: ReadonlySet<string> = new Set([
  'auth_required',
  'rate_limited',
  'timeout',
  'network',
  'plugin_tripped',
]);

/**
 * Route a pasted URL through any installed `.plipx` plugin declaring `media-resolve`
 * or `media-collection` and a matching `urlMatchPatterns` entry. Returns `{ matched: false }`
 * when no plugin claims it.
 */
export async function resolvePluginMediaUrl(options: {
  rawUrl: string;
  runtime: PluginMediaRuntimeLike;
  fetchAsset: (pluginId: string, url: string) => Promise<string>;
  labels: PluginMediaBookLabels & {
    resolvingStatus: string;
    captionsStatus: string;
  };
  onStatus?: (status: string) => void;
}): Promise<PluginMediaImportOutcome> {
  const normalizedUrl = normalizeExternalMediaUrl(options.rawUrl);
  if (!normalizedUrl) return { matched: false };

  await options.runtime.refresh();
  const plugin = options.runtime.findMediaPluginForUrl(normalizedUrl);
  if (!plugin) return { matched: false };

  const pluginId = plugin.manifest.id;
  const canResolveMedia = plugin.manifest.capabilities.includes('media-resolve');
  const canResolveCollection =
    plugin.manifest.capabilities.includes('media-collection')
    && typeof options.runtime.resolveCollection === 'function';

  options.onStatus?.(options.labels.resolvingStatus);

  const resolveAsCollection = async (): Promise<PluginMediaImportOutcome> => {
    const collection = await options.runtime.resolveCollection!(pluginId, normalizedUrl);
    let coverDataUrl: string | undefined;
    if (collection.coverUrl) {
      try {
        coverDataUrl = await options.fetchAsset(pluginId, collection.coverUrl);
      } catch {
        // Optional cover fetch.
      }
    }
    return {
      matched: true,
      kind: 'collection',
      pluginId,
      sourceUrl: normalizedUrl,
      collection,
      coverDataUrl,
    };
  };

  if (!canResolveMedia && canResolveCollection) {
    return resolveAsCollection();
  }

  let media: ResolvedPluginMedia;
  try {
    media = await options.runtime.resolveMedia(pluginId, normalizedUrl);
  } catch (mediaError) {
    const msg = mediaError instanceof Error ? mediaError.message : String(mediaError);
    if (canResolveCollection && !SKIP_COLLECTION_FALLBACK_ERRORS.has(msg)) {
      try {
        return await resolveAsCollection();
      } catch (collectionError) {
        const colMsg = collectionError instanceof Error ? collectionError.message : String(collectionError);
        if (REAL_COLLECTION_ERRORS.has(colMsg)) {
          throw collectionError;
        }
        // Fall through and report the original media error when neither matched.
      }
    }
    throw mediaError;
  }

  let cues: SubtitleCue[] = [];
  if (plugin.manifest.capabilities.includes('media-subtitles')) {
    const track = pickPreferredCaptionTrack(media.captionTracks);
    if (track) {
      options.onStatus?.(options.labels.captionsStatus);
      try {
        cues = await options.runtime.fetchCaptions(pluginId, track.id);
      } catch {
        // Proceed without subtitles when captions fail or are rate-limited.
      }
    }
  }

  let coverDataUrl: string | undefined;
  if (media.coverUrl) {
    try {
      coverDataUrl = await options.fetchAsset(pluginId, media.coverUrl);
    } catch {
      // Optional cover fetch; shelf falls back to generated cover theme.
    }
  }

  const parsed = buildPluginMediaBook({
    pluginId,
    sourceUrl: normalizedUrl,
    media,
    cues,
    coverDataUrl,
    labels: options.labels,
  });

  return {
    matched: true,
    kind: 'book',
    pluginId,
    parsed,
    cuesCount: cues.length,
  };
}

function defaultCollectionRefreshUrl(collection: CollectionMeta): string | null {
  if (collection.sourceUrl) return normalizeExternalMediaUrl(collection.sourceUrl);
  if (collection.source === 'youtube-channel') {
    const id = collection.youtubeChannelId ?? collection.youtubePlaylistId;
    if (!id) return null;
    return id.startsWith('UC')
      ? `https://www.youtube.com/channel/${id}`
      : `https://www.youtube.com/@${id}`;
  }
  if (collection.source === 'youtube-playlist') {
    const id = collection.youtubePlaylistId;
    return id ? `https://www.youtube.com/playlist?list=${id}` : null;
  }
  return null;
}

function resolvePluginForCollection(
  installed: ReadonlyArray<ManagedPluginRecord>,
  collection: CollectionMeta,
  capability: 'media-resolve' | 'media-collection',
): ManagedPluginRecord | null {
  const targetId = collectionSourcePluginId(collection);
  if (!targetId) return null;
  return (
    installed.find(
      (record) =>
        record.enabled !== false
        && record.manifest.id === targetId
        && record.manifest.capabilities.includes(capability),
    ) ?? null
  );
}

/**
 * Refresh an existing shelf collection through its owning `.plipx` media plugin
 * (or installed `plip.youtube` for YouTube collections). Returns `{ handled: false }`
 * when no installed plugin claims the collection so callers can fall back cleanly.
 */
export async function refreshPluginCollection(options: {
  collection: CollectionMeta;
  runtime: PluginMediaRuntimeLike;
  fetchAsset: (pluginId: string, url: string) => Promise<string>;
}): Promise<PluginCollectionRefreshOutcome> {
  const sourceUrl = defaultCollectionRefreshUrl(options.collection);
  if (!sourceUrl || typeof options.runtime.resolveCollection !== 'function') {
    return { handled: false };
  }
  const installed = await options.runtime.refresh();
  const plugin = resolvePluginForCollection(installed, options.collection, 'media-collection');
  if (!plugin) return { handled: false };

  const pluginId = plugin.manifest.id;
  const collection = await options.runtime.resolveCollection(pluginId, sourceUrl);
  let coverDataUrl: string | undefined;
  if (collection.coverUrl) {
    try {
      coverDataUrl = await options.fetchAsset(pluginId, collection.coverUrl);
    } catch {
      // Optional cover fetch.
    }
  }
  return {
    handled: true,
    pluginId,
    sourceUrl,
    collection,
    coverDataUrl,
  };
}

/**
 * Import one pending entry from a plugin-owned (or `plip.youtube`-handled) collection
 * through the installed `.plipx` media plugin runtime.
 */
export async function importPluginCollectionItem(options: {
  collection: CollectionMeta;
  itemId: string;
  itemUrl?: string;
  runtime: PluginMediaRuntimeLike;
  fetchAsset: (pluginId: string, url: string) => Promise<string>;
  labels: PluginMediaBookLabels & {
    resolvingStatus: string;
    captionsStatus: string;
  };
  onStatus?: (status: string) => void;
}): Promise<PluginCollectionItemImportOutcome> {
  const installed = await options.runtime.refresh();
  const plugin = resolvePluginForCollection(installed, options.collection, 'media-resolve');
  if (!plugin) return { handled: false };

  const pluginId = plugin.manifest.id;
  const trimmedItemUrl = options.itemUrl?.trim() ?? '';
  let resolveTarget: string;
  let bookSourceUrl: string;
  if (trimmedItemUrl) {
    const normalizedUrl = normalizeExternalMediaUrl(trimmedItemUrl);
    if (!normalizedUrl) return { handled: true, error: 'invalid_item_url' };
    resolveTarget = normalizedUrl;
    bookSourceUrl = normalizedUrl;
  } else if (pluginId === YOUTUBE_SOURCE_PLUGIN_ID) {
    const normalizedUrl = normalizeExternalMediaUrl(`https://www.youtube.com/watch?v=${options.itemId}`);
    if (!normalizedUrl) return { handled: true, error: 'invalid_item_url' };
    resolveTarget = normalizedUrl;
    bookSourceUrl = normalizedUrl;
  } else {
    const trimmedId = options.itemId.trim();
    if (!trimmedId) return { handled: true, error: 'invalid_item_url' };
    resolveTarget = trimmedId;
    bookSourceUrl = normalizeExternalMediaUrl(options.collection.sourceUrl ?? '') ?? '';
  }

  options.onStatus?.(options.labels.resolvingStatus);
  const media = await options.runtime.resolveMedia(pluginId, resolveTarget);

  let cues: SubtitleCue[] = [];
  if (plugin.manifest.capabilities.includes('media-subtitles')) {
    const track = pickPreferredCaptionTrack(media.captionTracks);
    if (track) {
      options.onStatus?.(options.labels.captionsStatus);
      try {
        cues = await options.runtime.fetchCaptions(pluginId, track.id);
      } catch {
        // Proceed without subtitles when captions fail.
      }
    }
  }

  let coverDataUrl: string | undefined;
  if (media.coverUrl) {
    try {
      coverDataUrl = await options.fetchAsset(pluginId, media.coverUrl);
    } catch {
      // Optional cover fetch.
    }
  }

  const parsed = buildPluginMediaBook({
    pluginId,
    sourceUrl: bookSourceUrl,
    media,
    cues,
    coverDataUrl,
    labels: options.labels,
  });

  return {
    handled: true,
    pluginId,
    parsed,
    cuesCount: cues.length,
  };
}
