import type { BookBlock, ParsedBookResult } from '../../types/book';
import { createBookId, parseTitleAndAuthorFromFilename } from '../../lib/parsers/coverGenerator';
import { buildImportedBook } from '../../lib/parsers/importedBook';
import { cueSections, type SubtitleCue } from '../../lib/parsers/subtitleParser';
import { formatClock } from '../../lib/utils/clock';
import type { MediaSourceAdapter } from './sourceProtocol';
import type { ManagedPluginRecord } from './pluginRuntime';

export type ResolvedPluginMedia = Awaited<ReturnType<MediaSourceAdapter['resolveMedia']>>;
export type ResolvedPluginCollection = Awaited<ReturnType<NonNullable<MediaSourceAdapter['resolveCollection']>>>;
export type PluginCaptionTrack = NonNullable<ResolvedPluginMedia['captionTracks']>[number];

export interface PluginMediaBookLabels {
  videoSectionTitle: string;
  emptyTranscriptPlaceholder: string;
}

export interface PluginMediaRuntimeLike {
  refresh: () => Promise<ReadonlyArray<ManagedPluginRecord>>;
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
      collection: ResolvedPluginCollection;
      coverDataUrl?: string;
    };

const YOUTUBE_VIDEO_ID_RE = /^[\w-]{11}$/;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower || lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.localhost')) {
    return true;
  }
  // Reject IPv6 literals and bare IPv4 literals so stream URLs must use public DNS hostnames.
  if (lower.startsWith('[') || lower.includes(':')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return true;
  return false;
}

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
  const english = tracks.find((track) => track.language.toLowerCase().startsWith('en'));
  if (english) return english;
  const chinese = tracks.find((track) => track.language.toLowerCase().startsWith('zh'));
  if (chinese) return chinese;
  return tracks[0];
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
    ?? (pluginId === 'plip.youtube' && YOUTUBE_VIDEO_ID_RE.test(media.externalId) ? media.externalId : null);

  const directStreamUrl =
    !youtubeVideoId && media.playable.kind === 'stream' && isSafeHttpsStreamUrl(media.playable.url)
      ? media.playable.url
      : undefined;

  const isPlayableVideo = Boolean(youtubeVideoId || directStreamUrl);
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
  if (durationSeconds > 0) {
    parsed.meta.mediaDuration = durationSeconds;
  }
  if (youtubeVideoId) {
    parsed.meta.youtubeVideoId = youtubeVideoId;
    parsed.meta.youtubeRestricted = Boolean(media.restricted || media.playable.kind === 'download-required') || undefined;
    parsed.meta.mediaHasVideo = true;
  } else if (directStreamUrl) {
    parsed.meta.mediaStreamUrl = directStreamUrl;
    parsed.meta.mediaHasVideo = true;
  } else {
    parsed.meta.sourceUrl = sourceUrl;
  }

  return parsed;
}

/**
 * Route a pasted URL through any installed `.plipx` plugin declaring `media-resolve`
 * and a matching `urlMatchPatterns` entry. Returns `{ matched: false }` when no plugin claims it.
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
  options.onStatus?.(options.labels.resolvingStatus);
  let media: ResolvedPluginMedia;
  try {
    media = await options.runtime.resolveMedia(pluginId, normalizedUrl);
  } catch (mediaError) {
    const canResolveCollection =
      plugin.manifest.capabilities.includes('media-collection')
      && typeof options.runtime.resolveCollection === 'function';
    const msg = mediaError instanceof Error ? mediaError.message : String(mediaError);
    if (canResolveCollection && msg === 'invalid_response') {
      try {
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
          collection,
          coverDataUrl,
        };
      } catch {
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
