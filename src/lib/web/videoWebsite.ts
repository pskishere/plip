/**
 * Recognizes dedicated video-hosting websites and direct video stream URLs
 * where article-style web content extraction is meaningless and should not be
 * offered or auto-triggered.
 */

const VIDEO_SITE_DOMAINS: readonly string[] = [
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'bilibili.com',
  'b23.tv',
  'vimeo.com',
  'twitch.tv',
  'tiktok.com',
  'douyin.com',
  'iesdouyin.com',
  'dailymotion.com',
  'dai.ly',
  'nicovideo.jp',
  'nico.ms',
  'iqiyi.com',
  'youku.com',
  'v.qq.com',
  'mgtv.com',
  'acfun.cn',
  'ixigua.com',
  'rumble.com',
  'odysee.com',
  'kick.com',
];

const DIRECT_VIDEO_PATH_RE = /\.(?:mp4|m4v|mov|webm|mkv|m3u8|mpd)(?:$|[?#])/i;

function hostMatchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function isVideoWebsiteUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (VIDEO_SITE_DOMAINS.some((domain) => hostMatchesDomain(hostname, domain))) {
    return true;
  }
  if (hostMatchesDomain(hostname, 'ted.com') && /^\/talks\//i.test(parsed.pathname)) {
    return true;
  }
  return DIRECT_VIDEO_PATH_RE.test(parsed.pathname);
}
