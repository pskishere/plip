import {
  isPrivateOrLocalHostname,
  isValidPluginId,
  validatePluginAiHints,
  VALID_FEATURE_CAPABILITIES,
  VALID_SOURCE_CAPABILITIES,
  VALID_SOURCE_PLATFORMS,
  type PluginAiHints,
  type PluginCapability,
  type PluginKind,
  type SourcePlatform,
} from './sourceProtocol';

export interface PluginRegistrySignature {
  algorithm: 'ed25519';
  keyId: string;
  value: string;
}

export interface PluginRegistryEntry {
  id: string;
  name: string;
  kind?: PluginKind;
  version: string;
  minAppVersion?: string;
  description?: string;
  author?: string;
  homepage?: string;
  capabilities: PluginCapability[];
  platforms?: SourcePlatform[];
  downloadUrl: string;
  sha256: string;
  signature?: PluginRegistrySignature;
  sizeBytes?: number;
  icon?: string;
  locales?: Record<string, { name?: string; description?: string }>;
  aiHints?: PluginAiHints;
}

export interface PluginRegistryIndex {
  schemaVersion: 1;
  name: string;
  description?: string;
  updatedAt?: string;
  /** Optional map of `keyId` -> base64 raw 32-byte Ed25519 public key for publisher verification. */
  publicKeys?: Record<string, string>;
  plugins: PluginRegistryEntry[];
}

export interface SavedPluginSource {
  url: string;
  name?: string;
  addedAt: number;
}

export const OFFICIAL_PLUGIN_SOURCE_URL = 'https://plip.ycheung.cn/plugins/registry.json';
/** Legacy default GitHub official mirror URL; retained only for one-time saved-source migration. */
export const LEGACY_GITHUB_OFFICIAL_PLUGIN_SOURCE_URL =
  'https://github.com/pskishere/plip/releases/download/plugins-latest/registry.json';

export const DEFAULT_PLUGIN_MARKETPLACE_SOURCES: ReadonlyArray<Omit<SavedPluginSource, 'addedAt'>> = [
  { url: OFFICIAL_PLUGIN_SOURCE_URL, name: 'Plip Official' },
];

/**
 * One-time cleanup for existing installations that persisted both the official website source
 * and the retired default GitHub mirror. Keeps custom/community sources intact and avoids
 * removing the GitHub source if the user had explicitly removed the official website source.
 */
export function pruneLegacyGithubOfficialPluginSource(
  sources: readonly SavedPluginSource[],
): { sources: SavedPluginSource[]; changed: boolean } {
  const hasOfficial = sources.some((item) => item.url === OFFICIAL_PLUGIN_SOURCE_URL);
  if (!hasOfficial) return { sources: [...sources], changed: false };
  const filtered = sources.filter((item) => item.url !== LEGACY_GITHUB_OFFICIAL_PLUGIN_SOURCE_URL);
  return {
    sources: filtered,
    changed: filtered.length !== sources.length,
  };
}

const GITHUB_OWNER_REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;
const GITHUB_TAG_SEGMENT = /^[A-Za-z0-9._/-]+$/;

/**
 * Resolve a user-entered plugin marketplace address into a validated public HTTPS `registry.json` URL.
 * Supports:
 * - Full `https://…/registry.json` URLs
 * - `github:owner/repo` or `github:owner/repo@tag`
 * - `https://github.com/owner/repo` (defaults to the `plugins-latest` release)
 * - `https://github.com/owner/repo/releases/tag/<tag>`
 * - `https://github.com/owner/repo/blob/<ref>/<path>` (rewritten to `raw.githubusercontent.com`)
 */
export function resolvePluginSourceInput(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const ghShort = /^github:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:@([A-Za-z0-9._-]+))?$/i.exec(trimmed);
  if (ghShort) {
    const [, owner, repo, tag = 'plugins-latest'] = ghShort;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
    return `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/registry.json`;
  }

  const normalized = normalizePublicHttpsUrl(trimmed);
  if (!normalized) return null;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  if (parsed.hostname.toLowerCase() === 'github.com') {
    const parts = parsed.pathname.split('/').filter(Boolean);
    const owner = parts[0];
    const rawRepo = parts[1]?.replace(/\.git$/i, '');
    if (
      owner
      && rawRepo
      && owner !== '.'
      && owner !== '..'
      && rawRepo !== '.'
      && rawRepo !== '..'
      && GITHUB_OWNER_REPO_SEGMENT.test(owner)
      && GITHUB_OWNER_REPO_SEGMENT.test(rawRepo)
    ) {
      if (parts.length === 2 || (parts.length === 3 && parts[2] === 'releases')) {
        return `https://github.com/${owner}/${rawRepo}/releases/download/plugins-latest/registry.json`;
      }
      if (parts.length === 5 && parts[2] === 'releases' && parts[3] === 'tag' && GITHUB_OWNER_REPO_SEGMENT.test(parts[4]!)) {
        return `https://github.com/${owner}/${rawRepo}/releases/download/${encodeURIComponent(parts[4]!)}/registry.json`;
      }
      if (parts.length >= 5 && parts[2] === 'blob') {
        const rest = parts.slice(3).join('/');
        if (GITHUB_TAG_SEGMENT.test(rest) && !rest.includes('..')) {
          return `https://raw.githubusercontent.com/${owner}/${rawRepo}/${rest}`;
        }
      }
    }
  }

  return normalized;
}

/** Friendly display label derived from a plugin source URL when no feed title is cached yet. */
export function derivePluginSourceLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (host === 'github.com' && parts.length >= 2) {
      return `GitHub · ${parts[0]}/${parts[1]}`;
    }
    if (host === 'raw.githubusercontent.com' && parts.length >= 2) {
      return `GitHub · ${parts[0]}/${parts[1]}`;
    }
    return parsed.hostname;
  } catch {
    return url;
  }
}

const VALID_SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const VALID_SHA256 = /^[0-9a-f]{64}$/i;
const VALID_SIGNATURE_KEY_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const BASE64_STANDARD_RE = /^[A-Za-z0-9+/]+=*$/;

function isBase64OfByteLength(raw: unknown, expectedBytes: number): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !BASE64_STANDARD_RE.test(trimmed)) return false;
  try {
    return atob(trimmed).length === expectedBytes;
  } catch {
    return false;
  }
}

function parseEntrySignature(raw: unknown): PluginRegistrySignature | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.algorithm !== 'ed25519') return null;
  if (typeof obj.keyId !== 'string' || !VALID_SIGNATURE_KEY_ID.test(obj.keyId.trim())) return null;
  if (!isBase64OfByteLength(obj.value, 64)) return null;
  return {
    algorithm: 'ed25519',
    keyId: obj.keyId.trim(),
    value: obj.value.trim(),
  };
}

/** Combine a registry entry's Ed25519 signature with its matching publisher public key (if listed). */
export function resolveRegistryEntrySignature(
  index: Pick<PluginRegistryIndex, 'publicKeys'> | undefined,
  entry: Pick<PluginRegistryEntry, 'signature'>,
): (PluginRegistrySignature & { publicKey?: string }) | undefined {
  if (!entry.signature) return undefined;
  const publicKey = index?.publicKeys?.[entry.signature.keyId];
  return {
    ...entry.signature,
    ...(publicKey ? { publicKey } : {}),
  };
}
const MAX_PLUGIN_ICON_BYTES = 64 * 1024;
const MAX_PLUGIN_ICON_DATA_URL_LENGTH = 96 * 1024;
const PLUGIN_ICON_DATA_URL_RE = /^data:image\/(svg\+xml|png|webp);base64,([A-Za-z0-9+/]+=*)$/;
const FORBIDDEN_SVG_PATTERN = /<(?:script|foreignobject|iframe|object|embed)\b|javascript:|vbscript:|\son[a-z]+\s*=/i;

/** Verify static SVG markup contains no scripts, event handlers, or embedded active objects. */
export function isSafePluginSvgMarkup(svg: string): boolean {
  const trimmed = svg.trim();
  if (!trimmed || trimmed.length > MAX_PLUGIN_ICON_BYTES) return false;
  if (!/^<svg[\s>]/i.test(trimmed) || !/<\/svg>$/i.test(trimmed)) return false;
  return !FORBIDDEN_SVG_PATTERN.test(trimmed);
}

function decodeBase64ToUtf8(base64: string): string | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/** Validate and normalize a plugin icon data URL (`svg+xml`, `png`, or `webp` base64 only). */
export function normalizeSafePluginIconDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PLUGIN_ICON_DATA_URL_LENGTH) return undefined;
  const match = PLUGIN_ICON_DATA_URL_RE.exec(trimmed);
  if (!match) return undefined;
  const [, subtype, base64] = match;
  if (!base64 || base64.length % 4 === 1) return undefined;
  if (subtype === 'svg+xml') {
    const decoded = decodeBase64ToUtf8(base64);
    if (!decoded || !isSafePluginSvgMarkup(decoded)) return undefined;
  }
  return trimmed;
}

const MONOCHROME_SVG_COLORS = new Set(['none', 'currentcolor', 'black', '#000', '#000000']);

/**
 * Returns true when an SVG icon data URL is strictly single-color monochrome (only `none`,
 * `currentColor`, or black strokes/fills, with no gradients), so hosts can safely tint it via
 * CSS `mask-image` without flattening multi-color or layered white-on-color SVGs into a solid blob.
 */
export function isMonochromeSvgIconDataUrl(iconDataUrl: string | undefined): boolean {
  if (!iconDataUrl || !iconDataUrl.startsWith('data:image/svg+xml;base64,')) return false;
  const decoded = decodeBase64ToUtf8(iconDataUrl.slice('data:image/svg+xml;base64,'.length));
  if (!decoded || /<(?:lineargradient|radialgradient)\b/i.test(decoded)) return false;
  const colorAttrRe = /\b(?:fill|stroke)\s*=\s*["']([^"']+)["']/gi;
  let sawPaint = false;
  for (const match of decoded.matchAll(colorAttrRe)) {
    const value = match[1]!.trim().toLowerCase();
    if (!MONOCHROME_SVG_COLORS.has(value)) return false;
    if (value !== 'none') sawPaint = true;
  }
  return sawPaint;
}

/** Validate raw plugin icon bytes from a `.plipx` archive and encode them as a safe data URL. */
export function encodePluginIconDataUrl(relPath: string, bytes: Uint8Array): string | null {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_PLUGIN_ICON_BYTES) {
    return null;
  }
  const lower = relPath.toLowerCase();
  let mime: string;
  if (lower.endsWith('.svg')) {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
    if (!isSafePluginSvgMarkup(text)) return null;
    mime = 'image/svg+xml';
  } else if (lower.endsWith('.png')) {
    mime = 'image/png';
  } else if (lower.endsWith('.webp')) {
    mime = 'image/webp';
  } else {
    return null;
  }
  return `data:${mime};base64,${encodeBytesToBase64(bytes)}`;
}

/** Validate a public HTTPS URL suitable for plugin sources or `.plipx` package downloads. */
export function normalizePublicHttpsUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  return parsed.href;
}

/**
 * Compare two semver strings (`major.minor.patch[-prerelease]`) using SemVer 2.0.0
 * precedence rules (dot-separated numeric/alphanumeric prerelease identifiers).
 * Returns >0 if `a > b`, <0 if `a < b`, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const ma = VALID_SEMVER.exec(a.trim());
  const mb = VALID_SEMVER.exec(b.trim());
  if (!ma || !mb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const preA = ma[4];
  const preB = mb[4];
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;

  const partsA = preA.split('.');
  const partsB = preB.split('.');
  const len = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const idA = partsA[i]!;
    const idB = partsB[i]!;
    if (idA === idB) continue;
    const isNumA = /^\d+$/.test(idA);
    const isNumB = /^\d+$/.test(idB);
    if (isNumA && isNumB) {
      const numA = BigInt(idA);
      const numB = BigInt(idB);
      return numA < numB ? -1 : 1;
    }
    if (isNumA !== isNumB) {
      // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric.
      return isNumA ? -1 : 1;
    }
    return idA < idB ? -1 : 1;
  }
  return partsA.length - partsB.length;
}

export function resolveRegistryEntryText(
  entry: Pick<PluginRegistryEntry, 'name' | 'description' | 'locales'>,
  field: 'name' | 'description',
  locale: string,
): string {
  const fallback = field === 'name' ? entry.name : (entry.description ?? '');
  if (!entry.locales) return fallback;
  const exact = entry.locales[locale]?.[field];
  if (exact) return exact;
  const base = locale.split('-')[0];
  if (base) {
    const matchKey = Object.keys(entry.locales).find(
      (k) => k === base || k.startsWith(`${base}-`),
    );
    const partial = matchKey ? entry.locales[matchKey]?.[field] : undefined;
    if (partial) return partial;
  }
  return entry.locales.en?.[field] ?? fallback;
}

function parseEntry(raw: unknown): PluginRegistryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'string' || !isValidPluginId(item.id)) return null;
  if (typeof item.name !== 'string' || !item.name.trim()) return null;
  if (typeof item.version !== 'string' || !VALID_SEMVER.test(item.version)) return null;
  const kind: PluginKind | undefined =
    item.kind === undefined ? undefined : item.kind === 'source' || item.kind === 'feature' ? item.kind : undefined;
  if (item.kind !== undefined && !kind) return null;
  if (!Array.isArray(item.capabilities) || item.capabilities.length === 0) return null;
  const isFeature = kind === 'feature'
    || (kind === undefined && item.capabilities.every((c) => typeof c === 'string' && VALID_FEATURE_CAPABILITIES.has(c)));
  const allowedCaps = isFeature ? VALID_FEATURE_CAPABILITIES : VALID_SOURCE_CAPABILITIES;
  const capabilities = item.capabilities.filter(
    (c): c is PluginCapability => typeof c === 'string' && allowedCaps.has(c),
  );
  if (capabilities.length !== item.capabilities.length) return null;

  const downloadUrl = typeof item.downloadUrl === 'string' ? normalizePublicHttpsUrl(item.downloadUrl) : null;
  if (!downloadUrl) return null;

  if (typeof item.sha256 !== 'string' || !VALID_SHA256.test(item.sha256.trim())) return null;
  const signature = parseEntrySignature(item.signature);
  if (signature === null) return null;

  const minAppVersion = typeof item.minAppVersion === 'string' && VALID_SEMVER.test(item.minAppVersion)
    ? item.minAppVersion
    : undefined;
  const homepage = typeof item.homepage === 'string' ? normalizePublicHttpsUrl(item.homepage) ?? undefined : undefined;
  const platforms = Array.isArray(item.platforms)
    ? item.platforms.filter((p): p is SourcePlatform => typeof p === 'string' && VALID_SOURCE_PLATFORMS.has(p))
    : undefined;
  const sizeBytes = typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) && item.sizeBytes > 0
    ? Math.round(item.sizeBytes)
    : undefined;
  const icon = normalizeSafePluginIconDataUrl(item.icon);
  const aiHints = item.aiHints !== undefined ? validatePluginAiHints(item.aiHints) ?? undefined : undefined;

  let locales: Record<string, { name?: string; description?: string }> | undefined;
  if (item.locales && typeof item.locales === 'object' && !Array.isArray(item.locales)) {
    const cleaned: Record<string, { name?: string; description?: string }> = {};
    for (const [lang, values] of Object.entries(item.locales as Record<string, unknown>)) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const obj = values as Record<string, unknown>;
      const locName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
      const locDesc = typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : undefined;
      if (locName || locDesc) cleaned[lang] = { ...(locName ? { name: locName } : {}), ...(locDesc ? { description: locDesc } : {}) };
    }
    if (Object.keys(cleaned).length > 0) locales = cleaned;
  }

  return {
    id: item.id,
    name: item.name.trim(),
    ...(isFeature ? { kind: 'feature' as const } : kind === 'source' ? { kind: 'source' as const } : {}),
    version: item.version,
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(typeof item.description === 'string' && item.description.trim() ? { description: item.description.trim() } : {}),
    ...(typeof item.author === 'string' && item.author.trim() ? { author: item.author.trim() } : {}),
    ...(homepage ? { homepage } : {}),
    capabilities,
    ...(platforms && platforms.length > 0 ? { platforms } : {}),
    downloadUrl,
    sha256: item.sha256.trim().toLowerCase(),
    ...(signature ? { signature } : {}),
    ...(sizeBytes ? { sizeBytes } : {}),
    ...(icon ? { icon } : {}),
    ...(locales ? { locales } : {}),
    ...(aiHints ? { aiHints } : {}),
  };
}

/**
 * Parse and validate a decentralized `registry.json` plugin repository index.
 * Invalid entries are dropped rather than breaking the entire feed, while duplicate IDs
 * keep the highest semver release.
 */
export function parsePluginRegistryIndex(
  input: unknown,
): { ok: true; index: PluginRegistryIndex } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'invalid_registry_format' };
  }
  const raw = input as Record<string, unknown>;
  if (raw.schemaVersion !== 1) {
    return { ok: false, error: 'unsupported_registry_version' };
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    return { ok: false, error: 'invalid_registry_name' };
  }
  if (!Array.isArray(raw.plugins)) {
    return { ok: false, error: 'invalid_registry_plugins' };
  }

  const byId = new Map<string, PluginRegistryEntry>();
  for (const item of raw.plugins) {
    const parsed = parseEntry(item);
    if (!parsed) continue;
    const prev = byId.get(parsed.id);
    if (!prev || compareSemver(parsed.version, prev.version) > 0) {
      byId.set(parsed.id, parsed);
    }
  }

  let publicKeys: Record<string, string> | undefined;
  if (raw.publicKeys && typeof raw.publicKeys === 'object' && !Array.isArray(raw.publicKeys)) {
    const cleaned: Record<string, string> = {};
    for (const [keyId, pubValue] of Object.entries(raw.publicKeys as Record<string, unknown>)) {
      const trimmedId = keyId.trim();
      if (!VALID_SIGNATURE_KEY_ID.test(trimmedId)) continue;
      if (!isBase64OfByteLength(pubValue, 32)) continue;
      cleaned[trimmedId] = pubValue.trim();
    }
    if (Object.keys(cleaned).length > 0) publicKeys = cleaned;
  }

  return {
    ok: true,
    index: {
      schemaVersion: 1,
      name: raw.name.trim(),
      ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim() } : {}),
      ...(typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? { updatedAt: raw.updatedAt.trim() } : {}),
      ...(publicKeys ? { publicKeys } : {}),
      plugins: Array.from(byId.values()),
    },
  };
}
