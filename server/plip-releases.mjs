import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const BUILD = /^[1-9]\d{0,8}$/;
const TARGET = /^(?:darwin|windows|linux)-(?:aarch64|x86_64|i686|armv7)$/;
const DOWNLOADS = ['macos', 'windows', 'linux', 'android', 'android_eink', 'ios', 'web'];
const BUILTIN_ARTIFACT_HOSTS = [
  'plip.ycheung.cn',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'www.modelscope.cn',
  'modelscope.cn',
];
const GITHUB_RELEASE = /^https:\/\/github\.com\/pskishere\/plip\/releases\/[^\s]*$/;
const SITE_APK = /^https:\/\/plip\.ycheung\.cn\/downloads\/[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/;
const MODELSCOPE_APK = /^https:\/\/(?:www\.)?modelscope\.cn\/(?:models|datasets)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/resolve\/[A-Za-z0-9._/-]+\/[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/;
const SAFE_APK_PATH = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/;
const MAX_ANDROID_BUILD = 2_100_000_000;
const MAX_MIRRORS = 6;

function extraDownloadHosts(extraHosts) {
  const raw = Array.isArray(extraHosts)
    ? extraHosts
    : String(extraHosts ?? process.env.PLIP_DOWNLOAD_HOSTS ?? '').split(',');
  return raw
    .map(item => String(item).trim().toLowerCase())
    .filter(host => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host));
}

function allowedArtifactHosts(extraHosts) {
  return new Set([...BUILTIN_ARTIFACT_HOSTS, ...extraDownloadHosts(extraHosts)]);
}

function httpsUrl(value) {
  const url = typeof value === 'string' && value.length <= 2048 ? new URL(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('下载地址必须使用 HTTPS。');
  }
  return url.href;
}

function apkUrl(value, extraHosts) {
  if (typeof value !== 'string' || value.length > 2048 || value.trim() !== value || /[\r\n]/.test(value)) {
    throw new Error('Android 更新包必须使用官网、ModelScope、授权 CDN 或 GitHub Releases 的 APK 下载地址。');
  }
  if (GITHUB_RELEASE.test(value) || SITE_APK.test(value) || MODELSCOPE_APK.test(value)) {
    if (value.includes('..')) {
      throw new Error('Android 更新包路径无效。');
    }
    return value;
  }
  const extras = new Set(extraDownloadHosts(extraHosts));
  if (extras.size > 0) {
    try {
      const parsed = new URL(value);
      const host = parsed.host.toLowerCase();
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash
        && extras.has(host) && SAFE_APK_PATH.test(parsed.pathname) && !parsed.pathname.includes('..')) {
        return value;
      }
    } catch {
      // Fall through to error below.
    }
  }
  throw new Error('Android 更新包必须使用官网或 GitHub Releases 的 APK 下载地址。');
}

function androidUpdate(artifact, extraHosts) {
  const { url, build, sha256 } = artifact;
  const normalizedUrl = apkUrl(url, extraHosts);
  if (!Number.isInteger(build) || build < 1 || build > MAX_ANDROID_BUILD) {
    throw new Error('Android 更新包的 build 必须是有效的 versionCode。');
  }
  if (typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]+$/i.test(sha256)) {
    throw new Error('Android 更新包需要有效的 SHA-256 校验值。');
  }
  let mirrors;
  if (artifact.mirrors != null) {
    if (!Array.isArray(artifact.mirrors) || artifact.mirrors.length > MAX_MIRRORS) {
      throw new Error('Android 更新包镜像列表格式无效。');
    }
    mirrors = [...new Set(artifact.mirrors.map(item => apkUrl(item, extraHosts)).filter(item => item !== normalizedUrl))];
  }
  return {
    url: normalizedUrl,
    build,
    sha256: sha256.toLowerCase(),
    ...(mirrors?.length ? { mirrors } : {}),
  };
}

function artifactUrl(value, extraHosts) {
  const url = httpsUrl(value);
  const host = new URL(url).host.toLowerCase();
  if (!allowedArtifactHosts(extraHosts).has(host)) throw new Error('更新包下载地址仅支持官网、ModelScope、授权 CDN 或 GitHub。');
  return url;
}

function isDomesticMirrorUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host !== 'github.com'
      && host !== 'objects.githubusercontent.com'
      && host !== 'release-assets.githubusercontent.com';
  } catch {
    return false;
  }
}

function release(input, extraHosts) {
  if (typeof input?.version !== 'string' || !VERSION.test(input.version)) {
    throw new Error('版本应为 1.0.2 这样的三段数字。');
  }
  for (const field of ['downloads', 'downloads_cn', 'platforms', 'android', 'android_eink']) {
    const value = input[field];
    if (value != null && (typeof value !== 'object' || Array.isArray(value))) {
      throw new Error(field + ' 应为 JSON 对象。');
    }
  }
  if (input.notes != null && (typeof input.notes !== 'string' || input.notes.length > 4000)) {
    throw new Error('更新说明最多 4000 个字符。');
  }
  const downloads = Object.fromEntries(Object.entries(input.downloads ?? {}).map(([platform, url]) => {
    if (!DOWNLOADS.includes(platform)) throw new Error('存在未知的下载平台。');
    return [platform, artifactUrl(url, extraHosts)];
  }));
  const downloadsCnEntries = Object.entries(input.downloads_cn ?? {}).map(([platform, url]) => {
    if (!DOWNLOADS.includes(platform)) throw new Error('存在未知的国内镜像下载平台。');
    return [platform, artifactUrl(url, extraHosts)];
  });
  const downloads_cn = downloadsCnEntries.length ? Object.fromEntries(downloadsCnEntries) : undefined;
  const platforms = Object.fromEntries(Object.entries(input.platforms ?? {}).map(([target, artifact]) => {
    if (!TARGET.test(target) || typeof artifact?.signature !== 'string'
      || artifact.signature.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(artifact.signature)) {
      throw new Error('桌面自动更新需要有效的目标平台和 Tauri .sig 文件内容。');
    }
    const build = artifact.build;
    if (build != null && (!Number.isInteger(build) || !BUILD.test(String(build)))) {
      throw new Error('桌面更新包的 build 应为正整数（最多 9 位）。');
    }
    const primaryUrl = artifactUrl(artifact.url, extraHosts);
    let mirrors;
    if (artifact.mirrors != null) {
      if (!Array.isArray(artifact.mirrors) || artifact.mirrors.length > MAX_MIRRORS) {
        throw new Error('桌面更新包镜像列表格式无效。');
      }
      mirrors = [...new Set(artifact.mirrors.map(item => artifactUrl(item, extraHosts)).filter(item => item !== primaryUrl))];
    }
    return [target, {
      url: primaryUrl,
      signature: artifact.signature,
      ...(build != null && { build }),
      ...(mirrors?.length ? { mirrors } : {}),
    }];
  }));
  const android = input.android == null ? undefined : androidUpdate(input.android, extraHosts);
  const android_eink = input.android_eink == null ? undefined : androidUpdate(input.android_eink, extraHosts);
  if (!Object.keys(downloads).length && !Object.keys(platforms).length && !android && !android_eink) {
    throw new Error('请至少添加一个下载地址或更新包。');
  }
  const pubDate = input.pub_date ?? new Date().toISOString();
  if (typeof pubDate !== 'string' || !Number.isFinite(Date.parse(pubDate))) throw new Error('发布日期无效。');
  return {
    version: input.version,
    notes: input.notes ?? '',
    pub_date: new Date(pubDate).toISOString(),
    downloads,
    ...(downloads_cn && { downloads_cn }),
    platforms,
    ...(android && { android }),
    ...(android_eink && { android_eink }),
  };
}

function write(path, value) {
  const temporary = path + '.' + randomUUID();
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function normalizeRelease(input, extraHosts) {
  return release(input, extraHosts);
}

export function createReleaseStore(directory, { extraDownloadHosts: extraHosts } = {}) {
  const path = join(directory, 'release.json');
  let cached = null;
  let cachedMtimeMs = -1;
  let cachedSize = -1;

  const latest = () => {
    try {
      const info = statSync(path);
      if (cached !== null && info.mtimeMs === cachedMtimeMs && info.size === cachedSize) {
        return cached;
      }
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      cached = parsed;
      cachedMtimeMs = info.mtimeMs;
      cachedSize = info.size;
      return parsed;
    } catch (error) {
      if (error.code === 'ENOENT') {
        cached = null;
        cachedMtimeMs = -1;
        cachedSize = -1;
        return null;
      }
      throw error;
    }
  };

  return {
    latest,
    publish: (input) => {
      const next = release(input, extraHosts);
      const previous = (!Object.hasOwn(input, 'android') || !Object.hasOwn(input, 'android_eink'))
        ? latest()
        : null;
      if (!Object.hasOwn(input, 'android')) {
        if (previous?.android && previous.version === next.version && previous.downloads?.android === next.downloads.android) {
          next.android = previous.android;
        }
      }
      if (!Object.hasOwn(input, 'android_eink')) {
        if (previous?.android_eink && previous.version === next.version && previous.downloads?.android_eink === next.downloads.android_eink) {
          next.android_eink = previous.android_eink;
        }
      }
      write(path, next);
      try {
        const info = statSync(path);
        cached = next;
        cachedMtimeMs = info.mtimeMs;
        cachedSize = info.size;
      } catch {
        cached = null;
        cachedMtimeMs = -1;
        cachedSize = -1;
      }
      return next;
    },
  };
}

export function updateFor(latest, target, current, currentBuild, route = 'auto') {
  if (!latest || !Object.hasOwn(latest.platforms, target)) return null;
  const installed = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(current);
  if (!installed) return null;
  const artifact = latest.platforms[target];
  const buildAware = typeof currentBuild === 'string' && BUILD.test(currentBuild);
  const versionDifference = latest.version.split('.')
    .map((part, index) => Number(part) - Number(installed[index + 1]))
    .find(difference => difference !== 0) ?? 0;
  if (versionDifference < 0) return null;
  if (versionDifference === 0 && !installed[4] && !(buildAware && artifact.build > Number(currentBuild))) return null;
  const candidates = [artifact.url, ...(Array.isArray(artifact.mirrors) ? artifact.mirrors : [])];
  const normalizedRoute = typeof route === 'string' ? route.trim().toLowerCase() : 'auto';
  let chosenUrl = artifact.url;
  if (normalizedRoute === 'cn') {
    chosenUrl = candidates.find(isDomesticMirrorUrl) ?? artifact.url;
  } else if (normalizedRoute === 'official') {
    chosenUrl = candidates.find(item => !isDomesticMirrorUrl(item)) ?? artifact.url;
  }
  return {
    version: artifact.build ? `${latest.version}+build.${artifact.build}` : latest.version,
    pub_date: latest.pub_date, notes: latest.notes,
    url: chosenUrl, signature: artifact.signature,
    ...(candidates.length > 1 ? { mirrors: candidates.filter(item => item !== chosenUrl) } : {}),
  };
}
