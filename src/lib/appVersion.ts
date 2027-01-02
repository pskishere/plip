declare const __PLIP_APP_VERSION__: string | undefined;
declare const __PLIP_APP_BUILD__: string | undefined;

export const ANDROID_VERSION_CODE_OFFSET = 1_000_000;

/**
 * Convert a raw platform build number (e.g. desktop/iOS `122` or Android
 * `versionCode` `1000122`) into the unified short build string (`"122"`).
 */
export function normalizeDisplayBuild(raw: number | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!/^[1-9]\d{0,9}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  if (num > ANDROID_VERSION_CODE_OFFSET && num < ANDROID_VERSION_CODE_OFFSET * 2) {
    return String(num - ANDROID_VERSION_CODE_OFFSET);
  }
  return String(num);
}

/**
 * Format an app version with its unified build number, e.g. `v1.0.2 (122)`.
 */
export function formatAppVersion(
  version: string | null | undefined,
  build?: number | string | null,
  options?: { prefixV?: boolean },
): string {
  const cleanVersion = String(version ?? '').trim().replace(/^v/i, '');
  if (!cleanVersion) return '';
  const prefix = options?.prefixV === false ? '' : 'v';
  const normalizedBuild = normalizeDisplayBuild(build);
  return normalizedBuild ? `${prefix}${cleanVersion} (${normalizedBuild})` : `${prefix}${cleanVersion}`;
}

export function getBundledAppVersion(): { version: string; build: string | null } {
  const version = typeof __PLIP_APP_VERSION__ === 'string' && __PLIP_APP_VERSION__.trim()
    ? __PLIP_APP_VERSION__.trim()
    : '';
  const build = typeof __PLIP_APP_BUILD__ === 'string'
    ? normalizeDisplayBuild(__PLIP_APP_BUILD__)
    : null;
  return { version, build };
}
