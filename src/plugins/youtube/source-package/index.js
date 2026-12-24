// Reference `.plipx` media-source adapter running strictly against the host RPC bridge.
// All playback, background video, ffmpeg/yt-dlp downloads, ASR, and login WebViews live in the host.

const YT_ORIGIN = 'https://www.youtube.com';
const WEB_CLIENT_VERSION = '2.20250101.00.00';
const WEB_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const ANDROID_CLIENT_VERSION = '20.10.38';
const ANDROID_USER_AGENT = `com.google.android.youtube/${ANDROID_CLIENT_VERSION} (Linux; U; Android 11) gzip`;
const MAX_COLLECTION_ITEMS = 200;
const MAX_CONTINUATION_PAGES = 8;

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

async function innertubePost(path, payload, useAuth, clientMode = 'WEB') {
  const signedIn = useAuth && (await host.auth.hasCookies());
  const isAndroid = clientMode === 'ANDROID';
  const context = isAndroid
    ? {
        client: {
          clientName: 'ANDROID',
          clientVersion: ANDROID_CLIENT_VERSION,
          androidSdkVersion: 30,
          hl: 'en',
          gl: 'US',
        },
      }
    : {
        client: {
          clientName: 'WEB',
          clientVersion: WEB_CLIENT_VERSION,
          hl: 'en',
          gl: 'US',
        },
      };
  const headers = isAndroid
    ? {
        'content-type': 'application/json',
        'user-agent': ANDROID_USER_AGENT,
        'accept-language': 'en-US,en;q=0.9',
        'x-youtube-client-name': '3',
        'x-youtube-client-version': ANDROID_CLIENT_VERSION,
      }
    : {
        'content-type': 'application/json',
        'user-agent': WEB_USER_AGENT,
        'accept-language': 'en-US,en;q=0.9',
        'x-youtube-client-name': '1',
        'x-youtube-client-version': WEB_CLIENT_VERSION,
      };
  const res = await host.http.fetch({
    url: `${YT_ORIGIN}/youtubei/v1/${path}?prettyPrint=false`,
    method: 'POST',
    headers,
    body: JSON.stringify({ context, ...payload }),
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

function isPlayabilityRestricted(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.playableInEmbed === false) return true;
  if (status.status === 'LOGIN_REQUIRED' || status.status === 'UNPLAYABLE') return true;
  const blob = JSON.stringify(status).toLowerCase();
  return (
    blob.includes('disabled by the video owner') ||
    blob.includes('playback on other websites has been disabled') ||
    blob.includes('members-only') ||
    blob.includes('members only') ||
    blob.includes('join this channel') ||
    blob.includes('ypcgetoffersendpoint') ||
    blob.includes('会员专属')
  );
}

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.content === 'string') return node.content;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => String((r && r.text) || '')).join('');
  return '';
}

function collectByKey(root, targetKey, out = [], depth = 0) {
  if (!root || typeof root !== 'object' || depth > 20) return out;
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
  if (!thumbnailObj || typeof thumbnailObj !== 'object') return undefined;
  const list = Array.isArray(thumbnailObj.sources) && thumbnailObj.sources.length
    ? thumbnailObj.sources
    : Array.isArray(thumbnailObj.thumbnails)
      ? thumbnailObj.thumbnails
      : [];
  const raw = list.length ? String(list[list.length - 1].url || '') : '';
  if (!raw) return undefined;
  return raw.startsWith('//') ? `https:${raw}` : raw;
}

function parseDurationSeconds(text) {
  const clean = String(text || '').trim();
  if (!clean || !/^[\d:]+$/.test(clean)) return 0;
  let total = 0;
  for (const part of clean.split(':')) {
    const val = Number(part);
    if (!Number.isFinite(val)) return 0;
    total = total * 60 + val;
  }
  return total;
}

function extractLockupDuration(lockup) {
  const badges = collectByKey(lockup && lockup.contentImage, 'thumbnailBadgeViewModel');
  for (const badge of badges) {
    const secs = parseDurationSeconds(textOf(badge.text));
    if (secs > 0) return secs;
  }
  return 0;
}

function extractLockupCount(lockup) {
  const badges = collectByKey(lockup && lockup.contentImage, 'thumbnailBadgeViewModel');
  for (const badge of badges) {
    const text = textOf(badge.text).replace(/,/g, '');
    const match = /\d+/.exec(text);
    if (match) return Number(match[0]);
  }
  return undefined;
}

function extractLockupThumb(lockup) {
  const contentImage = lockup && lockup.contentImage;
  if (!contentImage) return '';
  if (contentImage.thumbnailViewModel && contentImage.thumbnailViewModel.image) {
    return pickThumb(contentImage.thumbnailViewModel.image) || '';
  }
  if (
    contentImage.collectionThumbnailViewModel
    && contentImage.collectionThumbnailViewModel.primaryThumbnail
    && contentImage.collectionThumbnailViewModel.primaryThumbnail.thumbnailViewModel
  ) {
    return pickThumb(contentImage.collectionThumbnailViewModel.primaryThumbnail.thumbnailViewModel.image) || '';
  }
  return '';
}

function extractCollectionVideos(data, seen, out) {
  // Support simplified array fixtures alongside real InnerTube browse/next responses.
  if (Array.isArray(data && data.items)) {
    for (const item of data.items) {
      const videoId = String((item && (item.videoId || item.externalId)) || '').trim();
      if (!videoId || seen.has(videoId)) continue;
      seen.add(videoId);
      out.push({
        externalId: videoId,
        title: String((item && item.title) || videoId),
        durationSeconds: Number((item && item.durationSeconds) || 0),
        thumbnail: String((item && item.thumbnail) || ''),
        url: `${YT_ORIGIN}/watch?v=${videoId}`,
      });
      if (out.length >= MAX_COLLECTION_ITEMS) return;
    }
  }

  for (const key of ['playlistVideoRenderer', 'playlistPanelVideoRenderer', 'videoRenderer', 'gridVideoRenderer']) {
    for (const r of collectByKey(data, key)) {
      const videoId = String(r.videoId || '').trim();
      if (!videoId || seen.has(videoId)) continue;
      const title = textOf(r.title).trim();
      if (!title) continue;
      seen.add(videoId);
      const seconds = Number(r.lengthSeconds) || parseDurationSeconds(textOf(r.lengthText));
      out.push({
        externalId: videoId,
        title,
        durationSeconds: Number.isFinite(seconds) ? seconds : 0,
        thumbnail: pickThumb(r.thumbnail) || '',
        url: `${YT_ORIGIN}/watch?v=${videoId}`,
      });
      if (out.length >= MAX_COLLECTION_ITEMS) return;
    }
  }

  for (const lockup of collectByKey(data, 'lockupViewModel')) {
    const contentType = String(lockup.contentType || '');
    if (contentType && !contentType.includes('VIDEO')) continue;
    const videoId = String(lockup.contentId || '').trim();
    if (!videoId || seen.has(videoId)) continue;
    const title = textOf(
      lockup.metadata && lockup.metadata.lockupMetadataViewModel && lockup.metadata.lockupMetadataViewModel.title,
    ).trim();
    if (!title) continue;
    seen.add(videoId);
    out.push({
      externalId: videoId,
      title,
      durationSeconds: extractLockupDuration(lockup),
      thumbnail: extractLockupThumb(lockup),
      url: `${YT_ORIGIN}/watch?v=${videoId}`,
    });
    if (out.length >= MAX_COLLECTION_ITEMS) return;
  }
}

function findContinuationToken(data) {
  for (const key of ['continuationItemRenderer', 'continuationItemViewModel']) {
    for (const item of collectByKey(data, key)) {
      const token = item
        && item.continuationEndpoint
        && item.continuationEndpoint.continuationCommand
        && item.continuationEndpoint.continuationCommand.token;
      if (typeof token === 'string' && token) return token;
    }
  }
  return null;
}

function extractCollectionMeta(data, fallbackTitle) {
  let title = typeof (data && data.title) === 'string' ? data.title.trim() : '';
  let author = typeof (data && data.author) === 'string' ? data.author.trim() : '';
  let coverUrl = typeof (data && data.thumbnail) === 'string' ? data.thumbnail.trim() : '';

  const nextPlaylist = data
    && data.contents
    && data.contents.twoColumnWatchNextResults
    && data.contents.twoColumnWatchNextResults.playlist
    && data.contents.twoColumnWatchNextResults.playlist.playlist;
  if (nextPlaylist) {
    if (!title) title = textOf(nextPlaylist.title).trim();
    if (!author) author = textOf(nextPlaylist.ownerName).trim();
  }

  const playlistMeta = data && data.metadata && data.metadata.playlistMetadataRenderer;
  if (playlistMeta) {
    if (!title && playlistMeta.title) title = String(playlistMeta.title).trim();
  }
  const channelMeta = data && data.metadata && data.metadata.channelMetadataRenderer;
  if (channelMeta) {
    if (!title && channelMeta.title) title = String(channelMeta.title).trim();
    if (!author && channelMeta.title) author = String(channelMeta.title).trim();
    if (!coverUrl) coverUrl = pickThumb(channelMeta.avatar) || '';
  }

  const playlistHeader = data && data.header && data.header.playlistHeaderRenderer;
  if (playlistHeader) {
    if (!title) title = textOf(playlistHeader.title).trim();
    if (!author) author = textOf(playlistHeader.ownerText).trim();
    if (!coverUrl && playlistHeader.playlistHeaderBanner && playlistHeader.playlistHeaderBanner.heroPlaylistThumbnailRenderer) {
      coverUrl = pickThumb(playlistHeader.playlistHeaderBanner.heroPlaylistThumbnailRenderer.thumbnail) || '';
    }
  }

  const pageHeader = data && data.header && data.header.pageHeaderRenderer && data.header.pageHeaderRenderer.content
    && data.header.pageHeaderRenderer.content.pageHeaderViewModel;
  if (pageHeader) {
    if (!title) title = textOf(pageHeader.title && pageHeader.title.dynamicTextViewModel && pageHeader.title.dynamicTextViewModel.text).trim();
    if (!coverUrl && pageHeader.image && pageHeader.image.decoratedAvatarViewModel && pageHeader.image.decoratedAvatarViewModel.avatar) {
      coverUrl = pickThumb(pageHeader.image.decoratedAvatarViewModel.avatar.avatarViewModel && pageHeader.image.decoratedAvatarViewModel.avatar.avatarViewModel.image) || '';
    }
  }

  return {
    title: title || fallbackTitle,
    author: author || undefined,
    coverUrl: coverUrl || undefined,
  };
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function parseXmlCaptions(xml) {
  const cues = [];
  // Format 1: legacy timedtext `<text start="2.5" dur="3.0">...</text>`
  const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let match;
  while ((match = textRe.exec(xml)) !== null) {
    const attrs = match[1] || '';
    const startMatch = /\bstart="([\d.]+)"/i.exec(attrs);
    const durMatch = /\bdur="([\d.]+)"/i.exec(attrs);
    const start = startMatch ? Number(startMatch[1]) : NaN;
    const dur = durMatch ? Number(durMatch[1]) : 0;
    const text = decodeXmlEntities(match[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(start) || !text) continue;
    cues.push({
      start,
      end: start + (Number.isFinite(dur) && dur > 0 ? dur : 0),
      text,
    });
  }
  if (cues.length > 0) return cues;
  // Format 2: SRV3 timedtext `<p t="4220" d="1180">...</p>` (milliseconds)
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  while ((match = pRe.exec(xml)) !== null) {
    const attrs = match[1] || '';
    const tMatch = /\bt="([\d.]+)"/i.exec(attrs);
    const dMatch = /\bd="([\d.]+)"/i.exec(attrs);
    const startMs = tMatch ? Number(tMatch[1]) : NaN;
    const durMs = dMatch ? Number(dMatch[1]) : 0;
    const text = decodeXmlEntities(match[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(startMs) || !text) continue;
    cues.push({
      start: startMs / 1000,
      end: (startMs + (Number.isFinite(durMs) && durMs > 0 ? durMs : 0)) / 1000,
      text,
    });
  }
  return cues;
}

function parseChannelRssFeed(xml) {
  const items = [];
  const entries = String(xml || '').split('<entry>').slice(1);
  for (const chunk of entries) {
    const endIdx = chunk.indexOf('</entry>');
    const entry = endIdx >= 0 ? chunk.slice(0, endIdx) : chunk;
    const idMatch = /<yt:videoId>([^<]+)<\/yt:videoId>/i.exec(entry);
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(entry);
    const thumbMatch = /<media:thumbnail[^>]*\burl="([^"]+)"/i.exec(entry);
    const videoId = idMatch ? idMatch[1].trim() : '';
    if (!videoId) continue;
    items.push({
      externalId: videoId,
      title: decodeXmlEntities(titleMatch ? titleMatch[1] : videoId).trim() || videoId,
      durationSeconds: 0,
      thumbnail: thumbMatch ? decodeXmlEntities(thumbMatch[1]) : '',
      url: `${YT_ORIGIN}/watch?v=${videoId}`,
    });
  }
  return items;
}

function extractBalancedJson(source, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  return null;
}

function extractYtInitialData(html) {
  const marker = 'ytInitialData';
  let offset = 0;
  while (offset < html.length) {
    const idx = html.indexOf(marker, offset);
    if (idx < 0) return null;
    const eq = html.indexOf('=', idx + marker.length);
    if (eq < 0 || eq - idx > 40) {
      offset = idx + marker.length;
      continue;
    }
    const brace = html.indexOf('{', eq);
    if (brace < 0 || brace - eq > 20) {
      offset = idx + marker.length;
      continue;
    }
    const jsonText = extractBalancedJson(html, brace);
    if (jsonText) {
      try {
        return JSON.parse(jsonText);
      } catch {
        // Keep scanning.
      }
    }
    offset = idx + marker.length;
  }
  return null;
}

function extractSubscriptionsFromData(data) {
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
    const webUrl = r.navigationEndpoint
      && r.navigationEndpoint.commandMetadata
      && r.navigationEndpoint.commandMetadata.webCommandMetadata
      && r.navigationEndpoint.commandMetadata.webCommandMetadata.url
      ? String(r.navigationEndpoint.commandMetadata.webCommandMetadata.url)
      : '';
    const subText = textOf(r.subscriberCountText).trim();
    const handle = canonical.startsWith('/@')
      ? canonical.slice(1)
      : webUrl.startsWith('/@')
        ? webUrl.slice(1)
        : subText.startsWith('@')
          ? subText
          : undefined;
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
}

function extractPlaylistsFromData(data, seen, playlists) {
  const renderers = [
    ...collectByKey(data, 'gridPlaylistRenderer'),
    ...collectByKey(data, 'playlistRenderer'),
  ];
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
  for (const lockup of collectByKey(data, 'lockupViewModel')) {
    const contentType = String(lockup.contentType || '');
    if (contentType && !contentType.includes('PLAYLIST')) continue;
    const playlistId = String(lockup.contentId || '').trim();
    if (!playlistId || seen.has(playlistId)) continue;
    seen.add(playlistId);
    const title = textOf(
      lockup.metadata && lockup.metadata.lockupMetadataViewModel && lockup.metadata.lockupMetadataViewModel.title,
    ).trim() || playlistId;
    const itemCount = extractLockupCount(lockup);
    const coverUrl = extractLockupThumb(lockup) || undefined;
    playlists.push({
      externalId: playlistId,
      title,
      ...(itemCount !== undefined ? { itemCount } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      url: `${YT_ORIGIN}/playlist?list=${playlistId}`,
    });
  }
}

async function resolveChannelBrowseId(target) {
  if (target.browseId) return target.browseId;
  if (!target.handle) return '';
  const resolved = await innertubePost('navigation/resolve_url', {
    url: `${YT_ORIGIN}/${target.handle}`,
  }, true);
  return resolved && resolved.endpoint && resolved.endpoint.browseEndpoint
    ? String(resolved.endpoint.browseEndpoint.browseId || '')
    : '';
}

module.exports = {
  async resolveMedia(rawUrl) {
    const videoId = extractVideoId(rawUrl);
    if (!videoId) throw new Error('invalid_response');
    // ANDROID InnerTube client returns clean playability + caption tracks without a WEB PO token.
    const data = await innertubePost('player', { videoId }, true, 'ANDROID');
    const details = data && data.videoDetails ? data.videoDetails : {};
    const status = data && data.playabilityStatus ? data.playabilityStatus : {};
    const restricted = isPlayabilityRestricted(status);
    const rawTracks = data && data.captions && data.captions.playerCaptionsTracklistRenderer
      ? data.captions.playerCaptionsTracklistRenderer.captionTracks || []
      : [];
    const captionTracks = rawTracks
      .filter((t) => t && t.baseUrl)
      .map((t) => ({
        id: String(t.baseUrl),
        language: String(t.languageCode || ''),
        label: String(textOf(t.name) || t.languageCode || ''),
      }));
    const coverUrl = pickThumb(details.thumbnail);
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
    const channelTarget = playlistId ? null : extractChannelBrowseTarget(rawUrl);
    if (!playlistId && !channelTarget) throw new Error('invalid_response');

    let kind = 'playlist';
    let externalId = playlistId || '';
    let firstPage;

    if (playlistId) {
      firstPage = await innertubePost('browse', { browseId: `VL${playlistId}` }, true);
    } else {
      kind = 'channel';
      const channelId = await resolveChannelBrowseId(channelTarget);
      if (!channelId) throw new Error('invalid_response');
      externalId = channelId;
      firstPage = await innertubePost('browse', {
        browseId: channelId,
        params: 'EgZ2aWRlb3PyBgQKAjoA',
      }, true);
    }

    let meta = extractCollectionMeta(firstPage, externalId);
    const seen = new Set();
    const items = [];
    extractCollectionVideos(firstPage, seen, items);

    let token = items.length < MAX_COLLECTION_ITEMS ? findContinuationToken(firstPage) : null;
    for (let page = 1; token && page < MAX_CONTINUATION_PAGES && items.length < MAX_COLLECTION_ITEMS; page += 1) {
      let nextData;
      try {
        nextData = await innertubePost('browse', { continuation: token }, true);
      } catch {
        break;
      }
      const before = items.length;
      extractCollectionVideos(nextData, seen, items);
      if (items.length === before) break;
      token = items.length < MAX_COLLECTION_ITEMS ? findContinuationToken(nextData) : null;
    }

    // Fallback 1: playlist via InnerTube `next` when `browse` carries no list items.
    if (playlistId && items.length === 0) {
      try {
        const nextPage = await innertubePost('next', { videoId: '', playlistId }, true);
        meta = extractCollectionMeta(nextPage, meta.title);
        extractCollectionVideos(nextPage, seen, items);
      } catch {
        // Keep whatever we have.
      }
    }

    // Fallback 2: channel public Atom feed when the channel Videos grid is empty or changed shape.
    if (!playlistId && items.length === 0) {
      try {
        const rssRes = await host.http.fetch({
          url: `${YT_ORIGIN}/feeds/videos.xml?channel_id=${encodeURIComponent(externalId)}`,
          method: 'GET',
          headers: { 'user-agent': WEB_USER_AGENT, 'accept-language': 'en-US,en;q=0.9' },
          redirect: 'deny',
        });
        if (rssRes.status >= 200 && rssRes.status < 300) {
          for (const entry of parseChannelRssFeed(rssRes.bodyText)) {
            if (!seen.has(entry.externalId)) {
              seen.add(entry.externalId);
              items.push(entry);
            }
          }
        }
      } catch {
        // Keep whatever we have.
      }
    }

    const coverUrl = meta.coverUrl || (items[0] && items[0].thumbnail) || undefined;
    return {
      externalId,
      kind,
      title: meta.title,
      ...(meta.author ? { author: meta.author } : {}),
      ...(coverUrl ? { coverUrl } : {}),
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
    parsed.searchParams.set('fmt', 'json3');
    const res = await host.http.fetch({
      url: parsed.href,
      method: 'GET',
      headers: { 'user-agent': ANDROID_USER_AGENT, 'accept-language': 'en-US,en;q=0.9' },
      redirect: 'deny',
    });
    if (res.status < 200 || res.status >= 300) throw new Error('unavailable');
    let json;
    try {
      json = JSON.parse(res.bodyText);
    } catch {
      return parseXmlCaptions(res.bodyText);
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
    let results = [];
    let browseAuthError = false;
    try {
      const data = await innertubePost('browse', { browseId: 'FEchannels' }, true);
      results = extractSubscriptionsFromData(data);
    } catch (err) {
      if (err && err.message === 'auth_required') browseAuthError = true;
    }
    if (results.length === 0) {
      const pageRes = await host.http.fetch({
        url: `${YT_ORIGIN}/feed/channels`,
        method: 'GET',
        headers: { 'user-agent': WEB_USER_AGENT, 'accept-language': 'en-US,en;q=0.9' },
        redirect: 'deny',
      });
      if (pageRes.status >= 300 && pageRes.status < 400) {
        throw new Error('auth_required');
      }
      if (pageRes.status >= 200 && pageRes.status < 300) {
        const initial = extractYtInitialData(pageRes.bodyText);
        if (initial) results = extractSubscriptionsFromData(initial);
        if (results.length === 0 && browseAuthError && !initial) {
          throw new Error('auth_required');
        }
      } else if (browseAuthError) {
        throw new Error('auth_required');
      }
    }
    return results;
  },

  async listChannelPlaylists(rawUrl) {
    const target = extractChannelBrowseTarget(rawUrl);
    if (!target) throw new Error('invalid_response');
    const browseId = await resolveChannelBrowseId(target);
    if (!browseId) throw new Error('invalid_response');
    const firstPage = await innertubePost('browse', {
      browseId,
      params: 'EglwbGF5bGlzdHPyBgQKAkIA',
    }, true);
    const seen = new Set();
    const playlists = [];
    extractPlaylistsFromData(firstPage, seen, playlists);

    let token = playlists.length < MAX_COLLECTION_ITEMS ? findContinuationToken(firstPage) : null;
    for (let page = 1; token && page < 4 && playlists.length < MAX_COLLECTION_ITEMS; page += 1) {
      let nextData;
      try {
        nextData = await innertubePost('browse', { continuation: token }, true);
      } catch {
        break;
      }
      const before = playlists.length;
      extractPlaylistsFromData(nextData, seen, playlists);
      if (playlists.length === before) break;
      token = playlists.length < MAX_COLLECTION_ITEMS ? findContinuationToken(nextData) : null;
    }
    return playlists;
  },
};
