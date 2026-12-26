import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translate, useLocale, type Message } from '../../lib/i18n';
import {
  normalizeSourceError,
  resolvePluginDisplayName,
  type SourceBookItem,
  type SourceErrorCode,
} from '../../core/plugins/sourceProtocol';
import {
  cancelPluginDownload,
  cleanupPluginDownload,
  clearPluginAuthCookies,
  clearPluginSession,
  createPluginDownloadId,
  downloadPluginFile,
  downloadPluginFileToTemp,
  fetchPluginAsset,
  getNativePluginRuntime,
  readPluginDownloadedFile,
  savePluginDownloadedFile,
  type InstalledPluginInfo,
  type PluginDownloadProgress,
} from '../../lib/native/pluginHost';
import { save } from '@tauri-apps/plugin-dialog';
import { bookImportProblem, type BookConversionSupport } from '../../lib/native/bookConversion';
import { isIosDevice } from '../../lib/iosKeyboard';
import { isTauriApp, type NativeBookSource } from '../../lib/native/tauriBridge';
import type { BookMeta } from '../../types/book';
import { useListTransition } from '../../hooks/useListTransition';
import { MotionPresence } from '../common/MotionPresence';
import { SelectMenu } from '../common/SelectMenu';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Loader2,
  RotateCcw,
  Sparkles,
  User,
} from '../icons/IconfontIcons';
import { PluginAuthDrawer } from '../profile/PluginAuthDrawer';
import type { ExternalBookImportMeta } from '../profile/ExternalBookSourceDrawer';
import { LibrarySearchBar } from './LibrarySearchBar';

const SOURCE_ERROR_MESSAGES: Record<SourceErrorCode, Message> = {
  network: '连接书库失败，请检查网络后重试。',
  timeout: '书库响应超时，请重试。',
  rate_limited: '书库请求过于频繁，请稍后再试。',
  auth_required: '该书源需要登录后才能下载。',
  quota: '今天的下载额度已用完，请在额度恢复后再试。',
  unavailable: '书库暂时无法连接，请稍后重试。',
  invalid_response: '书库返回了无法识别的数据，请稍后重试。',
  file_unavailable: '这个版本暂时无法下载，可以选择其他版本。',
};

const DISCOVERY_TOPICS: Message[] = [
  '三体',
  '人类简史',
  '黄帝内经',
  '设计心理学',
  '经济学原理',
  '认知心理学',
  '深度学习',
  '红楼梦',
];

type FormatFilter = 'all' | 'shelf' | 'epub' | 'pdf';

const FORMAT_COVER_COLORS: Record<string, string> = {
  epub: 'from-[#1b88ee] to-[#1268c4]',
  pdf: 'from-[#e05252] to-[#b93232]',
  txt: 'from-[#1b9e6c] to-[#137952]',
  md: 'from-[#1b9e6c] to-[#137952]',
  markdown: 'from-[#1b9e6c] to-[#137952]',
  mobi: 'from-[#d97706] to-[#b45309]',
  azw3: 'from-[#d97706] to-[#b45309]',
};

function historyKey(pluginId: string): string {
  return `plip.plugin.book-history.v1:${pluginId}`;
}

function siteKey(pluginId: string): string {
  return `plip.plugin.site.v1:${pluginId}`;
}

function loadSavedSite(pluginId: string, sites: readonly string[]): string {
  if (sites.length === 0) return '';
  try {
    const saved = window.localStorage.getItem(siteKey(pluginId));
    if (saved && sites.includes(saved)) return saved;
  } catch {
    // Ignore storage errors.
  }
  return sites[0]!;
}

function saveSelectedSite(pluginId: string, site: string): void {
  try {
    window.localStorage.setItem(siteKey(pluginId), site);
  } catch {
    // Ignore storage quota errors.
  }
}

function loadSearchHistory(pluginId: string): string[] {
  try {
    const raw = window.localStorage.getItem(historyKey(pluginId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

function saveSearchHistory(pluginId: string, items: string[]): void {
  try {
    window.localStorage.setItem(historyKey(pluginId), JSON.stringify(items.slice(0, 8)));
  } catch {
    // Ignore storage quota errors.
  }
}

function formatSourceError(error: unknown): string {
  const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (raw === 'plugin_tripped') return translate('暂时连接异常，请点击下方重新连接后再试。');
  if (raw === 'too_large') return translate('这本书超过了当前单次下载上限（256 MB）。');
  return translate(SOURCE_ERROR_MESSAGES[normalizeSourceError(error)]);
}

function formatDownloadedSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatDownloadLabel(progress: PluginDownloadProgress | null): string {
  if (progress?.percent !== undefined) {
    return translate('下载中 {percent}%', { percent: progress.percent });
  }
  if (progress && progress.downloadedBytes > 0) {
    return translate('已下载 {size}', { size: formatDownloadedSize(progress.downloadedBytes) });
  }
  return translate('下载中…');
}

function guessFileName(item: SourceBookItem): string {
  const ext = (item.ext || 'epub').replace(/^\.+/, '').toLowerCase() || 'epub';
  return `${item.title || 'book'}.${ext}`;
}

function buildPageWindow(currentPage: number, totalPages: number, hasMore: boolean): number[] {
  const pages = new Set<number>([1, currentPage]);
  for (let offset = -1; offset <= 1; offset += 1) {
    const candidate = currentPage + offset;
    if (candidate >= 1 && candidate <= totalPages) pages.add(candidate);
  }
  if (totalPages > 1) pages.add(totalPages);
  if (hasMore && totalPages <= currentPage) pages.add(currentPage + 1);
  return [...pages].sort((a, b) => a - b);
}

function SearchBookCover({ item, coverDataUrl }: { item: SourceBookItem; coverDataUrl?: string }) {
  const format = (item.ext?.trim() || 'BOOK').toUpperCase();
  const background = coverDataUrl
    ? 'bg-[var(--plip-surface-muted)]'
    : `bg-gradient-to-br ${FORMAT_COVER_COLORS[format.toLowerCase()] ?? 'from-[#64748b] to-[#475569]'}`;
  return (
    <div
      aria-hidden="true"
      className={`relative mt-0.5 flex h-[62px] w-[44px] shrink-0 items-center justify-center overflow-hidden rounded-none text-white shadow-sm ${background}`}
    >
      {coverDataUrl ? (
        <img src={coverDataUrl} alt="" loading="lazy" decoding="async" className="h-full w-full object-contain" />
      ) : (
        <span className="text-[9.5px] font-bold tracking-wider">{format}</span>
      )}
    </div>
  );
}

export interface ExternalBookSourcePageProps {
  plugin: InstalledPluginInfo;
  books?: BookMeta[];
  initialQuery?: string;
  initialQueryTick?: number;
  importSupport?: BookConversionSupport;
  onImportBook?: (source: File | NativeBookSource, meta?: ExternalBookImportMeta) => Promise<void>;
}

function normalizeBookKey(title?: string, author?: string): string {
  const cleanTitle = (title ?? '').trim().toLowerCase();
  const cleanAuthor = (author ?? '').trim().toLowerCase();
  return `${cleanTitle}|${cleanAuthor}`;
}

/**
 * Full-screen independent workspace page for any installed `.plipx` book-search plugin
 * (such as `plip.zlib`), matching the native Bookshelf / Zlib search experience.
 */
export const ExternalBookSourcePage = memo(function ExternalBookSourcePage({
  plugin,
  books = [],
  initialQuery = '',
  initialQueryTick = 0,
  importSupport,
  onImportBook,
}: ExternalBookSourcePageProps) {
  const locale = useLocale();
  const { manifest } = plugin;
  const displayName = resolvePluginDisplayName(manifest, locale);
  const canDownload = Boolean(onImportBook && manifest.capabilities.includes('book-download'));
  const supportsAuth = Boolean(manifest.auth && manifest.auth.type !== 'none');
  const availableSites = useMemo(
    () => manifest.domains.filter((domain) => !domain.includes('*')),
    [manifest.domains],
  );
  const [selectedSite, setSelectedSite] = useState<string>(() =>
    loadSavedSite(manifest.id, availableSites),
  );
  const selectedSiteRef = useRef(selectedSite);
  selectedSiteRef.current = selectedSite;

  useEffect(() => {
    const next = loadSavedSite(manifest.id, availableSites);
    setSelectedSite(next);
    selectedSiteRef.current = next;
  }, [availableSites, manifest.id]);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const [query, setQuery] = useState(initialQuery);
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [hasSearched, setHasSearched] = useState(false);
  const [formatFilter, setFormatFilter] = useState<FormatFilter>('all');
  const [history, setHistory] = useState<string[]>(() => loadSearchHistory(manifest.id));
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<SourceBookItem[]>([]);
  const [coversById, setCoversById] = useState<Record<string, string>>({});
  const [hasNext, setHasNext] = useState(false);
  const [totalPages, setTotalPages] = useState<number | undefined>(undefined);
  const [searching, setSearching] = useState(false);
  const [workingTask, setWorkingTask] = useState<{ id: string; mode: 'shelf' | 'file' } | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<PluginDownloadProgress | null>(null);
  const activeDownloadIdRef = useRef<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState('');
  const [authNeeded, setAuthNeeded] = useState(false);
  const [notice, setNotice] = useState('');
  const [authOpen, setAuthOpen] = useState(false);
  const [sessionState, setSessionState] = useState<{ signedIn: boolean; label?: string }>({ signedIn: false });
  const [tripped, setTripped] = useState(() => getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
  const resultsMotionRef = useListTransition<HTMLUListElement>(`${submittedQuery}|${page}|${formatFilter}`);

  const shelfBookKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const book of books) {
      keys.add(normalizeBookKey(book.title, book.author));
      if (book.title) keys.add(normalizeBookKey(book.title, ''));
    }
    return keys;
  }, [books]);

  const searchSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    const syncHealth = () => setTripped(runtime.getHealth(manifest.id) === 'tripped');
    syncHealth();
    return runtime.subscribe(syncHealth);
  }, [manifest.id]);

  const refreshSession = useCallback(async () => {
    if (!supportsAuth) return;
    try {
      const account = await getNativePluginRuntime().getPluginAccount(manifest.id);
      if (mountedRef.current) {
        setSessionState({
          signedIn: Boolean(account?.signedIn),
          label: account && 'label' in account ? account.label : undefined,
        });
      }
    } catch {
      if (mountedRef.current) setSessionState({ signedIn: false });
    }
  }, [manifest.id, supportsAuth]);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const runSearch = useCallback(async (targetQuery: string, targetPage: number, siteOverride?: string) => {
    const clean = targetQuery.trim();
    if (!clean) return;
    const activeSite = siteOverride ?? selectedSiteRef.current;
    const seq = ++searchSeqRef.current;
    setQuery(clean);
    setSubmittedQuery(clean);
    setSearching(true);
    setError('');
    setNotice('');
    setAuthNeeded(false);
    if (targetPage === 1) setFormatFilter('all');

    setHistory((prev) => {
      const next = [clean, ...prev.filter((term) => term !== clean)].slice(0, 8);
      saveSearchHistory(manifest.id, next);
      return next;
    });

    try {
      const result = await getNativePluginRuntime().searchBooks(manifest.id, {
        query: clean,
        page: targetPage,
        ...(activeSite ? { site: activeSite } : {}),
      });
      if (!mountedRef.current || searchSeqRef.current !== seq) return;
      if (result?.site && availableSites.includes(result.site) && result.site !== activeSite) {
        setSelectedSite(result.site);
        selectedSiteRef.current = result.site;
        saveSelectedSite(manifest.id, result.site);
      }
      const nextItems = Array.isArray(result?.items) ? result.items : [];
      setHasSearched(true);
      setItems(nextItems);
      setCoversById({});
      setPage(targetPage);
      setHasNext(Boolean(result?.hasNext));
      setTotalPages(typeof result?.totalPages === 'number' ? result.totalPages : undefined);
      listRef.current?.scrollTo({ top: 0, behavior: 'smooth' });

      const coverTargets = nextItems.filter((item) => Boolean(item.coverUrl)).slice(0, 18);
      void Promise.allSettled(
        coverTargets.map(async (item) => {
          const dataUrl = await fetchPluginAsset(manifest.id, item.coverUrl!);
          if (!mountedRef.current || searchSeqRef.current !== seq) return;
          setCoversById((prev) => (prev[item.externalId] === dataUrl ? prev : { ...prev, [item.externalId]: dataUrl }));
        }),
      );
    } catch (err) {
      if (!mountedRef.current || searchSeqRef.current !== seq) return;
      const code = normalizeSourceError(err);
      setAuthNeeded(code === 'auth_required');
      setError(formatSourceError(err));
    } finally {
      if (mountedRef.current && searchSeqRef.current === seq) {
        setSearching(false);
      }
    }
  }, [availableSites, manifest.id]);

  const handleSwitchSite = useCallback((nextSite: string) => {
    setSelectedSite(nextSite);
    selectedSiteRef.current = nextSite;
    saveSelectedSite(manifest.id, nextSite);
    setError('');
    void getNativePluginRuntime().setPluginSite(manifest.id, nextSite).catch(() => {});
    const pendingQuery = (submittedQuery || query).trim();
    if (pendingQuery) {
      void runSearch(pendingQuery, 1, nextSite);
    }
  }, [manifest.id, query, runSearch, submittedQuery]);

  useEffect(() => {
    const clean = initialQuery.trim();
    if (!clean) return;
    void runSearch(clean, 1);
  }, [initialQuery, initialQueryTick, runSearch]);

  const clearSearch = useCallback(() => {
    searchSeqRef.current += 1;
    setQuery('');
    setSubmittedQuery('');
    setHasSearched(false);
    setItems([]);
    setCoversById({});
    setPage(1);
    setHasNext(false);
    setTotalPages(undefined);
    setSearching(false);
    setError('');
    setAuthNeeded(false);
    setNotice('');
    setFormatFilter('all');
  }, []);

  useEffect(() => {
    return () => {
      if (activeDownloadIdRef.current) {
        void cancelPluginDownload(activeDownloadIdRef.current);
      }
    };
  }, []);

  const handleCancelActiveDownload = useCallback(() => {
    const id = activeDownloadIdRef.current;
    if (id) void cancelPluginDownload(id);
  }, []);

  const handleDownloadTask = async (item: SourceBookItem, mode: 'shelf' | 'file') => {
    if (workingTask !== null) return;
    if (mode === 'shelf' && (!canDownload || !onImportBook)) return;
    setWorkingTask({ id: item.externalId, mode });
    setDownloadProgress(null);
    setError('');
    setAuthNeeded(false);
    setNotice(mode === 'shelf' ? translate('下载中…') : translate('保存中…'));
    let stagedDownloadId: string | null = null;
    try {
      const resolved = await getNativePluginRuntime().resolveBookDownload(manifest.id, {
        externalId: item.externalId,
        item,
        ...(selectedSiteRef.current ? { site: selectedSiteRef.current } : {}),
      });
      if (!resolved.ok) {
        setAuthNeeded(resolved.errorCode === 'auth_required');
        setError(formatSourceError(resolved.errorCode));
        setNotice('');
        if (resolved.errorCode === 'auth_required' && supportsAuth) {
          setAuthOpen(true);
        }
        return;
      }
      const fileName = resolved.fileName || guessFileName(item);
      const cachedCover = coversById[item.externalId];
      const coverPromise = mode === 'shelf'
        ? cachedCover
          ? Promise.resolve(cachedCover)
          : item.coverUrl
            ? fetchPluginAsset(manifest.id, item.coverUrl).catch(() => undefined)
            : Promise.resolve(undefined)
        : Promise.resolve(undefined);

      if (isTauriApp()) {
        const downloadId = createPluginDownloadId();
        activeDownloadIdRef.current = downloadId;
        const [staged, fetchedCover] = await Promise.all([
          downloadPluginFileToTemp(manifest.id, resolved.url, fileName, {
            headers: resolved.headers,
            downloadId,
            onProgress: (progress) => {
              if (mountedRef.current) setDownloadProgress(progress);
            },
          }),
          coverPromise,
        ]);
        activeDownloadIdRef.current = null;
        stagedDownloadId = staged.downloadId;

        if (mode === 'file') {
          const path = await save({ defaultPath: fileName, title: translate('保存原文件') });
          if (!path) {
            if (mountedRef.current) setNotice('');
            return;
          }
          await savePluginDownloadedFile(staged.downloadId, path);
          if (mountedRef.current) setNotice(translate('已保存'));
          return;
        }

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
        await onImportBook!(nativeSource, {
          title: item.title,
          author: item.author,
          coverDataUrl: fetchedCover,
        });
        if (!mountedRef.current) return;
        setNotice(translate('已导入「{title}」到书架', { title: item.title || fileName }));
        return;
      }

      const [bytes, fetchedCover] = await Promise.all([
        downloadPluginFile(manifest.id, resolved.url, resolved.headers),
        coverPromise,
      ]);
      if (mode === 'file') {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const url = URL.createObjectURL(new Blob([copy]));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fileName;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
        if (mountedRef.current) setNotice(translate('已保存'));
        return;
      }

      const blobPart: BlobPart =
        bytes.buffer instanceof ArrayBuffer
        && bytes.byteOffset === 0
        && bytes.byteLength === bytes.buffer.byteLength
          ? bytes.buffer
          : (() => {
              const copy = new Uint8Array(bytes.byteLength);
              copy.set(bytes);
              return copy;
            })();
      const file = new File([blobPart], fileName);
      await onImportBook!(file, {
        title: item.title,
        author: item.author,
        coverDataUrl: fetchedCover,
      });
      if (!mountedRef.current) return;
      setNotice(translate('已导入「{title}」到书架', { title: item.title || file.name }));
    } catch (err) {
      if (!mountedRef.current) return;
      const rawMsg = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      if (rawMsg === 'cancelled') {
        setError('');
        setNotice(translate('已取消下载'));
        return;
      }
      const code = normalizeSourceError(err);
      setAuthNeeded(code === 'auth_required');
      setError(formatSourceError(err));
      setNotice('');
      if (code === 'auth_required' && supportsAuth) {
        setAuthOpen(true);
      }
    } finally {
      activeDownloadIdRef.current = null;
      if (stagedDownloadId) {
        void cleanupPluginDownload(stagedDownloadId);
      }
      if (mountedRef.current) {
        setWorkingTask(null);
        setDownloadProgress(null);
      }
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setError('');
    try {
      await getNativePluginRuntime().logoutPlugin(manifest.id).catch(() => {});
      await clearPluginSession(manifest.id).catch(() => {});
      await clearPluginAuthCookies(manifest.id).catch(() => {});
      if (!mountedRef.current) return;
      setSessionState({ signedIn: false });
      setNotice(translate('已退出登录'));
    } finally {
      if (mountedRef.current) setLoggingOut(false);
    }
  };

  const filteredItems = useMemo(() => {
    if (formatFilter === 'all') return items;
    if (formatFilter === 'shelf') {
      return items.filter((item) => !bookImportProblem(guessFileName(item), importSupport));
    }
    return items.filter((item) => (item.ext ?? '').toLowerCase() === formatFilter);
  }, [formatFilter, importSupport, items]);

  const isLanding = !hasSearched && !searching && !error;
  const pageTopInset = isTauriApp() && isIosDevice() ? 'plip-safe-top' : '';
  const effectiveTotalPages = Math.max(totalPages ?? page, page);
  const showPagination = hasSearched && !error && (page > 1 || hasNext || effectiveTotalPages > 1);
  const pageNumbers = useMemo(
    () => (showPagination ? buildPageWindow(page, effectiveTotalPages, hasNext) : []),
    [effectiveTotalPages, hasNext, page, showPagination],
  );

  return (
    <>
      <section className={`${pageTopInset} relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]`}>
        <header
          data-tauri-drag-region
          className="plip-page-gutter shrink-0 border-b border-[var(--plip-border)]/80 bg-[var(--plip-surface)]/92 pt-0.5 pb-2.5 page-desktop:pt-3 page-desktop:pb-3 backdrop-blur-md"
        >
          <div className="grid min-w-0 items-center gap-y-2.5 page-desktop:grid-cols-[1fr_auto]">
            <h1 className="sr-only page-desktop:not-sr-only truncate text-[18.5px] font-bold tracking-tight text-[var(--plip-ink)]">
              {displayName}
            </h1>

            <form
              className="flex min-w-0 items-center gap-2 page-desktop:col-span-2 page-desktop:row-start-2 page-desktop:w-fit"
              onSubmit={(event) => {
                event.preventDefault();
                inputRef.current?.blur();
                void runSearch(query, 1);
              }}
            >
              <LibrarySearchBar
                wide
                compact
                inputRef={inputRef}
                inputProps={{
                  name: 'query',
                  type: 'search',
                  'aria-label': translate('书名、作者或 ISBN'),
                  value: query,
                  onChange: (event) => {
                    if (event.target.value) setQuery(event.target.value);
                    else clearSearch();
                  },
                  placeholder: translate('书名、作者或 ISBN'),
                  maxLength: 200,
                  required: true,
                  autoComplete: 'off',
                  spellCheck: false,
                  enterKeyHint: 'search',
                }}
                clearLabel={translate('清空搜索词')}
                onClear={clearSearch}
                actions={
                  <button
                    type="submit"
                    aria-label={translate('搜书')}
                    disabled={searching}
                    className="grid min-w-12 grid-cols-1 place-items-center whitespace-nowrap rounded-full page-desktop:rounded-md bg-[var(--plip-surface)] px-2.5 py-0.5 font-medium text-[var(--plip-ink)] shadow-2xs transition enabled:cursor-pointer enabled:hover:text-[var(--plip-accent)] disabled:opacity-60"
                  >
                    <span className={searching ? 'invisible col-start-1 row-start-1' : 'col-start-1 row-start-1'}>
                      {translate('搜书')}
                    </span>
                    {searching && <Loader2 className="col-start-1 row-start-1 size-3 animate-spin" aria-hidden="true" />}
                  </button>
                }
              />
              {availableSites.length > 1 && (
                <SelectMenu
                  id={`plugin-site-select-${manifest.id}`}
                  label={translate('切换书库站点')}
                  prefix={translate('站点')}
                  value={selectedSite}
                  options={availableSites.map((host) => ({ value: host, label: host }))}
                  onChange={handleSwitchSite}
                  disabled={workingTask !== null}
                  className="h-[34px] shrink-0 rounded-full px-3 page-desktop:rounded-lg page-desktop:px-2.5"
                />
              )}
            </form>

            {supportsAuth && (
              <div className="flex min-w-0 items-center gap-1.5 page-desktop:col-start-2 page-desktop:row-start-1 page-desktop:justify-self-end">
                {sessionState.signedIn ? (
                  <div className="flex max-w-full items-center gap-1.5 rounded-full bg-[var(--plip-surface-muted)]/80 py-0.5 pl-2.5 pr-1 text-[11.5px]">
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                    <button
                      type="button"
                      disabled={loggingOut || workingTask !== null}
                      onClick={() => setAuthOpen(true)}
                      className="min-w-0 max-w-[116px] cursor-pointer truncate font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] sm:max-w-[180px]"
                      title={sessionState.label}
                    >
                      {sessionState.label || translate('账号')}
                    </button>
                    <span className="h-3 w-px shrink-0 bg-[var(--plip-border)]/80" aria-hidden="true" />
                    <button
                      type="button"
                      disabled={loggingOut || workingTask !== null}
                      onClick={() => void handleLogout()}
                      className="shrink-0 cursor-pointer whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-muted)] transition-colors hover:bg-[var(--plip-surface)] hover:text-[var(--plip-ink)] disabled:opacity-50"
                    >
                      {translate('退出')}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={loggingOut || workingTask !== null}
                    onClick={() => setAuthOpen(true)}
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[var(--plip-surface)] px-2.5 text-[11.5px] font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] disabled:opacity-50"
                  >
                    <User className="size-3" aria-hidden="true" />
                    <span>{translate('登录账号')}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {hasSearched && items.length > 0 && (
            <div className="mt-2.5">
              <div className="plip-no-scrollbar flex items-center gap-1 overflow-x-auto text-[11px]">
                {(
                  [
                    { id: 'all', label: translate('全部') },
                    ...(canDownload ? [{ id: 'shelf' as const, label: translate('可直达书架') }] : []),
                    { id: 'epub', label: 'EPUB' },
                    { id: 'pdf', label: 'PDF' },
                  ] as Array<{ id: FormatFilter; label: string }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setFormatFilter(item.id)}
                    className={`plip-press-control rounded-md px-2 py-0.5 font-medium whitespace-nowrap transition cursor-pointer ${
                      formatFilter === item.id
                        ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] font-semibold'
                        : 'text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="mt-2.5 inline-flex max-w-full items-center gap-2 rounded-xl bg-[var(--plip-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--plip-accent)]"
            >
              {workingTask && <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />}
              <span className="truncate">{notice}</span>
            </div>
          )}
        </header>

        <div
          ref={listRef}
          className={`plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pb-10 ${
            showPagination ? '[--plip-pager-clearance:64px] sm:[--plip-pager-clearance:56px]' : ''
          }`}
        >
          {isLanding ? (
            <div className="flex w-full flex-col pt-3">
              <p className="text-[11.5px] text-[var(--plip-ink-muted)]">
                {translate(canDownload ? '按书名、作者或 ISBN 搜索，可直接下载到书架' : '按书名、作者或 ISBN 搜索，可保存原文件')}
              </p>

              {history.length > 0 && (
                <div className="mt-5">
                  <div className="mb-2.5 flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--plip-ink-soft)]">
                      <Clock className="size-3.5 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                      {translate('最近搜索')}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setHistory([]);
                        saveSearchHistory(manifest.id, []);
                      }}
                      className="cursor-pointer text-[11px] text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]"
                    >
                      {translate('清空')}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {history.map((term) => (
                      <button
                        key={term}
                        type="button"
                        onClick={() => void runSearch(term, 1)}
                        className="cursor-pointer rounded-full bg-[var(--plip-surface-muted)]/60 px-3 py-1.5 text-xs text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-accent-soft)] hover:text-[var(--plip-accent)]"
                      >
                        {term}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="mt-7">
                <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--plip-ink-soft)]">
                  <Sparkles className="size-3.5 text-[var(--plip-accent)]" aria-hidden="true" />
                  <span>{translate('热门方向')}</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {DISCOVERY_TOPICS.map((topic) => (
                    <button
                      key={topic}
                      type="button"
                      onClick={() => void runSearch(translate(topic), 1)}
                      className="plip-zlib-discovery-topic cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)]"
                    >
                      {translate(topic)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : searching && items.length === 0 ? (
            <div className="grid grid-cols-1 gap-3 pt-2 @[720px]/page:grid-cols-2">
              {Array.from({ length: 6 }).map((_, idx) => (
                <div
                  key={idx}
                  className="flex animate-pulse items-start gap-3.5 rounded-2xl bg-[var(--plip-surface)] p-3.5"
                >
                  <div className="h-[62px] w-[44px] shrink-0 bg-[var(--plip-surface-muted)]" />
                  <div className="flex-1 space-y-2 py-0.5">
                    <div className="h-4 w-3/4 rounded bg-[var(--plip-surface-muted)]" />
                    <div className="h-3 w-1/2 rounded bg-[var(--plip-surface-muted)]" />
                    <div className="h-6 w-24 rounded-lg bg-[var(--plip-surface-muted)]" />
                  </div>
                </div>
              ))}
            </div>
          ) : error ? (
            <div
              role="alert"
              className="mt-4 flex flex-col items-start gap-3 rounded-2xl bg-[var(--plip-danger-soft)]/70 p-4 text-xs text-[var(--plip-danger)]"
            >
              <p className="leading-relaxed">{error}</p>
              <div className="flex flex-wrap items-center gap-2">
                {tripped && (
                  <button
                    type="button"
                    onClick={() => {
                      getNativePluginRuntime().resetHealth(manifest.id);
                      setError('');
                    }}
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface)] px-3 text-xs font-medium text-[var(--plip-ink)] shadow-2xs"
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    <span>{translate('重新连接')}</span>
                  </button>
                )}
                {authNeeded && supportsAuth && (
                  <button
                    type="button"
                    onClick={() => setAuthOpen(true)}
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-medium text-white"
                  >
                    <User className="size-3.5" aria-hidden="true" />
                    <span>{translate('登录账号')}</span>
                  </button>
                )}
                {submittedQuery && (
                  <button
                    type="button"
                    onClick={() => void runSearch(submittedQuery, page)}
                    className="h-7 cursor-pointer rounded-lg bg-[var(--plip-surface)] px-3 text-xs font-medium text-[var(--plip-ink)] shadow-2xs"
                  >
                    {translate('重试')}
                  </button>
                )}
              </div>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="w-full rounded-2xl px-6 py-14 text-center">
              <p className="text-sm font-medium text-[var(--plip-ink-soft)]">
                {items.length === 0
                  ? translate('未找到「{query}」的相关书籍', { query: submittedQuery })
                  : translate('当前格式筛选下暂无结果')}
              </p>
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFormatFilter('all')}
                  className="mt-3 cursor-pointer rounded-full bg-[var(--plip-accent-soft)] px-3.5 py-1.5 text-xs font-semibold text-[var(--plip-accent)]"
                >
                  {translate('查看全部格式 ({count})', { count: items.length })}
                </button>
              )}
            </div>
          ) : (
            <>
              <ul ref={resultsMotionRef} className="grid grid-cols-1 gap-3 pt-1 @[720px]/page:grid-cols-2">
                {filteredItems.map((item) => {
                  const isDownloadingShelf = workingTask?.id === item.externalId && workingTask.mode === 'shelf';
                  const isDownloadingFile = workingTask?.id === item.externalId && workingTask.mode === 'file';
                  const importProblem = canDownload ? bookImportProblem(guessFileName(item), importSupport) : undefined;
                  const alreadyOnShelf =
                    shelfBookKeys.has(normalizeBookKey(item.title, item.author))
                    || (!item.author && shelfBookKeys.has(normalizeBookKey(item.title, '')));
                  return (
                    <li
                      key={item.externalId}
                      className="group flex items-start gap-3.5 rounded-2xl bg-[var(--plip-surface)] p-3.5 transition hover:bg-[var(--plip-surface-hover)] hover:shadow-[var(--plip-shadow)]"
                    >
                      <SearchBookCover item={item} coverDataUrl={coversById[item.externalId]} />
                      <div className="flex min-w-0 flex-1 flex-col self-stretch">
                        <h2 className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-[var(--plip-ink)]">
                          {item.title}
                        </h2>
                        {item.author && (
                          <p className="mt-1 line-clamp-1 text-[11.5px] text-[var(--plip-ink-soft)]">
                            {item.author}
                          </p>
                        )}
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--plip-ink-muted)]">
                          {item.ext && (
                            <span className="rounded bg-[var(--plip-surface-muted)] px-1.5 py-0.5 font-semibold uppercase text-[var(--plip-ink-soft)]">
                              {item.ext}
                            </span>
                          )}
                          {item.sizeText && <span className="tabular-nums">{item.sizeText}</span>}
                        </div>

                        {canDownload && (
                          <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-2">
                            {importProblem && !alreadyOnShelf && (
                              <span className="basis-full text-[11px] text-[var(--plip-ink-soft)]">
                                {importProblem}
                              </span>
                            )}
                            {(alreadyOnShelf || !importProblem) && (
                              <button
                                type="button"
                                disabled={workingTask !== null || alreadyOnShelf}
                                onClick={() => void handleDownloadTask(item, 'shelf')}
                                className={`inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-[11px] font-semibold transition cursor-pointer disabled:cursor-default ${
                                  alreadyOnShelf
                                    ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                                    : 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-55'
                                }`}
                              >
                                {alreadyOnShelf ? (
                                  <>
                                    <Check className="size-3" aria-hidden="true" />
                                    <span>{translate('已在书架')}</span>
                                  </>
                                ) : isDownloadingShelf ? (
                                  <>
                                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                                    <span className="tabular-nums">{formatDownloadLabel(downloadProgress)}</span>
                                  </>
                                ) : (
                                  <>
                                    <Download className="size-3" aria-hidden="true" />
                                    <span>{translate('加入书架')}</span>
                                  </>
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={workingTask !== null}
                              onClick={() => void handleDownloadTask(item, 'file')}
                              className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] disabled:opacity-50"
                            >
                              <span className="tabular-nums">
                                {isDownloadingFile ? formatDownloadLabel(downloadProgress) : translate('保存原文件')}
                              </span>
                            </button>
                            {(isDownloadingShelf || isDownloadingFile) && isTauriApp() && (
                              <button
                                type="button"
                                onClick={handleCancelActiveDownload}
                                aria-label={translate('取消下载')}
                                className="inline-flex h-6.5 cursor-pointer items-center rounded-md px-2 text-[11px] font-medium text-[var(--plip-danger)] transition hover:bg-[var(--plip-danger-soft)]"
                              >
                                {translate('取消')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>

        {showPagination && (
          <nav
            aria-label={translate('搜索结果分页')}
            className="absolute bottom-[calc(var(--plip-bottom-chrome-height,0px)+8px)] left-1/2 z-10 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-full bg-[var(--plip-surface)]/95 p-1 text-xs whitespace-nowrap shadow-[var(--plip-shadow)] backdrop-blur-xl sm:bottom-[calc(var(--plip-bottom-chrome-height,0px)+16px)]"
          >
            <button
              type="button"
              disabled={searching || page <= 1}
              onClick={() => void runSearch(submittedQuery, page - 1)}
              className="inline-flex h-11 shrink-0 items-center gap-1 rounded-full px-2.5 font-medium text-[var(--plip-ink-soft)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-35 sm:h-8"
            >
              <ChevronLeft className="size-3.5" aria-hidden="true" /> {translate('上一页')}
            </button>
            <span aria-live="polite" className="sr-only">
              {effectiveTotalPages > page
                ? translate('第 {page} / {total} 页', { page, total: effectiveTotalPages })
                : translate('第 {page} 页', { page })}
            </span>
            {pageNumbers.map((num) => (
              <button
                key={num}
                type="button"
                disabled={searching}
                aria-current={num === page ? 'page' : undefined}
                onClick={() => void runSearch(submittedQuery, num)}
                className={`grid h-8 min-w-8 shrink-0 place-items-center rounded-full px-2 font-medium tabular-nums transition enabled:cursor-pointer disabled:opacity-40 sm:h-8 ${
                  num === page
                    ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
                }`}
              >
                {num}
              </button>
            ))}
            <button
              type="button"
              disabled={searching || !hasNext}
              onClick={() => void runSearch(submittedQuery, page + 1)}
              className="inline-flex h-11 shrink-0 items-center gap-1 rounded-full px-2.5 font-medium text-[var(--plip-ink-soft)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-35 sm:h-8"
            >
              {translate('下一页')} <ChevronRight className="size-3.5" aria-hidden="true" />
            </button>
          </nav>
        )}
      </section>

      <MotionPresence>
        {authOpen && (
          <PluginAuthDrawer
            key={manifest.id}
            plugin={plugin}
            site={availableSites.length > 1 ? selectedSite : undefined}
            onAuthChanged={() => {
              setAuthNeeded(false);
              setError('');
              void refreshSession();
            }}
            onClose={() => setAuthOpen(false)}
          />
        )}
      </MotionPresence>
    </>
  );
});
