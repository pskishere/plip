// Reference `.plipx` media-source adapter running strictly against the host RPC bridge.
// All playback, background video, ffmpeg/yt-dlp downloads, ASR, and login WebViews live in the host.

const YT_ORIGIN = 'https://www.youtube.com';

function extractVideoId(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (/^[\w-]{11}$/.test(input)) return input;
  try {
    const url = new URL(input);
    const host = url.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = url.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[\w-]{11}$/.test(id) ? id : null;
    }
    if (host.endsWith('youtube.com')) {
      const v = url.searchParams.get('v');
      if (v && /^[\w-]{11}$/.test(v)) return v;
      const pathMatch = /^\/(?:shorts|live|embed)\/([\w-]{11})(?:\/|$)/.exec(url.pathname);
      if (pathMatch) return pathMatch[1];
    }
  } catch {
    return null;
  }
  return null;
}

function extractPlaylistId(rawUrl) {
  try {
    const url = new URL(String(rawUrl || '').trim());
    if (url.protocol !== 'https:' || !url.hostname.toLowerCase().endsWith('youtube.com')) return null;
    const list = url.searchParams.get('list');
    return list && list !== 'RD' ? list : null;
  } catch {
    return null;
  }
}

async function innertubePost(path, payload, useAuth) {
  const signedIn = useAuth && (await host.auth.hasCookies());
  const res = await host.http.fetch({
    url: `${YT_ORIGIN}/youtubei/v1/${path}`,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00' } },
      ...payload,
    }),
    redirect: 'deny',
    ...(signedIn ? { auth: { kind: 'sapisidhash', origin: YT_ORIGIN } } : {}),
  });
  if (res.status === 401 || res.status === 403) throw new Error('auth_required');
  if (res.status === 429) throw new Error('rate_limited');
  if (res.status < 200 || res.status >= 300) throw new Error('unavailable');
  try {
    return JSON.parse(res.bodyText);
  } catch {
    throw new Error('invalid_response');
  }
}

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => String((r && r.text) || '')).join('');
  return '';
}

function collectByKey(root, targetKey, out = [], depth = 0) {
  if (!root || typeof root !== 'object' || depth > 14) return out;
  if (Array.isArray(root)) {
    for (const item of root) collectByKey(item, targetKey, out, depth + 1);
    return out;
  }
  for (const [key, val] of Object.entries(root)) {
    if (key === targetKey && val && typeof val === 'object') {
      out.push(val);
    } else if (val && typeof val === 'object') {
      collectByKey(val, targetKey, out, depth + 1);
    }
  }
  return out;
}

function extractChannelBrowseTarget(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (/^UC[\w-]{10,}$/.test(input)) return { browseId: input };
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || !url.hostname.toLowerCase().endsWith('youtube.com')) return null;
    const channelMatch = /^\/channel\/(UC[\w-]{10,})(?:\/|$)/.exec(url.pathname);
    if (channelMatch) return { browseId: channelMatch[1] };
    const handleMatch = /^\/(@[^/]+)(?:\/|$)/.exec(url.pathname);
    if (handleMatch) return { handle: handleMatch[1] };
  } catch {
    return null;
  }
  return null;
}

function pickThumb(thumbnailObj) {
  const list = thumbnailObj && Array.isArray(thumbnailObj.thumbnails) ? thumbnailObj.thumbnails : [];
  const raw = list.length ? String(list[list.length - 1].url || '') : '';
  if (!raw) return undefined;
  return raw.startsWith('//') ? `https:${raw}` : raw;
}

module.exports = {
  async resolveMedia(rawUrl) {
    const videoId = extractVideoId(rawUrl);
    if (!videoId) throw new Error('invalid_response');
    const data = await innertubePost('player', { videoId }, true);
    const details = data && data.videoDetails ? data.videoDetails : {};
    const status = data && data.playabilityStatus ? data.playabilityStatus : {};
    const restricted = status.status === 'UNPLAYABLE' || status.status === 'LOGIN_REQUIRED' || status.playableInEmbed === false;
    const rawTracks = data && data.captions && data.captions.playerCaptionsTracklistRenderer
      ? data.captions.playerCaptionsTracklistRenderer.captionTracks || []
      : [];
    const captionTracks = rawTracks
      .filter((t) => t && t.baseUrl)
      .map((t) => ({
        id: String(t.baseUrl),
        language: String(t.languageCode || ''),
        label: String((t.name && t.name.simpleText) || t.languageCode || ''),
      }));
    const thumbs = details.thumbnail && Array.isArray(details.thumbnail.thumbnails)
      ? details.thumbnail.thumbnails
      : [];
    const coverUrl = thumbs.length ? thumbs[thumbs.length - 1].url : undefined;
    return {
      externalId: videoId,
      title: String(details.title || videoId),
      ...(details.author ? { author: String(details.author) } : {}),
      ...(details.lengthSeconds ? { duration: Number(details.lengthSeconds) } : {}),
      ...(coverUrl ? { coverUrl: String(coverUrl) } : {}),
      restricted,
      playable: restricted
        ? { kind: 'download-required' }
        : { kind: 'embed', url: `https://www.youtube.com/embed/${videoId}` },
      captionTracks,
    };
  },

  async resolveCollection(rawUrl) {
    const playlistId = extractPlaylistId(rawUrl);
    if (!playlistId) throw new Error('invalid_response');
    const data = await innertubePost('browse', { browseId: `VL${playlistId}` }, true);
    const items = Array.isArray(data && data.items)
      ? data.items.map((item) => ({
          externalId: String(item.videoId || ''),
          title: String(item.title || ''),
          durationSeconds: Number(item.durationSeconds || 0),
          thumbnail: String(item.thumbnail || ''),
        })).filter((item) => item.externalId)
      : [];
    return {
      externalId: playlistId,
      kind: 'playlist',
      title: String((data && data.title) || playlistId),
      ...(data && data.author ? { author: String(data.author) } : {}),
      ...(data && data.thumbnail ? { coverUrl: String(data.thumbnail) } : {}),
      items,
    };
  },

  async fetchCaptions(params = {}) {
    const trackUrl = String(params.trackId || '');
    if (!trackUrl) return [];
    const parsed = new URL(trackUrl);
    if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('youtube.com')) {
      throw new Error('invalid_response');
    }
    const res = await host.http.fetch({ url: parsed.href, method: 'GET', redirect: 'deny' });
    if (res.status < 200 || res.status >= 300) throw new Error('unavailable');
    let json;
    try {
      json = JSON.parse(res.bodyText);
    } catch {
      return [];
    }
    const events = Array.isArray(json && json.events) ? json.events : [];
    return events
      .filter((ev) => ev && Array.isArray(ev.segs))
      .map((ev) => ({
        start: Number(ev.tStartMs || 0) / 1000,
        end: (Number(ev.tStartMs || 0) + Number(ev.dDurationMs || 0)) / 1000,
        text: ev.segs.map((seg) => String(seg.utf8 || '')).join('').trim(),
      }))
      .filter((cue) => cue.text);
  },

  async listSubscriptions() {
    if (!(await host.auth.hasCookies())) {
      throw new Error('auth_required');
    }
    const data = await innertubePost('browse', { browseId: 'FEchannels' }, true);
    const renderers = [
      ...collectByKey(data, 'channelRenderer'),
      ...collectByKey(data, 'gridChannelRenderer'),
    ];
    const seen = new Set();
    const results = [];
    for (const r of renderers) {
      const channelId = String(r.channelId || '').trim();
      if (!channelId || seen.has(channelId)) continue;
      seen.add(channelId);
      const title = textOf(r.title).trim() || channelId;
      const canonical = r.navigationEndpoint && r.navigationEndpoint.browseEndpoint && r.navigationEndpoint.browseEndpoint.canonicalBaseUrl
        ? String(r.navigationEndpoint.browseEndpoint.canonicalBaseUrl)
        : '';
      const handle = canonical.startsWith('/@') ? canonical.slice(1) : undefined;
      const coverUrl = pickThumb(r.thumbnail);
      results.push({
        externalId: channelId,
        title,
        ...(handle ? { handle } : {}),
        ...(coverUrl ? { coverUrl } : {}),
        url: `${YT_ORIGIN}/channel/${channelId}`,
      });
    }
    return results;
  },

  async listChannelPlaylists(rawUrl) {
    const target = extractChannelBrowseTarget(rawUrl);
    if (!target) throw new Error('invalid_response');
    let browseId = target.browseId;
    if (!browseId && target.handle) {
      const resolved = await innertubePost('navigation/resolve_url', {
        url: `${YT_ORIGIN}/${target.handle}`,
      }, true);
      browseId = resolved && resolved.endpoint && resolved.endpoint.browseEndpoint
        ? String(resolved.endpoint.browseEndpoint.browseId || '')
        : '';
    }
    if (!browseId) throw new Error('invalid_response');
    const data = await innertubePost('browse', {
      browseId,
      params: 'EglwbGF5bGlzdHPyBgQKAkIA',
    }, true);
    const renderers = [
      ...collectByKey(data, 'gridPlaylistRenderer'),
      ...collectByKey(data, 'playlistRenderer'),
    ];
    const seen = new Set();
    const playlists = [];
    for (const r of renderers) {
      const playlistId = String(r.playlistId || '').trim();
      if (!playlistId || seen.has(playlistId)) continue;
      seen.add(playlistId);
      const title = textOf(r.title).trim() || playlistId;
      const countText = textOf(r.videoCountShortText) || textOf(r.videoCountText) || String(r.videoCount || '');
      const countMatch = /\d+/.exec(countText.replace(/,/g, ''));
      const itemCount = countMatch ? Number(countMatch[0]) : undefined;
      const coverUrl = pickThumb(r.thumbnail);
      playlists.push({
        externalId: playlistId,
        title,
        ...(itemCount !== undefined ? { itemCount } : {}),
        ...(coverUrl ? { coverUrl } : {}),
        url: `${YT_ORIGIN}/playlist?list=${playlistId}`,
      });
    }
    return playlists;
  },
};
