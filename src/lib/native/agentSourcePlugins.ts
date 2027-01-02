import type {
  KnowledgeProviderContribution,
  KnowledgeQuery,
  KnowledgeSnippet,
  KnowledgeSnippetKind,
} from '../../core/plugins/hostSlots';
import {
  isFeaturePluginManifest,
  MAX_EXTERNAL_KNOWLEDGE_ITEMS,
  normalizeExternalKnowledgeResult,
  normalizeSourceError,
  resolvePluginDisplayName,
  type DeclarativeCardRequest,
  type DeclarativeCardResult,
  type DictionaryLookupResult,
  type ExternalKnowledgeItem,
  type ExternalKnowledgeItemKind,
  type ExternalKnowledgeSearchRequest,
  type PluginAiHints,
  type SourceBookItem,
  type SourceErrorCode,
} from '../../core/plugins/sourceProtocol';
import type { BookMeta } from '../../types/book';
import { getLocale } from '../i18n';
import { bookFileType } from '../parsers/bookFormats';
import {
  formatNotesAsMarkdown,
  getAnnotationsForBook,
  getBookmarksForBook,
} from '../storage/db';
import { isTauriApp, type NativeBookSource } from './tauriBridge';

export type AgentSourcePluginCapability =
  | 'book-search'
  | 'book-download'
  | 'dictionary-lookup'
  | 'export-target'
  | 'declarative-ui'
  | 'knowledge-source';

export interface AgentSourcePluginInfo {
  id: string;
  name: string;
  hasBookSearch: boolean;
  hasBookDownload: boolean;
  hasDictionaryLookup: boolean;
  hasExportTarget: boolean;
  hasDeclarativeUi?: boolean;
  hasKnowledgeSource?: boolean;
  supportsAuth: boolean;
  domains: string[];
  aiHints?: PluginAiHints;
}

export interface AgentSourceBookHit {
  externalId: string;
  title: string;
  author?: string;
  ext?: string;
  sizeText?: string;
  coverUrl?: string;
  raw?: unknown;
}

export interface AgentSourceBookSearchResult {
  pluginId: string;
  pluginName: string;
  items: AgentSourceBookHit[];
  hasNext: boolean;
  totalPages?: number;
  site?: string;
}

export interface AgentBookImportMeta {
  title?: string;
  author?: string;
  coverDataUrl?: string;
}

export type AgentBookImportHandler = (
  source: File | NativeBookSource,
  meta?: AgentBookImportMeta,
) => Promise<void>;

export type AgentWebArticleImportHandler = (
  url: string,
  meta?: { title?: string; author?: string },
  signal?: AbortSignal,
) => Promise<{ title: string; author?: string; charCount?: number }>;

export type AgentSourceBookDownloadResult =
  | {
      ok: true;
      fileName: string;
      title: string;
      author?: string;
    }
  | {
      ok: false;
      errorCode:
        | SourceErrorCode
        | 'import_busy'
        | 'unsupported_format'
        | 'too_large'
        | 'plugin_tripped'
        | 'unknown';
      message: string;
    };

export interface AgentSourcePluginExportResult {
  ok: boolean;
  errorCode?: string;
  message?: string;
  url?: string;
}

export interface AgentSourcePluginBridge {
  listEnabledPlugins: () => Promise<AgentSourcePluginInfo[]>;
  searchBooks: (params: {
    pluginId: string;
    query: string;
    page?: number;
  }) => Promise<AgentSourceBookSearchResult>;
  downloadAndImportBook: (params: {
    pluginId: string;
    item: AgentSourceBookHit;
    site?: string;
    onImportBook: AgentBookImportHandler;
    signal?: AbortSignal;
  }) => Promise<AgentSourceBookDownloadResult>;
  lookupDictionary: (params: {
    pluginId: string;
    term: string;
    sourceLanguage?: string;
    targetLanguage?: string;
  }) => Promise<DictionaryLookupResult | null>;
  exportBookNotes: (params: {
    pluginId: string;
    book: BookMeta;
  }) => Promise<AgentSourcePluginExportResult>;
  listKnowledgeSourcePlugins?: () => Promise<AgentSourcePluginInfo[]>;
  searchExternalKnowledge?: (
    pluginId: string,
    request: ExternalKnowledgeSearchRequest,
  ) => Promise<{ items: ExternalKnowledgeItem[] }>;
  listDeclarativeUiPlugins?: () => Promise<AgentSourcePluginInfo[]>;
  renderDeclarativeCard?: (
    pluginId: string,
    request: DeclarativeCardRequest,
  ) => Promise<DeclarativeCardResult>;
}

const EXTERNAL_PLUGINS_SUPPORTED = import.meta.env?.MODE !== 'app-store';
const MAX_CACHED_BOOK_HITS = 120;
const RECENT_BATCH_TTL_MS = 20 * 60 * 1000;

interface CachedSourceBookEntry {
  pluginId: string;
  pluginName: string;
  site?: string;
  item: AgentSourceBookHit;
}

export interface RecentSourceBookSearchBatch {
  pluginId: string;
  pluginName: string;
  query: string;
  site?: string;
  items: AgentSourceBookHit[];
  timestamp: number;
}

const recentSourceBookHits = new Map<string, CachedSourceBookEntry>();
let lastSourceBookSearchBatch: RecentSourceBookSearchBatch | null = null;

function bookHitCacheKey(pluginId: string, externalId: string): string {
  return `${pluginId.trim().toLowerCase()}::${externalId.trim()}`;
}

/**
 * Remembers book candidates returned by `search_book_source` across turns in the
 * current app session so a follow-up message like "下载第 1 本" can resolve the
 * exact `SourceBookItem` (including `raw`, `coverUrl`, and mirror `site`).
 */
export function rememberSourceBookHits(
  pluginId: string,
  pluginName: string,
  items: readonly AgentSourceBookHit[],
  site?: string,
  query = '',
): void {
  const validItems: AgentSourceBookHit[] = [];
  for (const item of items) {
    if (!item?.externalId) continue;
    validItems.push(item);
    const key = bookHitCacheKey(pluginId, item.externalId);
    if (recentSourceBookHits.has(key)) {
      recentSourceBookHits.delete(key);
    }
    recentSourceBookHits.set(key, { pluginId, pluginName, site, item });
    if (recentSourceBookHits.size > MAX_CACHED_BOOK_HITS) {
      const oldest = recentSourceBookHits.keys().next().value;
      if (oldest !== undefined) recentSourceBookHits.delete(oldest);
    }
  }
  if (validItems.length > 0) {
    lastSourceBookSearchBatch = {
      pluginId,
      pluginName,
      query,
      site,
      items: validItems.slice(0, 10),
      timestamp: Date.now(),
    };
  }
}

export function getRecentSourceBookSearchBatch(): RecentSourceBookSearchBatch | null {
  if (!lastSourceBookSearchBatch) return null;
  if (Date.now() - lastSourceBookSearchBatch.timestamp > RECENT_BATCH_TTL_MS) {
    lastSourceBookSearchBatch = null;
    return null;
  }
  return lastSourceBookSearchBatch;
}

export function getRememberedSourceBookHit(
  pluginId: string,
  externalId: string,
): CachedSourceBookEntry | undefined {
  return recentSourceBookHits.get(bookHitCacheKey(pluginId, externalId));
}

export function clearRememberedSourceBookHits(): void {
  recentSourceBookHits.clear();
  lastSourceBookSearchBatch = null;
}

export function guessSourceBookFileName(item: Pick<AgentSourceBookHit, 'title' | 'ext'>): string {
  const cleanExt = (item.ext || 'epub').replace(/^\.+/, '').trim().toLowerCase() || 'epub';
  const cleanTitle = (item.title || 'book').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim() || 'book';
  return `${cleanTitle}.${cleanExt}`;
}

export function isSourceBookFormatSupported(item: Pick<AgentSourceBookHit, 'title' | 'ext'>): boolean {
  if (!item.ext?.trim()) return true;
  return Boolean(bookFileType(guessSourceBookFileName(item)));
}

function hasCapability(
  plugin: AgentSourcePluginInfo,
  capability: AgentSourcePluginCapability,
): boolean {
  switch (capability) {
    case 'book-search':
      return plugin.hasBookSearch;
    case 'book-download':
      return plugin.hasBookDownload;
    case 'dictionary-lookup':
      return plugin.hasDictionaryLookup;
    case 'export-target':
      return plugin.hasExportTarget;
    case 'declarative-ui':
      return Boolean(plugin.hasDeclarativeUi);
    case 'knowledge-source':
      return Boolean(plugin.hasKnowledgeSource);
  }
}

export function resolveAgentSourcePlugin(
  plugins: readonly AgentSourcePluginInfo[],
  pluginIdOrName: string | undefined,
  capability: AgentSourcePluginCapability,
):
  | { ok: true; plugin: AgentSourcePluginInfo }
  | { ok: false; reason: 'none' | 'not_found' | 'ambiguous'; candidates: AgentSourcePluginInfo[] } {
  const candidates = plugins.filter((plugin) => hasCapability(plugin, capability));
  if (candidates.length === 0) {
    return { ok: false, reason: 'none', candidates: [] };
  }
  const needle = pluginIdOrName?.trim().toLowerCase() ?? '';
  if (!needle) {
    if (candidates.length === 1) {
      return { ok: true, plugin: candidates[0]! };
    }
    return { ok: false, reason: 'ambiguous', candidates };
  }

  const exact = candidates.find(
    (plugin) =>
      plugin.id.toLowerCase() === needle
      || plugin.name.toLowerCase() === needle
      || plugin.id.toLowerCase().replace(/^plip\./, '') === needle,
  );
  if (exact) return { ok: true, plugin: exact };

  const partial = candidates.filter(
    (plugin) =>
      plugin.id.toLowerCase().includes(needle)
      || plugin.name.toLowerCase().includes(needle),
  );
  if (partial.length === 1) {
    return { ok: true, plugin: partial[0]! };
  }
  return {
    ok: false,
    reason: partial.length > 1 ? 'ambiguous' : 'not_found',
    candidates: partial.length > 1 ? partial : candidates,
  };
}

function loadSavedPluginSite(pluginId: string, domains: readonly string[]): string | undefined {
  const concrete = domains.filter((domain) => !domain.includes('*'));
  if (concrete.length === 0) return undefined;
  try {
    const saved = window.localStorage.getItem(`plip.plugin.site.v1:${pluginId}`);
    if (saved && concrete.includes(saved)) return saved;
  } catch {
    // Ignore storage access errors.
  }
  return concrete[0];
}

function describeSourceError(code: SourceErrorCode | 'plugin_tripped' | 'too_large'): string {
  switch (code) {
    case 'auth_required':
      return '该插件需要先登录账号，请先在左侧插件页面完成登录后重试。';
    case 'quota':
      return '该插件今日下载额度已用完，请待额度恢复后再试。';
    case 'rate_limited':
      return '书源请求过于频繁，请稍后再试。';
    case 'file_unavailable':
      return '该版本暂时无法下载，建议改选其他版本或格式。';
    case 'timeout':
      return '插件请求超时，请稍后重试。';
    case 'network':
      return '连接插件书源失败，请检查网络或切换镜像站点。';
    case 'invalid_response':
      return '插件返回了无法识别的数据，请稍后重试。';
    case 'plugin_tripped':
      return '该插件近期连续异常已暂停，请在插件页面点击重新连接后再试。';
    case 'too_large':
      return '该电子书超过单次下载大小上限（256 MB），无法自动导入。';
    default:
      return '插件书源暂时无法连接，请稍后重试。';
  }
}

export function createDefaultAgentSourcePluginBridge(): AgentSourcePluginBridge {
  async function listEnabledSourcePluginsByFilter(
    predicate: (info: AgentSourcePluginInfo) => boolean,
  ): Promise<AgentSourcePluginInfo[]> {
    if (!EXTERNAL_PLUGINS_SUPPORTED || typeof window === 'undefined') return [];
    try {
      const { getNativePluginRuntime } = await import('./pluginHost');
      const runtime = getNativePluginRuntime();
      if (runtime.getInstalled().length === 0) {
        await runtime.refresh().catch(() => {});
      }
      const locale = getLocale();
      const enabled = runtime.getEnabled();
      const out: AgentSourcePluginInfo[] = [];
      for (const record of enabled) {
        const { manifest } = record;
        if (isFeaturePluginManifest(manifest)) continue;
        const info: AgentSourcePluginInfo = {
          id: manifest.id,
          name: resolvePluginDisplayName(manifest, locale),
          hasBookSearch: manifest.capabilities.includes('book-search'),
          hasBookDownload: manifest.capabilities.includes('book-download'),
          hasDictionaryLookup: manifest.capabilities.includes('dictionary-lookup'),
          hasExportTarget: manifest.capabilities.includes('export-target'),
          hasDeclarativeUi: manifest.capabilities.includes('declarative-ui'),
          hasKnowledgeSource: manifest.capabilities.includes('knowledge-source'),
          supportsAuth: Boolean(manifest.auth && manifest.auth.type !== 'none'),
          domains: [...manifest.domains],
          ...(manifest.aiHints ? { aiHints: manifest.aiHints } : {}),
        };
        if (predicate(info)) {
          out.push(info);
        }
      }
      return out.sort((a, b) => a.id.localeCompare(b.id));
    } catch {
      return [];
    }
  }

  return {
    async listEnabledPlugins(): Promise<AgentSourcePluginInfo[]> {
      return listEnabledSourcePluginsByFilter(
        (info) =>
          info.hasBookSearch
          || info.hasBookDownload
          || info.hasDictionaryLookup
          || info.hasExportTarget,
      );
    },

    async listKnowledgeSourcePlugins(): Promise<AgentSourcePluginInfo[]> {
      return listEnabledSourcePluginsByFilter((info) => Boolean(info.hasKnowledgeSource));
    },

    async searchExternalKnowledge(
      pluginId: string,
      request: ExternalKnowledgeSearchRequest,
    ): Promise<{ items: ExternalKnowledgeItem[] }> {
      if (!EXTERNAL_PLUGINS_SUPPORTED || typeof window === 'undefined') {
        return { items: [] };
      }
      const { getNativePluginRuntime } = await import('./pluginHost');
      const runtime = getNativePluginRuntime();
      if (runtime.getInstalled().length === 0) {
        await runtime.refresh().catch(() => {});
      }
      return runtime.getKnowledgeSourceAdapter(pluginId).searchKnowledge(request);
    },

    async listDeclarativeUiPlugins(): Promise<AgentSourcePluginInfo[]> {
      return listEnabledSourcePluginsByFilter((info) => Boolean(info.hasDeclarativeUi));
    },

    async renderDeclarativeCard(
      pluginId: string,
      request: DeclarativeCardRequest,
    ): Promise<DeclarativeCardResult> {
      if (!EXTERNAL_PLUGINS_SUPPORTED || typeof window === 'undefined') {
        throw new Error('unavailable');
      }
      const { getNativePluginRuntime } = await import('./pluginHost');
      const runtime = getNativePluginRuntime();
      if (runtime.getInstalled().length === 0) {
        await runtime.refresh().catch(() => {});
      }
      return runtime.getDeclarativeUiAdapter(pluginId).renderCard(request);
    },

    async searchBooks({ pluginId, query, page = 1 }): Promise<AgentSourceBookSearchResult> {
      if (!EXTERNAL_PLUGINS_SUPPORTED || typeof window === 'undefined') {
        throw new Error('当前版本不支持外部源插件。');
      }
      const { getNativePluginRuntime } = await import('./pluginHost');
      const runtime = getNativePluginRuntime();
      if (runtime.getInstalled().length === 0) {
        await runtime.refresh().catch(() => {});
      }
      const record = runtime.getEnabled().find((r) => r.manifest.id === pluginId);
      if (!record) {
        throw new Error(`未找到已启用的书源插件：${pluginId}`);
      }
      const pluginName = resolvePluginDisplayName(record.manifest, getLocale());
      const site = loadSavedPluginSite(pluginId, record.manifest.domains);
      try {
        const res = await runtime.searchBooks(pluginId, {
          query: query.trim(),
          page: Math.max(1, Math.trunc(page)),
          ...(site ? { site } : {}),
        });
        const items: AgentSourceBookHit[] = Array.isArray(res?.items) ? res.items : [];
        return {
          pluginId,
          pluginName,
          items,
          hasNext: Boolean(res?.hasNext),
          totalPages: typeof res?.totalPages === 'number' ? res.totalPages : undefined,
          site: res?.site || site,
        };
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        if (raw === 'plugin_tripped') {
          throw new Error(describeSourceError('plugin_tripped'));
        }
        throw new Error(describeSourceError(normalizeSourceError(err)));
      }
    },

    async downloadAndImportBook({
      pluginId,
      item,
      site,
      onImportBook,
      signal,
    }): Promise<AgentSourceBookDownloadResult> {
      if (!EXTERNAL_PLUGINS_SUPPORTED || typeof window === 'undefined') {
        return { ok: false, errorCode: 'unavailable', message: '当前版本不支持外部源插件。' };
      }
      signal?.throwIfAborted();
      if (!isSourceBookFormatSupported(item)) {
        return {
          ok: false,
          errorCode: 'unsupported_format',
          message: `Plip 暂不支持导入 .${item.ext?.replace(/^\.+/, '')} 格式，请选择 EPUB、PDF、TXT、MOBI 或 AZW3 等受支持格式。`,
        };
      }

      const {
        cancelPluginDownload,
        cleanupPluginDownload,
        createPluginDownloadId,
        downloadPluginFile,
        downloadPluginFileToTemp,
        fetchPluginAsset,
        getNativePluginRuntime,
        readPluginDownloadedFile,
      } = await import('./pluginHost');
      const runtime = getNativePluginRuntime();
      const record = runtime.getEnabled().find((r) => r.manifest.id === pluginId);
      if (!record || !record.manifest.capabilities.includes('book-download')) {
        return { ok: false, errorCode: 'unavailable', message: `插件 ${pluginId} 未启用或不支持下载。` };
      }
      const effectiveSite = site || loadSavedPluginSite(pluginId, record.manifest.domains);
      let stagedDownloadId: string | null = null;
      let activeDownloadId: string | null = null;
      const onAbort = () => {
        if (activeDownloadId) {
          void cancelPluginDownload(activeDownloadId).catch(() => {});
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const resolved = await runtime.resolveBookDownload(pluginId, {
          externalId: item.externalId,
          item: item as SourceBookItem,
          ...(effectiveSite ? { site: effectiveSite } : {}),
        });
        signal?.throwIfAborted();
        if (!resolved.ok) {
          return {
            ok: false,
            errorCode: resolved.errorCode,
            message: describeSourceError(resolved.errorCode),
          };
        }

        const fileName = resolved.fileName || guessSourceBookFileName(item);
        if (!bookFileType(fileName)) {
          return {
            ok: false,
            errorCode: 'unsupported_format',
            message: `下载文件「${fileName}」的格式暂不支持导入书架，请改选 EPUB 或 PDF 版本。`,
          };
        }

        const coverPromise = item.coverUrl
          ? fetchPluginAsset(pluginId, item.coverUrl).catch(() => undefined)
          : Promise.resolve(undefined);

        if (isTauriApp()) {
          const downloadId = createPluginDownloadId();
          activeDownloadId = downloadId;
          const [staged, fetchedCover] = await Promise.all([
            downloadPluginFileToTemp(pluginId, resolved.url, fileName, {
              headers: resolved.headers,
              downloadId,
            }),
            coverPromise,
          ]);
          activeDownloadId = null;
          stagedDownloadId = staged.downloadId;
          signal?.throwIfAborted();

          const nativeSource: NativeBookSource = {
            name: fileName,
            nativePath: staged.path,
            read: async () => {
              const bytes = await readPluginDownloadedFile(staged.downloadId);
              const copy = new Uint8Array(bytes.byteLength);
              copy.set(bytes);
              return new File([copy], fileName);
            },
          };
          await onImportBook(nativeSource, {
            title: item.title,
            author: item.author,
            coverDataUrl: fetchedCover,
          });
          return {
            ok: true,
            fileName,
            title: item.title || fileName,
            author: item.author,
          };
        }

        const [bytes, fetchedCover] = await Promise.all([
          downloadPluginFile(pluginId, resolved.url, resolved.headers),
          coverPromise,
        ]);
        signal?.throwIfAborted();
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const file = new File([copy], fileName);
        await onImportBook(file, {
          title: item.title,
          author: item.author,
          coverDataUrl: fetchedCover,
        });
        return {
          ok: true,
          fileName,
          title: item.title || fileName,
          author: item.author,
        };
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        const raw = err instanceof Error ? err.message : String(err);
        if (raw === 'plugin_tripped') {
          return { ok: false, errorCode: 'plugin_tripped', message: describeSourceError('plugin_tripped') };
        }
        if (raw === 'too_large') {
          return { ok: false, errorCode: 'too_large', message: describeSourceError('too_large') };
        }
        if (/当前导入|import.*busy/i.test(raw)) {
          return { ok: false, errorCode: 'import_busy', message: '书架正在导入另一本书，请稍候片刻再试。' };
        }
        if (/Calibre|LibreOffice|电脑版应用|暂不支持/i.test(raw)) {
          return { ok: false, errorCode: 'unsupported_format', message: raw };
        }
        const normalized = normalizeSourceError(err);
        return {
          ok: false,
          errorCode: normalized,
          message: raw && raw.length <= 120 && !/^[a-z_]+$/.test(raw) ? raw : describeSourceError(normalized),
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
        if (stagedDownloadId) {
          void cleanupPluginDownload(stagedDownloadId).catch(() => {});
        }
      }
    },

    async lookupDictionary({
      pluginId,
      term,
      sourceLanguage = 'auto',
      targetLanguage = 'zh-CN',
    }): Promise<DictionaryLookupResult | null> {
      if (!EXTERNAL_PLUGINS_SUPPORTED || typeof window === 'undefined') return null;
      const { getNativePluginRuntime } = await import('./pluginHost');
      const runtime = getNativePluginRuntime();
      return runtime.lookupDictionary(pluginId, {
        term: term.trim(),
        sourceLanguage,
        targetLanguage,
      });
    },

    async exportBookNotes({ pluginId, book }): Promise<AgentSourcePluginExportResult> {
      if (!EXTERNAL_PLUGINS_SUPPORTED || typeof window === 'undefined') {
        return { ok: false, errorCode: 'unavailable', message: '当前版本不支持外部源插件。' };
      }
      if (book.isPrivate) {
        return { ok: false, errorCode: 'unavailable', message: '私密书籍不支持导出到外部插件。' };
      }
      const [{ getNativePluginRuntime }, annos, bms] = await Promise.all([
        import('./pluginHost'),
        getAnnotationsForBook(book.id),
        getBookmarksForBook(book.id),
      ]);
      const markdown = formatNotesAsMarkdown(book, annos, bms);
      return getNativePluginRuntime().exportNotes(pluginId, {
        book: {
          id: book.id,
          title: book.title,
          ...(book.author ? { author: book.author } : {}),
          ...(book.format ? { format: book.format } : {}),
        },
        annotations: annos.map((anno) => ({
          id: anno.id,
          quote: anno.quote,
          ...(anno.chapterTitle ? { chapterTitle: anno.chapterTitle } : {}),
          color: anno.color,
          thoughts: anno.thoughts.map((thought) => ({
            id: thought.id,
            content: thought.content,
            ...(thought.isAi ? { isAi: true } : {}),
            createdAt: thought.createdAt,
          })),
          createdAt: anno.createdAt,
          updatedAt: anno.updatedAt,
        })),
        bookmarks: bms.map((bm) => ({
          id: bm.id,
          ...(bm.chapterTitle ? { chapterTitle: bm.chapterTitle } : {}),
          ...(bm.excerpt ? { excerpt: bm.excerpt } : {}),
          createdAt: bm.createdAt,
        })),
        markdown,
      });
    },
  };
}

export interface ExternalKnowledgeProviderOptions {
  /** Per-plugin search timeout in ms (bounded to 10..15000, default 10000ms). */
  timeoutMs?: number;
  /** Locale forwarded to external knowledge plugins (defaults to host `getLocale()`). */
  locale?: string;
  /** Starting sort order for generated contributions (defaults to 200). */
  baseOrder?: number;
}

const DEFAULT_EXTERNAL_KNOWLEDGE_TIMEOUT_MS = 10_000;
const MIN_EXTERNAL_KNOWLEDGE_TIMEOUT_MS = 10;
const MAX_EXTERNAL_KNOWLEDGE_TIMEOUT_MS = 15_000;
const DEFAULT_EXTERNAL_KNOWLEDGE_LIMIT = 10;
const DEFAULT_EXTERNAL_KNOWLEDGE_BASE_ORDER = 200;

function mapExternalKnowledgeKind(kind?: ExternalKnowledgeItemKind): KnowledgeSnippetKind {
  switch (kind) {
    case 'note':
    case 'highlight':
      return 'note';
    case 'glossary':
      return 'glossary';
    case 'summary':
      return 'study';
    default:
      return 'custom';
  }
}

function resolveSafeHostLocale(explicitLocale?: string): string {
  if (typeof explicitLocale === 'string' && explicitLocale.trim()) {
    return explicitLocale.trim();
  }
  try {
    return getLocale();
  } catch {
    return 'en';
  }
}

function raceWithBoundedTimeout<T>(
  task: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false }> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (outcome: { ok: true; value: T } | { ok: false }) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(outcome);
    };

    const onAbort = () => finish({ ok: false });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => finish({ ok: false }), timeoutMs);
    const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
    if (typeof maybeUnref === 'function') {
      maybeUnref.call(timer);
    }

    Promise.resolve()
      .then(task)
      .then(
        (value) => finish({ ok: true, value }),
        () => finish({ ok: false }),
      );
  });
}

/**
 * Converts enabled `'knowledge-source'` `.plipx` plugins into `KnowledgeProviderContribution[]`
 * with strict `'public-only'` privacy, bounded per-plugin timeout, host-boundary sanitization,
 * and safe error isolation so a failing or slow third-party plugin never breaks AI queries.
 */
export async function createExternalKnowledgeProviders(
  bridge: Pick<AgentSourcePluginBridge, 'listKnowledgeSourcePlugins' | 'searchExternalKnowledge'>,
  options?: ExternalKnowledgeProviderOptions,
): Promise<KnowledgeProviderContribution[]> {
  if (!EXTERNAL_PLUGINS_SUPPORTED) return [];
  if (!bridge?.listKnowledgeSourcePlugins || !bridge?.searchExternalKnowledge) {
    return [];
  }

  let plugins: AgentSourcePluginInfo[];
  try {
    const listed = await bridge.listKnowledgeSourcePlugins();
    plugins = Array.isArray(listed) ? listed : [];
  } catch {
    return [];
  }

  const rawTimeout = options?.timeoutMs;
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
    ? Math.min(
        MAX_EXTERNAL_KNOWLEDGE_TIMEOUT_MS,
        Math.max(MIN_EXTERNAL_KNOWLEDGE_TIMEOUT_MS, Math.floor(rawTimeout)),
      )
    : DEFAULT_EXTERNAL_KNOWLEDGE_TIMEOUT_MS;
  const baseOrder = typeof options?.baseOrder === 'number' && Number.isFinite(options.baseOrder)
    ? Math.floor(options.baseOrder)
    : DEFAULT_EXTERNAL_KNOWLEDGE_BASE_ORDER;
  const locale = resolveSafeHostLocale(options?.locale);
  const searchExternalKnowledge = bridge.searchExternalKnowledge;

  const contributions: KnowledgeProviderContribution[] = [];
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.id !== 'string' || !plugin.id.trim()) continue;
    if (plugin.hasKnowledgeSource === false) continue;

    const pluginId = plugin.id.trim();
    const providerId = `external-knowledge:${pluginId}`;
    const label = typeof plugin.name === 'string' && plugin.name.trim() ? plugin.name.trim() : pluginId;
    const order = baseOrder + contributions.length;

    contributions.push({
      id: providerId,
      pluginId,
      label,
      order,
      privacy: 'public-only',
      async search(knowledgeQuery: KnowledgeQuery): Promise<ReadonlyArray<KnowledgeSnippet>> {
        if (!knowledgeQuery || knowledgeQuery.isPrivateContext || knowledgeQuery.signal?.aborted) {
          return [];
        }
        const queryText = typeof knowledgeQuery.query === 'string' ? knowledgeQuery.query.trim() : '';
        if (!queryText) return [];

        const rawLimit = knowledgeQuery.limit;
        if (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit <= 0) {
          return [];
        }
        const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
          ? Math.min(MAX_EXTERNAL_KNOWLEDGE_ITEMS, Math.max(1, Math.floor(rawLimit)))
          : DEFAULT_EXTERNAL_KNOWLEDGE_LIMIT;

        const outcome = await raceWithBoundedTimeout(
          () =>
            searchExternalKnowledge(pluginId, {
              query: queryText,
              limit,
              locale,
            }),
          timeoutMs,
          knowledgeQuery.signal,
        );

        if (!outcome.ok || knowledgeQuery.signal?.aborted) {
          return [];
        }

        try {
          const normalized = normalizeExternalKnowledgeResult(outcome.value, limit);
          return normalized.items.map((item, idx): KnowledgeSnippet => {
            const metadata: Record<string, string | number | boolean> = {
              sourcePluginId: pluginId,
            };
            if (item.url) metadata.url = item.url;
            if (item.kind) metadata.sourceKind = item.kind;
            return {
              id: `${providerId}:${idx}`,
              providerId,
              kind: mapExternalKnowledgeKind(item.kind),
              title: item.title,
              content: item.content,
              ...(item.bookTitle ? { bookTitle: item.bookTitle } : {}),
              ...(item.chapterTitle ? { chapterTitle: item.chapterTitle } : {}),
              ...(typeof item.score === 'number' ? { score: item.score } : {}),
              metadata,
            };
          });
        } catch {
          return [];
        }
      },
    });
  }

  return contributions;
}
