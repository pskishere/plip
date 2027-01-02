export interface VideoSourceCandidate {
  src?: string | null;
  type?: string | null;
}

const PLAYABLE_EXT = /\.(mp4|m4v|webm|mov|ogv)(?:$|[?#])/i;

function declaredMime(type: string | null | undefined): string | undefined {
  const mime = (type || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime.startsWith('video/')) return undefined;
  if (mime.includes('mpegurl') || mime.includes('dash')) return undefined;
  return mime;
}

/**
 * The first source a reading page can play.
 *
 * A bare link is kept only when it is an http(s) file of a known video type,
 * or a path inside the book with a video extension. Streaming playlists are
 * left out: the page player does not load them.
 */
export function pickPlayableVideo(
  candidates: VideoSourceCandidate[],
  resolve: (src: string) => string | null,
): { src: string; mime?: string } | null {
  for (const candidate of candidates) {
    const raw = candidate.src?.trim();
    if (!raw || /^blob:|^javascript:/i.test(raw)) continue;
    const declared = (candidate.type || '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (declared && !declared.startsWith('video/')) continue;
    if (declared.includes('mpegurl') || declared.includes('dash')) continue;
    const src = resolve(raw);
    if (!src) continue;
    const mime = declaredMime(candidate.type);
    const remote = /^https?:\/\//i.test(src);
    const inline = src.startsWith('data:video/');
    const packaged = !remote && !inline && (Boolean(mime) || PLAYABLE_EXT.test(raw));
    if (!inline && !((remote || packaged) && (mime || PLAYABLE_EXT.test(src) || PLAYABLE_EXT.test(raw)))) {
      continue;
    }
    return { src, mime };
  }
  return null;
}

export function resolveHttpUrl(raw: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(raw.trim(), baseUrl).toString();
    return /^https?:\/\//i.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}
