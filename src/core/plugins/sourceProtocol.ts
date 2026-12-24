import type { CollectionMeta } from '../../types/book';

export type SourcePlatform = 'desktop' | 'android' | 'ios' | 'web';

export type SourceCapability =
  | 'book-search'
  | 'book-download'
  | 'media-resolve'
  | 'media-collection'
  | 'media-subtitles';

export type SourceErrorCode =
  | 'network'
  | 'timeout'
  | 'rate_limited'
  | 'auth_required'
  | 'quota'
  | 'unavailable'
  | 'invalid_response'
  | 'file_unavailable';

export const SOURCE_ERROR_CODES: ReadonlySet<SourceErrorCode> = new Set([
  'network',
  'timeout',
  'rate_limited',
  'auth_required',
  'quota',
  'unavailable',
  'invalid_response',
  'file_unavailable',
]);

export interface SourceAuthFormField {
  name: string;
  type: 'text' | 'email' | 'password';
  label: string;
}

export type SourceAuthSpec =
  | { type: 'none' }
  | { type: 'form'; fields: SourceAuthFormField[] }
  | {
      type: 'webview-cookies';
      loginUrl: string;
      cookieDomains: string[];
      signedInCookies: string[];
      allowBrowserCookieImport?: boolean;
    };

export interface SourcePluginManifest {
  id: string;
  name: string;
  version: string;
  minAppVersion: string;
  platforms: SourcePlatform[];
  capabilities: SourceCapability[];
  domains: string[];
  assetDomains?: string[];
  urlMatchPatterns?: string[];
  auth?: SourceAuthSpec;
  entry: string;
  locales?: Record<string, Record<string, string>>;
}

export interface HostHttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  redirect?: 'deny' | 'manual';
  /** Declarative signing computed by the host without exposing plaintext cookies. */
  auth?: { kind: 'sapisidhash'; origin: string };
}

export interface HostHttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  bodyText: string;
}

export interface HostRpcClient {
  http: {
    fetch: (request: HostHttpRequest) => Promise<HostHttpResponse>;
  };
  auth: {
    getSession: () => Promise<{ signedIn: boolean; label?: string }>;
    saveSession: (meta: { label?: string }) => Promise<void>;
    clearSession: () => Promise<void>;
    openLogin?: () => Promise<boolean>;
    hasCookies?: () => Promise<boolean>;
    clearCookies?: () => Promise<void>;
    browserCookies?: {
      probe: () => Promise<Array<{ browser: string; available: boolean }>>;
      import: (browser?: string) => Promise<{ browser: string; signedIn: boolean }>;
      importFile: () => Promise<boolean>;
    };
  };
  storage: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string) => Promise<void>;
    remove: (key: string) => Promise<void>;
  };
  log: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
}

export interface SourceBookItem {
  externalId: string;
  title: string;
  author?: string;
  coverUrl?: string;
  ext?: string;
  sizeText?: string;
  raw?: unknown;
}

export interface BookSourceAdapter {
  search: (params: { query: string; page: number }) => Promise<{
    items: SourceBookItem[];
    hasNext: boolean;
    totalPages?: number;
  }>;
  resolveDownload: (params: { externalId: string; item: SourceBookItem }) => Promise<
    | { ok: true; url: string; headers?: Record<string, string>; fileName: string; format?: string }
    | { ok: false; errorCode: SourceErrorCode }
  >;
  login?: (form: Record<string, string>) => Promise<{ signedIn: boolean; label?: string }>;
  logout?: () => Promise<void>;
  account?: () => Promise<{ signedIn: boolean; label?: string }>;
}

export type SourcePlayable =
  | { kind: 'embed'; url: string }
  | { kind: 'stream'; url: string }
  | { kind: 'download-required' };

export interface MediaSubscriptionItem {
  externalId: string;
  title: string;
  handle?: string;
  coverUrl?: string;
  url: string;
}

export interface MediaChannelPlaylistItem {
  externalId: string;
  title: string;
  itemCount?: number;
  coverUrl?: string;
  url: string;
}

export interface MediaSourceAdapter {
  resolveMedia: (url: string) => Promise<{
    externalId: string;
    title: string;
    author?: string;
    duration?: number;
    coverUrl?: string;
    restricted?: boolean;
    playable: SourcePlayable;
    captionTracks?: Array<{ id: string; language: string; label: string }>;
  }>;
  resolveCollection?: (url: string) => Promise<{
    externalId: string;
    kind: string;
    title: string;
    author?: string;
    coverUrl?: string;
    items: Array<{ externalId: string; title: string; durationSeconds: number; thumbnail: string }>;
  }>;
  fetchCaptions?: (params: { trackId: string }) => Promise<Array<{ start: number; end: number; text: string }>>;
  listSubscriptions?: () => Promise<MediaSubscriptionItem[]>;
  listChannelPlaylists?: (url: string) => Promise<MediaChannelPlaylistItem[]>;
}

export interface CollectionSourceProvider<Icon = unknown> {
  readonly id: string;
  readonly label: string;
  readonly badgeIcon: Icon;
  readonly matchCollection: (collection: CollectionMeta) => boolean;
  readonly canonicalId: (collection: CollectionMeta) => string | null;
}

const VALID_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const VALID_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const VALID_PLATFORMS: ReadonlySet<string> = new Set(['desktop', 'android', 'ios', 'web']);
const VALID_CAPABILITIES: ReadonlySet<string> = new Set([
  'book-search',
  'book-download',
  'media-resolve',
  'media-collection',
  'media-subtitles',
]);
const VALID_DOMAIN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isSafeDomainPattern(pattern: string): boolean {
  return typeof pattern === 'string' && pattern.length > 0 && pattern.length <= 253 && VALID_DOMAIN.test(pattern);
}

export function isSafeRelativeEntry(entry: string): boolean {
  if (typeof entry !== 'string' || !entry || entry.length > 160) return false;
  if (entry.startsWith('/') || entry.includes('\\') || entry.includes('\0')) return false;
  return entry.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * Chrome-style Match Pattern checker limited to https:// hosts (avoids arbitrary regex ReDoS).
 * Example: "https://*.youtube.com/*"
 */
export function isValidUrlMatchPattern(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length > 256 || !pattern.startsWith('https://')) return false;
  const rest = pattern.slice('https://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return false;
  const host = rest.slice(0, slash);
  const path = rest.slice(slash);
  return isSafeDomainPattern(host) && path.startsWith('/');
}

export function matchUrlPattern(pattern: string, rawUrl: string): boolean {
  if (!isValidUrlMatchPattern(pattern)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  const rest = pattern.slice('https://'.length);
  const slash = rest.indexOf('/');
  const hostPattern = rest.slice(0, slash).toLowerCase();
  const pathPattern = rest.slice(slash);
  const host = parsed.hostname.toLowerCase();
  const hostOk = hostPattern.startsWith('*.')
    ? host.endsWith(hostPattern.slice(1)) && host.length > hostPattern.length - 1
    : host === hostPattern;
  if (!hostOk) return false;
  const targetPath = `${parsed.pathname}${parsed.search}`;
  if (pathPattern === '/*') return true;
  if (!pathPattern.includes('*')) return targetPath === pathPattern;
  const parts = pathPattern.split('*');
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part) continue;
    const found = targetPath.indexOf(part, cursor);
    if (found < 0) return false;
    if (i === 0 && found !== 0) return false;
    cursor = found + part.length;
  }
  return pathPattern.endsWith('*') || cursor === targetPath.length;
}

export function validateSourceManifest(input: unknown): { ok: true; manifest: SourcePluginManifest } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'manifest_not_object' };
  const raw = input as Partial<SourcePluginManifest>;
  if (typeof raw.id !== 'string' || !VALID_PLUGIN_ID.test(raw.id)) return { ok: false, error: 'invalid_id' };
  if (typeof raw.name !== 'string' || !raw.name.trim()) return { ok: false, error: 'invalid_name' };
  if (typeof raw.version !== 'string' || !VALID_SEMVER.test(raw.version)) return { ok: false, error: 'invalid_version' };
  if (typeof raw.minAppVersion !== 'string' || !VALID_SEMVER.test(raw.minAppVersion)) return { ok: false, error: 'invalid_min_app_version' };
  if (!Array.isArray(raw.platforms) || raw.platforms.length === 0 || !raw.platforms.every((p) => typeof p === 'string' && VALID_PLATFORMS.has(p))) {
    return { ok: false, error: 'invalid_platforms' };
  }
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0 || !raw.capabilities.every((c) => typeof c === 'string' && VALID_CAPABILITIES.has(c))) {
    return { ok: false, error: 'invalid_capabilities' };
  }
  if (!Array.isArray(raw.domains) || raw.domains.length === 0 || !raw.domains.every((d) => typeof d === 'string' && isSafeDomainPattern(d))) {
    return { ok: false, error: 'invalid_domains' };
  }
  if (raw.assetDomains && (!Array.isArray(raw.assetDomains) || !raw.assetDomains.every((d) => typeof d === 'string' && isSafeDomainPattern(d)))) {
    return { ok: false, error: 'invalid_asset_domains' };
  }
  if (raw.urlMatchPatterns && (!Array.isArray(raw.urlMatchPatterns) || !raw.urlMatchPatterns.every((p) => typeof p === 'string' && isValidUrlMatchPattern(p)))) {
    return { ok: false, error: 'invalid_url_match_patterns' };
  }
  if (raw.auth !== undefined) {
    if (!raw.auth || typeof raw.auth !== 'object') {
      return { ok: false, error: 'invalid_auth' };
    }
    const auth = raw.auth as Record<string, unknown>;
    if (auth.type === 'none') {
      // valid
    } else if (auth.type === 'form') {
      const fields = auth.fields;
      const validFieldTypes = new Set(['text', 'email', 'password']);
      const fieldsOk = Array.isArray(fields) && fields.length > 0 && fields.every((f) => {
        if (!f || typeof f !== 'object') return false;
        const field = f as Record<string, unknown>;
        return typeof field.name === 'string' && field.name.trim().length > 0
          && typeof field.label === 'string' && field.label.trim().length > 0
          && typeof field.type === 'string' && validFieldTypes.has(field.type);
      });
      if (!fieldsOk) return { ok: false, error: 'invalid_auth' };
    } else if (auth.type === 'webview-cookies') {
      let loginParsed: URL;
      try {
        loginParsed = new URL(typeof auth.loginUrl === 'string' ? auth.loginUrl.trim() : '');
      } catch {
        return { ok: false, error: 'invalid_auth' };
      }
      if (loginParsed.protocol !== 'https:' || loginParsed.username || loginParsed.password || !isSafeDomainPattern(loginParsed.hostname)) {
        return { ok: false, error: 'invalid_auth' };
      }
      const cookieDomainsOk = Array.isArray(auth.cookieDomains) && auth.cookieDomains.length > 0
        && auth.cookieDomains.every((d) => typeof d === 'string' && isSafeDomainPattern(d.trim().replace(/^\./, '')));
      const signedInOk = Array.isArray(auth.signedInCookies) && auth.signedInCookies.length > 0
        && auth.signedInCookies.every((c) => typeof c === 'string' && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(c));
      if (!cookieDomainsOk || !signedInOk) return { ok: false, error: 'invalid_auth' };
    } else {
      return { ok: false, error: 'invalid_auth' };
    }
  }
  if (!isSafeRelativeEntry(raw.entry ?? '')) return { ok: false, error: 'invalid_entry' };
  return { ok: true, manifest: raw as SourcePluginManifest };
}

export function resolvePluginText(
  keyOrText: string,
  locale: string,
  locales?: Record<string, Record<string, string>>,
): string {
  if (!locales) return keyOrText;
  return locales[locale]?.[keyOrText] ?? locales.en?.[keyOrText] ?? keyOrText;
}

export function normalizeSourceError(error: unknown): SourceErrorCode {
  const code = typeof error === 'string'
    ? error
    : error instanceof Error
      ? error.message
      : '';
  return SOURCE_ERROR_CODES.has(code as SourceErrorCode) ? (code as SourceErrorCode) : 'unavailable';
}

export function resolveCollectionProvider<Icon>(
  collection: CollectionMeta,
  providers: ReadonlyArray<CollectionSourceProvider<Icon>>,
): CollectionSourceProvider<Icon> | null {
  return providers.find((provider) => provider.matchCollection(collection)) ?? null;
}

export interface PluginPermissionDiff {
  addedCapabilities: SourceCapability[];
  addedDomains: string[];
  addedAssetDomains: string[];
  addedUrlMatchPatterns: string[];
  authChanged: boolean;
  hasEscalation: boolean;
}

function normalizedSet(list?: readonly string[]): Set<string> {
  return new Set((list ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean));
}

function authSignature(auth?: SourceAuthSpec): string {
  if (!auth || auth.type === 'none') return 'none';
  if (auth.type === 'form') {
    const fields = auth.fields.map((f) => `${f.name}:${f.type}`).sort().join(',');
    return `form:${fields}`;
  }
  const domains = [...auth.cookieDomains].map((d) => d.trim().toLowerCase()).sort().join(',');
  const cookies = [...auth.signedInCookies].sort().join(',');
  return `webview:${auth.loginUrl.trim()}|${domains}|${cookies}|${Boolean(auth.allowBrowserCookieImport)}`;
}

/**
 * Compare an installed manifest against an incoming update manifest to highlight
 * newly requested permissions, domains, match patterns, or auth changes.
 */
export function diffPluginPermissions(
  prev: SourcePluginManifest,
  next: SourcePluginManifest,
): PluginPermissionDiff {
  const prevCaps = new Set(prev.capabilities);
  const prevDomains = normalizedSet(prev.domains);
  const prevAssets = normalizedSet(prev.assetDomains);
  const prevPatterns = normalizedSet(prev.urlMatchPatterns);

  const addedCapabilities = next.capabilities.filter((cap) => !prevCaps.has(cap));
  const addedDomains = next.domains.filter((d) => !prevDomains.has(d.trim().toLowerCase()));
  const addedAssetDomains = (next.assetDomains ?? []).filter((d) => !prevAssets.has(d.trim().toLowerCase()));
  const addedUrlMatchPatterns = (next.urlMatchPatterns ?? []).filter(
    (p) => !prevPatterns.has(p.trim().toLowerCase()),
  );
  const authChanged = authSignature(prev.auth) !== authSignature(next.auth);

  return {
    addedCapabilities,
    addedDomains,
    addedAssetDomains,
    addedUrlMatchPatterns,
    authChanged,
    hasEscalation:
      addedCapabilities.length > 0
      || addedDomains.length > 0
      || addedAssetDomains.length > 0
      || addedUrlMatchPatterns.length > 0
      || authChanged,
  };
}
