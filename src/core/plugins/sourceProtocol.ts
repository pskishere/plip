import type { CollectionMeta } from '../../types/book';
import { isSafePublicHttpsUrl } from './safePublicUrl';
import type { PlipUiSpec } from './declarativeUi';

export type PluginKind = 'source' | 'feature' | 'resource';

export type SourcePlatform = 'desktop' | 'android' | 'ios' | 'web';

export type SourceCapability =
  | 'book-search'
  | 'book-download'
  | 'media-resolve'
  | 'media-collection'
  | 'media-subtitles'
  | 'dictionary-lookup'
  | 'export-target'
  | 'declarative-ui'
  | 'knowledge-source';

type FeatureCapability =
  | 'notes-center'
  | 'reader-drawer'
  | 'agent-tools'
  | 'ai-assistant'
  | 'rag-knowledge';

export type ResourceCapability =
  | 'reader-theme'
  | 'language-pack'
  | 'prompt-templates';

export type PluginCapability = SourceCapability | FeatureCapability | ResourceCapability;

export interface PluginResourceMap {
  readonly theme?: string;
  readonly locale?: string;
  readonly prompts?: string;
}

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

interface SourceAuthFormField {
  name: string;
  type: 'text' | 'email' | 'password';
  label: string;
}

type SourceAuthSpec =
  | { type: 'none' }
  | { type: 'form'; fields: SourceAuthFormField[] }
  | {
      type: 'webview-cookies';
      loginUrl: string;
      cookieDomains: string[];
      signedInCookies: string[];
      allowBrowserCookieImport?: boolean;
    };

type PluginSettingFieldType = 'text' | 'url' | 'boolean' | 'number' | 'select' | 'secret';

interface PluginSettingOption {
  value: string;
  label: string;
}

export interface PluginSettingField {
  key: string;
  type: PluginSettingFieldType;
  label: string;
  description?: string;
  placeholder?: string;
  required?: boolean;
  default?: string | number | boolean;
  options?: PluginSettingOption[];
  min?: number;
  max?: number;
}

export type PluginSettingValues = Record<string, string | number | boolean>;

export interface PluginAiHints {
  readonly summary?: string;
  readonly languages?: string[];
  readonly keywords?: string[];
  readonly consumesQuota?: boolean;
  readonly preferConfirmBeforeWrite?: boolean;
}

export interface SourcePluginManifest {
  id: string;
  name: string;
  kind?: PluginKind;
  version: string;
  minAppVersion: string;
  platforms: SourcePlatform[];
  capabilities: PluginCapability[];
  domains: string[];
  assetDomains?: string[];
  urlMatchPatterns?: string[];
  auth?: SourceAuthSpec;
  settings?: PluginSettingField[];
  aiHints?: PluginAiHints;
  entry?: string;
  resources?: PluginResourceMap;
  icon?: string;
  locales?: Record<string, Record<string, string>>;
}

export function isFeaturePluginManifest(
  manifest: { kind?: PluginKind; capabilities: readonly PluginCapability[] },
): boolean {
  return manifest.kind === 'feature'
    || (manifest.capabilities.length > 0 && manifest.capabilities.every((cap) => VALID_FEATURE_CAPABILITIES.has(cap)));
}

export function isResourcePluginManifest(
  manifest: { kind?: PluginKind; capabilities: readonly PluginCapability[] },
): boolean {
  return manifest.kind === 'resource'
    || (manifest.kind === undefined
      && manifest.capabilities.length > 0
      && manifest.capabilities.every((cap) => VALID_RESOURCE_CAPABILITIES.has(cap)));
}

type HostHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';

type HostHttpAuthSpec =
  | { kind: 'sapisidhash'; origin: string }
  | { kind: 'bearer'; secretKey: string }
  | { kind: 'basic'; secretKey: string; usernameKey?: string }
  | { kind: 'header'; headerName: string; secretKey: string; prefix?: string };

export interface HostHttpRequest {
  url: string;
  method?: HostHttpMethod;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  redirect?: 'deny' | 'manual';
  /** Omit host-managed cookies/headers for endpoints that reject web credentials (default `'include'`). */
  credentials?: 'include' | 'omit';
  /** Declarative auth computed/injected by the host without exposing plaintext secrets or cookies. */
  auth?: HostHttpAuthSpec;
}

export interface HostHttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  bodyText: string;
}

interface HostSessionSavePayload {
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
  settings?: {
    get: (key: string) => Promise<string | number | boolean | null>;
    getAll: () => Promise<PluginSettingValues>;
    hasSecret: (key: string) => Promise<boolean>;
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
  search: (params: { query: string; page: number; site?: string }) => Promise<{
    items: SourceBookItem[];
    hasNext: boolean;
    totalPages?: number;
    site?: string;
  }>;
  resolveDownload: (params: { externalId: string; item: SourceBookItem; site?: string }) => Promise<
    | { ok: true; url: string; headers?: Record<string, string>; fileName: string; format?: string }
    | { ok: false; errorCode: SourceErrorCode }
  >;
  setSite?: (site: string) => Promise<void>;
  login?: (form: Record<string, string>) => Promise<{ signedIn: boolean; label?: string }>;
  logout?: () => Promise<void>;
  account?: () => Promise<{ signedIn: boolean; label?: string }>;
}

type SourcePlayable =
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

export interface DictionaryLookupRequest {
  term: string;
  sourceLanguage: string;
  targetLanguage: string;
}

interface DictionaryLookupMeaning {
  partOfSpeech?: string;
  definitions: Array<{ definition: string; example?: string }>;
}

export interface DictionaryLookupResult {
  phonetic?: string;
  audioUrl?: string;
  meanings: DictionaryLookupMeaning[];
  attribution?: string;
  sourceUrl?: string;
}

export interface ExportNotesRequest {
  book: {
    id: string;
    title: string;
    author?: string;
    format?: string;
  };
  annotations: Array<{
    id: string;
    quote: string;
    chapterTitle?: string;
    color?: string;
    thoughts: Array<{ id: string; content: string; isAi?: boolean; createdAt: number }>;
    createdAt: number;
    updatedAt: number;
  }>;
  bookmarks: Array<{
    id: string;
    chapterTitle?: string;
    excerpt?: string;
    createdAt: number;
  }>;
  markdown: string;
}

export interface ExportNotesResult {
  ok: boolean;
  message?: string;
  url?: string;
  errorCode?: SourceErrorCode;
}

export type DeclarativeCardSurface = 'reader-selection' | 'agent-tool' | 'library-panel';

export interface DeclarativeCardRequest {
  surface: DeclarativeCardSurface;
  query?: string;
  text?: string;
  bookTitle?: string;
  chapterTitle?: string;
  locale?: string;
}

export interface DeclarativeCardResult {
  title?: string;
  spec: PlipUiSpec;
}

export interface DeclarativeUiAdapter {
  renderCard: (request: DeclarativeCardRequest) => Promise<DeclarativeCardResult>;
}

export type ExternalKnowledgeItemKind = 'note' | 'highlight' | 'glossary' | 'summary' | 'custom';

export interface ExternalKnowledgeSearchRequest {
  query: string;
  bookTitle?: string;
  limit?: number;
  locale?: string;
}

export interface ExternalKnowledgeItem {
  title: string;
  content: string;
  kind?: ExternalKnowledgeItemKind;
  bookTitle?: string;
  chapterTitle?: string;
  score?: number;
  url?: string;
}

export interface ExternalKnowledgeSourceAdapter {
  searchKnowledge: (
    request: ExternalKnowledgeSearchRequest,
  ) => Promise<{ items: ExternalKnowledgeItem[] }>;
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
  'dictionary-lookup',
  'export-target',
  'declarative-ui',
  'knowledge-source',
]);
export const VALID_FEATURE_CAPABILITIES: ReadonlySet<string> = new Set<FeatureCapability>([
  'notes-center',
  'reader-drawer',
  'agent-tools',
  'ai-assistant',
  'rag-knowledge',
]);
export const VALID_RESOURCE_CAPABILITIES: ReadonlySet<string> = new Set<ResourceCapability>([
  'reader-theme',
  'language-pack',
  'prompt-templates',
]);
const VALID_DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAX_URL_MATCH_PATTERNS = 32;
const MAX_FORM_FIELDS = 16;
const MAX_COOKIE_ENTRIES = 32;
const MAX_PLUGIN_SETTINGS = 24;
const MAX_SETTING_OPTIONS = 32;
const MAX_AI_HINT_SUMMARY_LEN = 280;
const MAX_AI_HINT_LANGUAGES = 16;
const MAX_AI_HINT_LANGUAGE_LEN = 16;
const MAX_AI_HINT_KEYWORDS = 16;
const MAX_AI_HINT_KEYWORD_LEN = 40;
const VALID_COOKIE_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const VALID_SETTING_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VALID_SETTING_TYPES: ReadonlySet<string> = new Set<PluginSettingFieldType>([
  'text',
  'url',
  'boolean',
  'number',
  'select',
  'secret',
]);

function validateManifestSettings(settings: unknown): boolean {
  if (!Array.isArray(settings) || settings.length > MAX_PLUGIN_SETTINGS) return false;
  const seenKeys = new Set<string>();
  for (const item of settings) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const field = item as Record<string, unknown>;
    const key = typeof field.key === 'string' ? field.key : '';
    if (!VALID_SETTING_KEY.test(key) || seenKeys.has(key)) return false;
    seenKeys.add(key);

    const type = typeof field.type === 'string' ? field.type : '';
    if (!VALID_SETTING_TYPES.has(type)) return false;

    const label = typeof field.label === 'string' ? field.label.trim() : '';
    if (!label || [...label].length > 128) return false;

    if (field.description !== undefined) {
      if (typeof field.description !== 'string' || [...field.description].length > 512) return false;
    }
    if (field.placeholder !== undefined) {
      if (typeof field.placeholder !== 'string' || [...field.placeholder].length > 128) return false;
    }
    if (field.required !== undefined && typeof field.required !== 'boolean') return false;

    if (type === 'number') {
      if (field.min !== undefined && (typeof field.min !== 'number' || !Number.isFinite(field.min))) return false;
      if (field.max !== undefined && (typeof field.max !== 'number' || !Number.isFinite(field.max))) return false;
      if (typeof field.min === 'number' && typeof field.max === 'number' && field.min > field.max) return false;
    } else if (field.min !== undefined || field.max !== undefined) {
      return false;
    }

    const optionValues = new Set<string>();
    if (type === 'select') {
      if (!Array.isArray(field.options) || field.options.length === 0 || field.options.length > MAX_SETTING_OPTIONS) {
        return false;
      }
      for (const opt of field.options) {
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return false;
        const rawOpt = opt as Record<string, unknown>;
        const value = typeof rawOpt.value === 'string' ? rawOpt.value : '';
        const optLabel = typeof rawOpt.label === 'string' ? rawOpt.label.trim() : '';
        if (
          !value.trim()
          || [...value].length > 128
          || !optLabel
          || [...optLabel].length > 128
          || optionValues.has(value)
        ) {
          return false;
        }
        optionValues.add(value);
      }
    } else if (field.options !== undefined && (!Array.isArray(field.options) || field.options.length > 0)) {
      return false;
    }

    if (field.default !== undefined && field.default !== null) {
      if (type === 'secret') return false;
      if (type === 'text' || type === 'url') {
        if (typeof field.default !== 'string' || [...field.default].length > 512) return false;
      } else if (type === 'select') {
        if (typeof field.default !== 'string' || !optionValues.has(field.default)) return false;
      } else if (type === 'boolean') {
        if (typeof field.default !== 'boolean') return false;
      } else if (type === 'number') {
        if (
          typeof field.default !== 'number'
          || !Number.isFinite(field.default)
          || (typeof field.min === 'number' && field.default < field.min)
          || (typeof field.max === 'number' && field.default > field.max)
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Validate and normalize optional declarative `aiHints` metadata in a `.plipx` manifest or
 * registry entry. Returns `null` when any field violates its type or length bounds.
 */
export function validatePluginAiHints(input: unknown): PluginAiHints | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const out: {
    summary?: string;
    languages?: string[];
    keywords?: string[];
    consumesQuota?: boolean;
    preferConfirmBeforeWrite?: boolean;
  } = {};

  if (raw.summary !== undefined) {
    if (typeof raw.summary !== 'string') return null;
    const summary = raw.summary.trim();
    if (!summary || [...summary].length > MAX_AI_HINT_SUMMARY_LEN) return null;
    out.summary = summary;
  }

  if (raw.languages !== undefined) {
    if (!Array.isArray(raw.languages) || raw.languages.length > MAX_AI_HINT_LANGUAGES) return null;
    const languages: string[] = [];
    for (const item of raw.languages) {
      if (typeof item !== 'string') return null;
      const trimmed = item.trim();
      if (!trimmed || [...trimmed].length > MAX_AI_HINT_LANGUAGE_LEN) return null;
      languages.push(trimmed);
    }
    out.languages = languages;
  }

  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords) || raw.keywords.length > MAX_AI_HINT_KEYWORDS) return null;
    const keywords: string[] = [];
    for (const item of raw.keywords) {
      if (typeof item !== 'string') return null;
      const trimmed = item.trim();
      if (!trimmed || [...trimmed].length > MAX_AI_HINT_KEYWORD_LEN) return null;
      keywords.push(trimmed);
    }
    out.keywords = keywords;
  }

  if (raw.consumesQuota !== undefined) {
    if (typeof raw.consumesQuota !== 'boolean') return null;
    out.consumesQuota = raw.consumesQuota;
  }

  if (raw.preferConfirmBeforeWrite !== undefined) {
    if (typeof raw.preferConfirmBeforeWrite !== 'boolean') return null;
    out.preferConfirmBeforeWrite = raw.preferConfirmBeforeWrite;
  }

  return out;
}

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

export function isSafeRelativeEntry(entry: string): boolean {
  if (typeof entry !== 'string' || !entry || entry.length > 160) return false;
  if (entry.startsWith('/') || entry.includes('\\') || entry.includes('\0')) return false;
  return entry.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

const VALID_PLUGIN_ICON_EXT = /\.(?:svg|png|webp)$/i;

export function isSafePluginIconPath(icon: string): boolean {
  return isSafeRelativeEntry(icon) && VALID_PLUGIN_ICON_EXT.test(icon);
}

const ALLOWED_RESOURCE_MAP_KEYS: ReadonlySet<string> = new Set(['theme', 'locale', 'prompts']);

export function isSafeResourceJsonPath(relPath: string): boolean {
  if (!isSafeRelativeEntry(relPath)) return false;
  const lower = relPath.toLowerCase();
  return lower.endsWith('.json') && lower !== 'manifest.json';
}

function validateManifestResources(
  resources: unknown,
  capabilities: readonly string[],
): PluginResourceMap | null {
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    return null;
  }
  const raw = resources as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RESOURCE_MAP_KEYS.has(key)) {
      return null;
    }
  }
  const out: { theme?: string; locale?: string; prompts?: string } = {};
  for (const key of ['theme', 'locale', 'prompts'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !isSafeResourceJsonPath(value)) {
      return null;
    }
    out[key] = value;
  }
  if (capabilities.includes('reader-theme') && !out.theme) return null;
  if (capabilities.includes('language-pack') && !out.locale) return null;
  if (capabilities.includes('prompt-templates') && !out.prompts) return null;
  return out;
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

export function validatePluginManifest(
  input: unknown,
): { ok: true; manifest: SourcePluginManifest } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'manifest_not_object' };
  }
  const raw = input as Partial<SourcePluginManifest>;
  if (typeof raw.id !== 'string' || !isValidPluginId(raw.id)) return { ok: false, error: 'invalid_id' };
  if (typeof raw.name !== 'string' || !raw.name.trim()) return { ok: false, error: 'invalid_name' };
  const kind: PluginKind = raw.kind === undefined ? 'source' : raw.kind;
  if (kind !== 'source' && kind !== 'feature' && kind !== 'resource') {
    return { ok: false, error: 'invalid_kind' };
  }
  if (typeof raw.version !== 'string' || !VALID_SEMVER.test(raw.version)) return { ok: false, error: 'invalid_version' };
  if (typeof raw.minAppVersion !== 'string' || !VALID_SEMVER.test(raw.minAppVersion)) return { ok: false, error: 'invalid_min_app_version' };
  if (!Array.isArray(raw.platforms) || raw.platforms.length === 0 || !raw.platforms.every((p) => typeof p === 'string' && VALID_SOURCE_PLATFORMS.has(p))) {
    return { ok: false, error: 'invalid_platforms' };
  }
  const allowedCaps =
    kind === 'feature'
      ? VALID_FEATURE_CAPABILITIES
      : kind === 'resource'
        ? VALID_RESOURCE_CAPABILITIES
        : VALID_SOURCE_CAPABILITIES;
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0 || !raw.capabilities.every((c) => typeof c === 'string' && allowedCaps.has(c))) {
    return { ok: false, error: 'invalid_capabilities' };
  }
  if (kind === 'resource') {
    if (raw.domains !== undefined && (!Array.isArray(raw.domains) || raw.domains.length > 0)) {
      return { ok: false, error: 'invalid_domains' };
    }
    if (raw.assetDomains !== undefined && (!Array.isArray(raw.assetDomains) || raw.assetDomains.length > 0)) {
      return { ok: false, error: 'invalid_asset_domains' };
    }
    if (raw.urlMatchPatterns !== undefined && (!Array.isArray(raw.urlMatchPatterns) || raw.urlMatchPatterns.length > 0)) {
      return { ok: false, error: 'invalid_url_match_patterns' };
    }
  } else {
    if (!Array.isArray(raw.domains) || (kind === 'source' && raw.domains.length === 0) || !raw.domains.every((d) => typeof d === 'string' && isSafeDomainPattern(d))) {
      return { ok: false, error: 'invalid_domains' };
    }
    if (raw.assetDomains && (!Array.isArray(raw.assetDomains) || !raw.assetDomains.every((d) => typeof d === 'string' && isSafeDomainPattern(d)))) {
      return { ok: false, error: 'invalid_asset_domains' };
    }
    if (raw.urlMatchPatterns && (!Array.isArray(raw.urlMatchPatterns) || raw.urlMatchPatterns.length > MAX_URL_MATCH_PATTERNS || !raw.urlMatchPatterns.every((p) => typeof p === 'string' && isValidUrlMatchPattern(p)))) {
      return { ok: false, error: 'invalid_url_match_patterns' };
    }
  }
  if (raw.auth !== undefined) {
    if (!raw.auth || typeof raw.auth !== 'object') {
      return { ok: false, error: 'invalid_auth' };
    }
    const auth = raw.auth as Record<string, unknown>;
    if ((kind === 'feature' || kind === 'resource') && auth.type !== 'none') {
      return { ok: false, error: 'invalid_auth' };
    }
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
  if (raw.settings !== undefined && !validateManifestSettings(raw.settings)) {
    return { ok: false, error: 'invalid_settings' };
  }
  if (raw.aiHints !== undefined && !validatePluginAiHints(raw.aiHints)) {
    return { ok: false, error: 'invalid_plugin_ai_hints' };
  }
  if (kind === 'resource') {
    if (raw.entry !== undefined && raw.entry !== '') {
      return { ok: false, error: 'invalid_entry' };
    }
    const validatedResources = validateManifestResources(raw.resources, raw.capabilities);
    if (!validatedResources) {
      return { ok: false, error: 'invalid_resources' };
    }
    if (raw.icon !== undefined && (typeof raw.icon !== 'string' || !isSafePluginIconPath(raw.icon))) {
      return { ok: false, error: 'invalid_icon' };
    }
    return {
      ok: true,
      manifest: {
        ...(raw as SourcePluginManifest),
        kind: 'resource',
        domains: [],
        resources: validatedResources,
      },
    };
  }
  if (typeof raw.entry !== 'string' || !isSafeRelativeEntry(raw.entry)) {
    return { ok: false, error: 'invalid_entry' };
  }
  if (raw.resources !== undefined) {
    return { ok: false, error: 'invalid_resources' };
  }
  if (raw.icon !== undefined && (typeof raw.icon !== 'string' || !isSafePluginIconPath(raw.icon))) {
    return { ok: false, error: 'invalid_icon' };
  }
  return { ok: true, manifest: raw as SourcePluginManifest };
}

export function validateSourceManifest(
  input: unknown,
): { ok: true; manifest: SourcePluginManifest & { entry: string } } | { ok: false; error: string } {
  const validated = validatePluginManifest(input);
  if (!validated.ok) return validated;
  return {
    ok: true,
    manifest: {
      ...validated.manifest,
      entry: validated.manifest.entry ?? '',
    },
  };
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

/** Resolve the compact navigation menu label (`navLabel`), falling back to the display name. */
export function resolvePluginNavLabel(
  manifest: { name: string; locales?: Record<string, Record<string, string>> },
  locale: string,
): string {
  const localized = lookupPluginLocaleText('navLabel', locale, manifest.locales);
  if (localized && localized.trim()) return localized;
  return resolvePluginDisplayName(manifest, locale);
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

export const MAX_EXTERNAL_KNOWLEDGE_ITEMS = 20;
export const MAX_EXTERNAL_KNOWLEDGE_SCORE = 0.99;

const MAX_EXTERNAL_KNOWLEDGE_SCAN = 200;
const MAX_KNOWLEDGE_TITLE_LEN = 240;
const MAX_KNOWLEDGE_CONTENT_LEN = 4_000;
const VALID_EXTERNAL_KNOWLEDGE_KINDS: ReadonlySet<string> = new Set<ExternalKnowledgeItemKind>([
  'note',
  'highlight',
  'glossary',
  'summary',
  'custom',
]);

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return Array.from(value).slice(0, maxChars).join('');
}

function sanitizeSingleLineText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return truncateChars(cleaned, maxChars).trim() || undefined;
}

function sanitizeMultilineText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  if (!cleaned) return undefined;
  return truncateChars(cleaned, maxChars).trim() || undefined;
}

/**
 * Host-boundary normalizer for sandboxed `'knowledge-source'` plugin responses.
 * Sanitizes strings, enforces a hard cap of `<= 20` items, clamps scores into `0..0.99`
 * (preventing untrusted sources from outranking local citations), and strips any `url`
 * that fails `isSafePublicHttpsUrl`.
 */
export function normalizeExternalKnowledgeResult(
  raw: unknown,
  maxLimit = MAX_EXTERNAL_KNOWLEDGE_ITEMS,
): { items: ExternalKnowledgeItem[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_response');
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.items)) {
    throw new Error('invalid_response');
  }

  const effectiveLimit = typeof maxLimit === 'number' && Number.isFinite(maxLimit)
    ? Math.min(MAX_EXTERNAL_KNOWLEDGE_ITEMS, Math.max(0, Math.floor(maxLimit)))
    : MAX_EXTERNAL_KNOWLEDGE_ITEMS;

  if (effectiveLimit === 0) {
    return { items: [] };
  }

  const items: ExternalKnowledgeItem[] = [];
  const scanCount = Math.min(obj.items.length, MAX_EXTERNAL_KNOWLEDGE_SCAN);

  for (let i = 0; i < scanCount && items.length < effectiveLimit; i += 1) {
    const entry = obj.items[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;

    const title = sanitizeSingleLineText(item.title, MAX_KNOWLEDGE_TITLE_LEN);
    const content = sanitizeMultilineText(item.content, MAX_KNOWLEDGE_CONTENT_LEN);
    if (!title || !content) continue;

    const kind = typeof item.kind === 'string' && VALID_EXTERNAL_KNOWLEDGE_KINDS.has(item.kind)
      ? (item.kind as ExternalKnowledgeItemKind)
      : undefined;
    const bookTitle = sanitizeSingleLineText(item.bookTitle, MAX_KNOWLEDGE_TITLE_LEN);
    const chapterTitle = sanitizeSingleLineText(item.chapterTitle, MAX_KNOWLEDGE_TITLE_LEN);

    const score = typeof item.score === 'number' && Number.isFinite(item.score)
      ? Math.min(MAX_EXTERNAL_KNOWLEDGE_SCORE, Math.max(0, item.score))
      : undefined;

    let url: string | undefined;
    if (typeof item.url === 'string') {
      const candidate = item.url.trim();
      if (isSafePublicHttpsUrl(candidate)) {
        url = candidate;
      }
    }

    items.push({
      title,
      content,
      ...(kind ? { kind } : {}),
      ...(bookTitle ? { bookTitle } : {}),
      ...(chapterTitle ? { chapterTitle } : {}),
      ...(score !== undefined ? { score } : {}),
      ...(url ? { url } : {}),
    });
  }

  return { items };
}

export function resolveCollectionProvider<Icon>(
  collection: CollectionMeta,
  providers: ReadonlyArray<CollectionSourceProvider<Icon>>,
): CollectionSourceProvider<Icon> | null {
  return providers.find((provider) => provider.matchCollection(collection)) ?? null;
}

interface PluginPermissionDiff {
  addedCapabilities: PluginCapability[];
  addedDomains: string[];
  addedAssetDomains: string[];
  addedUrlMatchPatterns: string[];
  authChanged: boolean;
  kindChanged: boolean;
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
  const kindChanged = (prev.kind ?? 'source') !== (next.kind ?? 'source');

  return {
    addedCapabilities,
    addedDomains,
    addedAssetDomains,
    addedUrlMatchPatterns,
    authChanged,
    kindChanged,
    hasEscalation:
      addedCapabilities.length > 0
      || addedDomains.length > 0
      || addedAssetDomains.length > 0
      || addedUrlMatchPatterns.length > 0
      || authChanged
      || kindChanged,
  };
}
