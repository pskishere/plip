/**
 * Classify a pasted YouTube URL into the kind of thing it points at.
 *
 * This module deliberately has no dependencies so it can be unit-tested
 * directly: the importer needs to tell a single video apart from a playlist
 * or a channel, because the latter two become collections.
 */

/** One entry inside a playlist / channel listing. */
export interface YoutubePlaylistItem {
  videoId: string;
  title: string;
  durationSeconds: number;
  thumbnail: string;
}

/** A playlist or a channel's uploads, with every entry listed. */
export interface YoutubePlaylistInfo {
  title: string;
  author: string;
  playlistId: string;
  thumbnail: string;
  itemCount: number;
  items: YoutubePlaylistItem[];
}

/** A channel the signed-in account subscribes to. */
export interface YoutubeSubscribedChannel {
  channelId: string;
  title: string;
  handle: string;
  thumbnail: string;
}

export type YoutubeSourceKind = 'video' | 'playlist' | 'channel';

export interface YoutubeSource {
  kind: YoutubeSourceKind;
  /** The video id, playlist id (PL…) or channel id, depending on `kind`. */
  id: string;
  /** A canonical URL that can be handed back to the resolver. */
  url: string;
}

export function classifyYoutubeSource(source: string): YoutubeSource | undefined {
  const trimmed = source.trim();
  if (!trimmed) return undefined;
  if (/^[\w-]{11}$/.test(trimmed) && !trimmed.includes('/') && !trimmed.includes('.')) {
    return { kind: 'video', id: trimmed, url: `https://www.youtube.com/watch?v=${trimmed}` };
  }
  const withoutScheme = trimmed.includes('://') ? trimmed.split('://')[1]! : trimmed;
  const slash = withoutScheme.indexOf('/');
  const host = (slash < 0 ? withoutScheme : withoutScheme.slice(0, slash)).toLowerCase();
  if (!host.includes('youtube.com') && !host.includes('youtu.be')) return undefined;
  const rest = slash < 0 ? '' : withoutScheme.slice(slash + 1);
  const questionMark = rest.indexOf('?');
  const path = (questionMark < 0 ? rest : rest.slice(0, questionMark)).replace(/\/+$/, '');
  const query = questionMark < 0 ? '' : rest.slice(questionMark + 1);
  const param = (name: string) => {
    for (const pair of query.split('&')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      if (pair.slice(0, eq) === name) return pair.slice(eq + 1);
    }
    return undefined;
  };

  // A watch URL points at a video even when it carries a playlist id: the
  // playlist is only the context around that video.
  const videoId = param('v');
  if (videoId && videoId.length === 11) {
    return { kind: 'video', id: videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
  }
  const list = param('list');
  if (list && list !== 'RD') {
    return { kind: 'playlist', id: list, url: `https://www.youtube.com/playlist?list=${list}` };
  }
  if (path.startsWith('channel/') && path.length > 'channel/'.length) {
    const channelId = path.slice('channel/'.length);
    return { kind: 'channel', id: channelId, url: `https://www.youtube.com/channel/${channelId}` };
  }
  if (path.startsWith('@') && path.length > 1) {
    const handle = path.slice(1);
    return { kind: 'channel', id: handle, url: `https://www.youtube.com/@${handle}` };
  }
  return undefined;
}
