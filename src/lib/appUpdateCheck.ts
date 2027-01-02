import { formatAppVersion, normalizeDisplayBuild } from './appVersion';
import { isEinkBuild } from './eink';
import { isTauriApp } from './native/runtimeEnv';
import { OFFICIAL_WEBSITE_URL } from './web/siteLinks';

export type ReleasePlatformKey = 'ios' | 'android' | 'android_eink' | 'macos' | 'windows' | 'linux' | 'web';

export interface LatestReleaseMetadata {
  version: string;
  notes?: string;
  pub_date?: string;
  downloads?: Partial<Record<ReleasePlatformKey, string>>;
  downloads_cn?: Partial<Record<ReleasePlatformKey, string>>;
  platforms?: Record<string, { url?: string; build?: number; mirrors?: string[] }>;
  android?: { url?: string; build?: number; mirrors?: string[] };
  android_eink?: { url?: string; build?: number; mirrors?: string[] };
}

const SEMVER_RE = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?(?:\+(?:build\.)?([0-9A-Za-z.-]+))?$/;

/**
 * Parse a release or Tauri updater version string such as `1.0.3+build.125`
 * or `v1.0.3` into normalized `{ version, build }` fields.
 */
export function parseUpdaterVersion(raw: string | null | undefined): {
  version: string;
  build: string | null;
  prerelease: string | null;
} {
  const trimmed = String(raw ?? '').trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    const fallback = trimmed.replace(/^v/i, '');
    return { version: fallback, build: null, prerelease: null };
  }
  return {
    version: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`,
    build: normalizeDisplayBuild(match[5]),
    prerelease: match[4] ?? null,
  };
}

/**
 * Returns true when `latestVersion` (+ optional `latestBuild`) is strictly newer
 * than `currentVersion` (+ optional `currentBuild`), matching `server/plip-releases.mjs`.
 */
export function isReleaseNewer(
  latestVersion: string | null | undefined,
  latestBuild: number | string | null | undefined,
  currentVersion: string | null | undefined,
  currentBuild?: number | string | null,
): boolean {
  const latest = parseUpdaterVersion(latestVersion);
  const current = parseUpdaterVersion(currentVersion);
  if (!latest.version || !current.version) return false;
  const latestParts = latest.version.split('.').map(Number);
  const currentParts = current.version.split('.').map(Number);
  if (latestParts.length !== 3 || currentParts.length !== 3) return false;
  if (latestParts.some(Number.isNaN) || currentParts.some(Number.isNaN)) return false;

  for (let i = 0; i < 3; i += 1) {
    if (latestParts[i] !== currentParts[i]) {
      return latestParts[i] > currentParts[i];
    }
  }
  // Stable release supersedes a prerelease of the same version.
  if (current.prerelease && !latest.prerelease) return true;
  if (!current.prerelease && latest.prerelease) return false;

  const normLatestBuild = normalizeDisplayBuild(latestBuild ?? latest.build);
  const normCurrentBuild = normalizeDisplayBuild(currentBuild ?? current.build);
  if (normLatestBuild && normCurrentBuild) {
    return Number(normLatestBuild) > Number(normCurrentBuild);
  }
  return false;
}

/**
 * Build a stable deduplication key for dismissed update prompts (e.g. `1.0.3#125`).
 */
export function releaseDismissKey(version: string | null | undefined, build?: number | string | null): string {
  const parsed = parseUpdaterVersion(version);
  if (!parsed.version) return '';
  const normBuild = normalizeDisplayBuild(build ?? parsed.build);
  return normBuild ? `${parsed.version}#${normBuild}` : parsed.version;
}

/**
 * Extract the best build number from `/api/releases/latest` for the active platform.
 */
export function extractLatestPlatformBuild(
  release: LatestReleaseMetadata,
  platform: ReleasePlatformKey,
): string | null {
  if (platform === 'android') {
    return normalizeDisplayBuild(release.android?.build);
  }
  if (platform === 'android_eink') {
    return normalizeDisplayBuild(release.android_eink?.build);
  }
  if (platform === 'macos' || platform === 'windows' || platform === 'linux') {
    const prefix = platform === 'macos' ? 'darwin-' : `${platform}-`;
    const builds = Object.entries(release.platforms ?? {})
      .filter(([target]) => target.startsWith(prefix))
      .map(([, artifact]) => normalizeDisplayBuild(artifact?.build))
      .filter((value): value is string => Boolean(value))
      .map(Number);
    if (builds.length > 0) return String(Math.max(...builds));
  }
  return null;
}

/**
 * Pick the best download URL for the current platform and route, falling back
 * safely to the official website download page.
 */
export function pickReleaseDownloadUrl(
  release: LatestReleaseMetadata | null | undefined,
  platform: ReleasePlatformKey,
  route: 'cn' | 'official' = 'cn',
): string {
  const primary = route === 'cn'
    ? release?.downloads_cn?.[platform] || release?.downloads?.[platform]
    : release?.downloads?.[platform] || release?.downloads_cn?.[platform];
  if (typeof primary === 'string' && /^https:\/\//i.test(primary.trim())) {
    return primary.trim();
  }
  return OFFICIAL_WEBSITE_URL;
}

/**
 * Collapse Markdown release notes into a concise plain-text preview for compact
 * update cards (preserving meaningful bullet items while removing headings/noise).
 */
export function summarizeReleaseNotes(notes: string | null | undefined, maxLength = 96): string {
  const raw = String(notes ?? '').trim();
  if (!raw) return '';
  const lines = raw
    .split(/\r?\n+/)
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|[-*•+]\s+|\d+\.\s+)/, '').replace(/[*_`~]/g, '').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const joined = lines.slice(0, 2).join(' · ');
  if (joined.length <= maxLength) return joined;
  return `${joined.slice(0, Math.max(12, maxLength - 1)).trimEnd()}…`;
}

export function detectReleasePlatformKey(): ReleasePlatformKey {
  if (typeof navigator === 'undefined') return 'web';
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/Android/i.test(ua)) return isEinkBuild() ? 'android_eink' : 'android';
  if (!isTauriApp()) return 'web';
  if (/Mac/i.test(ua)) return 'macos';
  if (/Win/i.test(ua)) return 'windows';
  if (/Linux/i.test(ua)) return 'linux';
  return 'web';
}

export function formatReleaseLabel(version: string | null | undefined, build?: number | string | null): string {
  const parsed = parseUpdaterVersion(version);
  return formatAppVersion(parsed.version, build ?? parsed.build);
}

function resolveLatestReleaseEndpoint(): string {
  if (
    typeof window !== 'undefined' &&
    !isTauriApp() &&
    (window.location.hostname === 'plip.ycheung.cn' || window.location.pathname.startsWith('/app'))
  ) {
    return '/api/releases/latest';
  }
  return `${OFFICIAL_WEBSITE_URL.replace(/\/$/, '')}/api/releases/latest`;
}

export async function fetchLatestReleaseMetadata(): Promise<LatestReleaseMetadata | null> {
  const url = resolveLatestReleaseEndpoint();
  try {
    let response: Response;
    if (isTauriApp()) {
      try {
        const { fetch: nativeFetch } = await import('@tauri-apps/plugin-http');
        response = await nativeFetch(url, {
          method: 'GET',
          connectTimeout: 10_000,
          headers: { Accept: 'application/json' },
        });
      } catch {
        response = await window.fetch(url, {
          method: 'GET',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });
      }
    } else {
      response = await window.fetch(url, {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
    }
    if (!response.ok) return null;
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { version?: unknown }).version !== 'string') {
      return null;
    }
    return parsed as LatestReleaseMetadata;
  } catch {
    return null;
  }
}
