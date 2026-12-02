import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const BUILD = /^[1-9]\d{0,8}$/;
const TARGET = /^(?:darwin|windows|linux)-(?:aarch64|x86_64|i686|armv7)$/;
const DOWNLOADS = ['macos', 'windows', 'linux', 'android', 'ios', 'web'];

function httpsUrl(value) {
  const url = typeof value === 'string' && value.length <= 2048 ? new URL(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('下载地址必须使用 HTTPS。');
  }
  return url.href;
}

export function release(input) {
  if (typeof input?.version !== 'string' || !VERSION.test(input.version)) {
    throw new Error('版本应为 1.0.2 这样的三段数字。');
  }
  for (const field of ['downloads', 'platforms']) {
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
    return [platform, httpsUrl(url)];
  }));
  const platforms = Object.fromEntries(Object.entries(input.platforms ?? {}).map(([target, artifact]) => {
    if (!TARGET.test(target) || typeof artifact?.signature !== 'string'
      || artifact.signature.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(artifact.signature)) {
      throw new Error('桌面自动更新需要有效的目标平台和 Tauri .sig 文件内容。');
    }
    const build = artifact.build;
    if (build != null && (!Number.isInteger(build) || !BUILD.test(String(build)))) {
      throw new Error('桌面更新包的 build 应为正整数（最多 9 位）。');
    }
    return [target, { url: httpsUrl(artifact.url), signature: artifact.signature, ...(build != null && { build }) }];
  }));
  if (!Object.keys(downloads).length && !Object.keys(platforms).length) {
    throw new Error('请至少添加一个下载地址或桌面更新包。');
  }
  const pubDate = input.pub_date ?? new Date().toISOString();
  if (typeof pubDate !== 'string' || !Number.isFinite(Date.parse(pubDate))) throw new Error('发布日期无效。');
  return { version: input.version, notes: input.notes ?? '', pub_date: new Date(pubDate).toISOString(), downloads, platforms };
}

function read(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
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

export function createReleaseStore(directory) {
  const path = join(directory, 'release.json');
  return {
    latest: () => read(path, null),
    publish: (input) => {
      const next = release(input);
      write(path, next);
      return next;
    },
  };
}

export function updateFor(latest, target, current, currentBuild) {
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
  return {
    version: artifact.build ? `${latest.version}+build.${artifact.build}` : latest.version,
    pub_date: latest.pub_date, notes: latest.notes,
    url: artifact.url, signature: artifact.signature,
  };
}
