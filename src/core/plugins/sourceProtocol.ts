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

export interface HostSessionSavePayload {
  label?: string;
  origins?: string[];
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface HostRpcClient {
  http: {
    fetch: (request: HostHttpRequest) => Promise<HostHttpResponse>;
  };
  auth: {
    getSession: () => Promise<{ signedIn: boolean; label?: string }>;
    saveSession: (meta: HostSessionSavePayload) => Promise<void>;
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
    items: Array<{
      externalId: string;
      title: string;
      durationSeconds: number;
      thumbnail: string;
      url?: string;
    }>;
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

/** Mirrors `is_valid_plugin_id` in src-tauri/src/plugin_host.rs. */
export function isValidPluginId(id: string): boolean {
  return VALID_PLUGIN_ID.test(id)
    && !id.includes('..')
    && !id.endsWith('.')
    && !id.endsWith('-')
    && !id.endsWith('.bak');
}
const VALID_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const VALID_SOURCE_PLATFORMS: ReadonlySet<string> = new Set<SourcePlatform>(['desktop', 'android', 'ios', 'web']);
export const VALID_SOURCE_CAPABILITIES: ReadonlySet<string> = new Set<SourceCapability>([
  'book-search',
  'book-download',
  'media-resolve',
  'media-collection',
  'media-subtitles',
]);
const VALID_DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAX_URL_MATCH_PATTERNS = 32;
const MAX_FORM_FIELDS = 16;
const MAX_COOKIE_ENTRIES = 32;
const VALID_COOKIE_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/** Mirrors `is_blocked_hostname` in src-tauri/src/http_client.rs (non-IP part). */
function isBlockedHostname(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower.endsWith('.localhost')
    || lower.endsWith('.local')
    || lower === 'internal' || lower.endsWith('.internal')
    || lower === 'home.arpa' || lower.endsWith('.home.arpa');
}

/**
 * Reject empty, local/internal hostnames (stripping trailing FQDN dots) and bare
 * IPv4/IPv6 literals so registry URLs and direct media streams use public DNS names.
 */
export function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower || isBlockedHostname(lower)) return true;
  if (lower.startsWith('[') || lower.includes(':')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return true;
  return false;
}

/**
 * Public DNS name, optionally `*.`-prefixed. Mirrors `is_safe_domain_pattern` in
 * src-tauri/src/plugin_host.rs: alphabetic TLD (rejects IP literals), no internal names.
 */
function isSafeDomainPattern(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 253) return false;
  const host = pattern.startsWith('*.') ? pattern.slice(2) : pattern;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 || !/^[A-Za-z]+$/.test(tld)) return false;
  if (isBlockedHostname(host)) return false;
  return labels.every((label) => VALID_DOMAIN_LABEL.test(label));
}

function isSafeRelativeEntry(entry: string): boolean {
  if (typeof entry !== 'string' || !entry || entry.length > 160) return false;
  if (entry.startsWith('/') || entry.includes('\\') || entry.includes('\0')) return false;
  return entry.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * Chrome-style Match Pattern checker limited to https:// hosts (avoids arbitrary regex ReDoS).
 * Example: "https://*.youtube.com/*"
 */
function isValidUrlMatchPattern(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length > 256 || !pattern.startsWith('https://')) return false;
  const rest = pattern.slice('https://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return false;
  const host = rest.slice(0, slash);
  const path = rest.slice(slash);
  // eslint-disable-next-line no-control-regex
  return isSafeDomainPattern(host) && path.startsWith('/') && !/[\u0000-\u0020\u007f]/.test(path);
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
  if (typeof raw.id !== 'string' || !isValidPluginId(raw.id)) return { ok: false, error: 'invalid_id' };
  if (typeof raw.name !== 'string' || !raw.name.trim()) return { ok: false, error: 'invalid_name' };
  if (typeof raw.version !== 'string' || !VALID_SEMVER.test(raw.version)) return { ok: false, error: 'invalid_version' };
  if (typeof raw.minAppVersion !== 'string' || !VALID_SEMVER.test(raw.minAppVersion)) return { ok: false, error: 'invalid_min_app_version' };
  if (!Array.isArray(raw.platforms) || raw.platforms.length === 0 || !raw.platforms.every((p) => typeof p === 'string' && VALID_SOURCE_PLATFORMS.has(p))) {
    return { ok: false, error: 'invalid_platforms' };
  }
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0 || !raw.capabilities.every((c) => typeof c === 'string' && VALID_SOURCE_CAPABILITIES.has(c))) {
    return { ok: false, error: 'invalid_capabilities' };
  }
  if (!Array.isArray(raw.domains) || raw.domains.length === 0 || !raw.domains.every((d) => typeof d === 'string' && isSafeDomainPattern(d))) {
    return { ok: false, error: 'invalid_domains' };
  }
  if (raw.assetDomains && (!Array.isArray(raw.assetDomains) || !raw.assetDomains.every((d) => typeof d === 'string' && isSafeDomainPattern(d)))) {
    return { ok: false, error: 'invalid_asset_domains' };
  }
  if (raw.urlMatchPatterns && (!Array.isArray(raw.urlMatchPatterns) || raw.urlMatchPatterns.length > MAX_URL_MATCH_PATTERNS || !raw.urlMatchPatterns.every((p) => typeof p === 'string' && isValidUrlMatchPattern(p)))) {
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
      const fieldsOk = Array.isArray(fields) && fields.length > 0 && fields.length <= MAX_FORM_FIELDS && fields.every((f) => {
        if (!f || typeof f !== 'object') return false;
        const field = f as Record<string, unknown>;
        const name = typeof field.name === 'string' ? field.name.trim() : '';
        const label = typeof field.label === 'string' ? field.label.trim() : '';
        return name.length > 0 && name.length <= 64
          && label.length > 0 && label.length <= 128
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
        && auth.cookieDomains.length <= MAX_COOKIE_ENTRIES
        && auth.cookieDomains.every((d) => typeof d === 'string' && isSafeDomainPattern(d.trim().replace(/^\./, '')));
      const signedInOk = Array.isArray(auth.signedInCookies) && auth.signedInCookies.length > 0
        && auth.signedInCookies.length <= MAX_COOKIE_ENTRIES
        && auth.signedInCookies.every((c) => typeof c === 'string' && VALID_COOKIE_NAME.test(c));
      const importFlagOk = auth.allowBrowserCookieImport === undefined
        || typeof auth.allowBrowserCookieImport === 'boolean';
      if (!cookieDomainsOk || !signedInOk || !importFlagOk) return { ok: false, error: 'invalid_auth' };
    } else {
      return { ok: false, error: 'invalid_auth' };
    }
  }
  if (!isSafeRelativeEntry(raw.entry ?? '')) return { ok: false, error: 'invalid_entry' };
  return { ok: true, manifest: raw as SourcePluginManifest };
}

function lookupPluginLocaleText(
  key: string,
  locale: string,
  locales?: Record<string, Record<string, string>>,
): string | undefined {
  if (!locales || typeof locales !== 'object') return undefined;
  const rawLocale = typeof locale === 'string' ? locale.trim() : '';
  const exact = rawLocale ? locales[rawLocale]?.[key] : undefined;
  if (typeof exact === 'string' && exact.length > 0) return exact;

  const entries = Object.entries(locales);
  const normalized = rawLocale.toLowerCase();
  if (normalized) {
    for (const [lang, map] of entries) {
      if (lang.toLowerCase() === normalized) {
        const val = map?.[key];
        if (typeof val === 'string' && val.length > 0) return val;
      }
    }
    const base = normalized.split(/[-_]/)[0];
    if (base) {
      for (const [lang, map] of entries) {
        if (lang.toLowerCase() === base) {
          const val = map?.[key];
          if (typeof val === 'string' && val.length > 0) return val;
        }
      }
      for (const [lang, map] of entries) {
        const lowerLang = lang.toLowerCase();
        if (lowerLang.startsWith(`${base}-`) || lowerLang.startsWith(`${base}_`)) {
          const val = map?.[key];
          if (typeof val === 'string' && val.length > 0) return val;
        }
      }
    }
  }

  const enVal = locales.en?.[key];
  if (typeof enVal === 'string' && enVal.length > 0) return enVal;
  for (const [lang, map] of entries) {
    const lowerLang = lang.toLowerCase();
    if (lowerLang === 'en' || lowerLang.startsWith('en-') || lowerLang.startsWith('en_')) {
      const val = map?.[key];
      if (typeof val === 'string' && val.length > 0) return val;
    }
  }
  return undefined;
}

export function resolvePluginText(
  keyOrText: string,
  locale: string,
  locales?: Record<string, Record<string, string>>,
): string {
  return lookupPluginLocaleText(keyOrText, locale, locales) ?? keyOrText;
}

export function resolvePluginDisplayName(
  manifest: { name: string; locales?: Record<string, Record<string, string>> },
  locale: string,
): string {
  const localized = lookupPluginLocaleText('name', locale, manifest.locales);
  if (localized && localized.trim()) return localized;
  return manifest.name;
}

export function normalizeSourceError(error: unknown): SourceErrorCode {
  const code = typeof error === 'string'
    ? error
    : error instanceof Error
      ? error.message
      : '';
  // A Worker terminated for spinning the CPU surfaces to users as a timeout.
  if (code === 'plugin_hung') return 'timeout';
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
  if (!auth || typeof auth !== 'object' || auth.type === 'none') return 'none';
  if (auth.type === 'form') {
    const fields = Array.isArray(auth.fields)
      ? auth.fields
          .filter((f): f is SourceAuthFormField => Boolean(f && typeof f === 'object'))
          .map((f) => `${String(f.name ?? '')}:${String(f.type ?? '')}`)
          .sort()
          .join(',')
      : '';
    return `form:${fields}`;
  }
  if (auth.type === 'webview-cookies') {
    const domains = Array.isArray(auth.cookieDomains)
      ? [...auth.cookieDomains]
          .filter((d): d is string => typeof d === 'string')
          .map((d) => d.trim().toLowerCase())
          .sort()
          .join(',')
      : '';
    const cookies = Array.isArray(auth.signedInCookies)
      ? [...auth.signedInCookies]
          .filter((c): c is string => typeof c === 'string')
          .sort()
          .join(',')
      : '';
    const loginUrl = typeof auth.loginUrl === 'string' ? auth.loginUrl.trim() : '';
    return `webview:${loginUrl}|${domains}|${cookies}|${Boolean(auth.allowBrowserCookieImport)}`;
  }
  return `unknown:${String((auth as { type?: unknown }).type ?? '')}`;
}

/**
 * Compare an installed manifest against an incoming update manifest to highlight
 * newly requested permissions, domains, match patterns, or auth changes.
 */
export function diffPluginPermissions(
  prev: SourcePluginManifest,
  next: SourcePluginManifest,
): PluginPermissionDiff {
  const prevCaps = new Set(prev.capabilities ?? []);
  const prevDomains = normalizedSet(prev.domains);
  const prevAssets = normalizedSet(prev.assetDomains);
  const prevPatterns = normalizedSet(prev.urlMatchPatterns);

  const addedCapabilities = (next.capabilities ?? []).filter((cap) => !prevCaps.has(cap));
  const addedDomains = (next.domains ?? []).filter((d) => !prevDomains.has(d.trim().toLowerCase()));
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
