import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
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
import { isTauriApp, type NativeBookSource } from '../../lib/native/tauriBridge';
import type { BookMeta } from '../../types/book';
import { useListTransition } from '../../hooks/useListTransition';
import { Badge } from '../common/Badge';
import { MotionPresence } from '../common/MotionPresence';
import { SelectMenu } from '../common/SelectMenu';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Loader2,
  RotateCcw,
  Sparkles,
  User,
  X,
} from '../icons/IconfontIcons';
import { PluginAuthDrawer } from '../profile/PluginAuthDrawer';
import { LibrarySearchBar } from './LibrarySearchBar';

export interface ExternalBookImportMeta {
  title?: string;
  author?: string;
  coverDataUrl?: string;
}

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
  epub: 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]',
  pdf: 'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]',
  txt: 'bg-[var(--plip-success-soft)] text-[var(--plip-success-ink)]',
  md: 'bg-[var(--plip-success-soft)] text-[var(--plip-success-ink)]',
  markdown: 'bg-[var(--plip-success-soft)] text-[var(--plip-success-ink)]',
  mobi: 'bg-[var(--plip-warning-soft)] text-[var(--plip-warning-ink)]',
  azw3: 'bg-[var(--plip-warning-soft)] text-[var(--plip-warning-ink)]',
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
  const toneClass = coverDataUrl
    ? 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
    : (FORMAT_COVER_COLORS[format.toLowerCase()] ?? 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]');
  return (
    <div
      aria-hidden="true"
      className={`plip-eink-card relative mt-0.5 flex h-[62px] w-[44px] shrink-0 items-center justify-center overflow-hidden rounded-none shadow-[var(--plip-elev-ctrl)] ${toneClass}`}
    >
      {coverDataUrl ? (
        <img src={coverDataUrl} alt="" loading="lazy" decoding="async" className="h-full w-full object-contain" />
      ) : (
        <span className="max-w-full truncate px-1 text-[11px] leading-none font-semibold tracking-wider">{format}</span>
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
  onSubpageChange?: (pluginId: string, open: boolean) => void;
  closeSubpageRef?: MutableRefObject<(() => void) | null>;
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
  const [downloadError, setDownloadError] = useState('');
  const [authNeeded, setAuthNeeded] = useState(false);
  const [notice, setNotice] = useState('');
  const [authOpen, setAuthOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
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
    setDownloadError('');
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
    setDownloadError('');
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
    setDownloadError('');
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
    setDownloadError('');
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
        setDownloadError(formatSourceError(resolved.errorCode));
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
        setDownloadError('');
        setNotice(translate('已取消下载'));
        return;
      }
      const code = normalizeSourceError(err);
      setAuthNeeded(code === 'auth_required');
      setDownloadError(formatSourceError(err));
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
    setDownloadError('');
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
  const pageTopInset = 'plip-safe-top';
  const effectiveTotalPages = Math.max(totalPages ?? page, page);
  const showPagination = hasSearched && !error && (page > 1 || hasNext || effectiveTotalPages > 1);
  const pageNumbers = useMemo(
    () => (showPagination ? buildPageWindow(page, effectiveTotalPages, hasNext) : []),
    [effectiveTotalPages, hasNext, page, showPagination],
  );

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <section
        className={`${pageTopInset} plip-aura-surface relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]`}
      >
        <header
          data-tauri-drag-region="deep"
          data-scrolled={scrolled ? 'true' : undefined}
          className="plip-sticky-header plip-page-gutter shrink-0 select-none pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5"
        >
          <div className="flex min-w-0 flex-col gap-2 page-desktop:gap-2.5">
            <div className="flex min-h-8 page-desktop:min-h-[var(--plip-control-h-lg)] min-w-0 items-center justify-between gap-2">
              <h1 className="min-w-0 truncate text-[16px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                {displayName}
              </h1>

              {supportsAuth && (
                <div className="flex min-w-0 shrink-0 items-center gap-1.5">
                  {sessionState.signedIn ? (
                    <div className="plip-eink-card flex max-w-full items-center gap-1.5 rounded-full bg-[var(--plip-btn-secondary-bg)] py-1 pl-2.5 pr-1 text-[11.5px] shadow-[var(--plip-btn-secondary-shadow)] page-desktop:py-0.5">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--plip-success)]" />
                      <button
                        type="button"
                        disabled={loggingOut || workingTask !== null}
                        onClick={() => setAuthOpen(true)}
                        className="min-w-0 max-w-[200px] cursor-pointer truncate font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] sm:max-w-[260px]"
                        title={sessionState.label}
                      >
                        {sessionState.label || translate('账号')}
                      </button>
                      <button
                        type="button"
                        disabled={loggingOut || workingTask !== null}
                        onClick={() => void handleLogout()}
                        className="ml-0.5 shrink-0 cursor-pointer whitespace-nowrap rounded-[var(--plip-control-radius-sm)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-muted)] transition-colors hover:bg-[var(--plip-surface)] hover:text-[var(--plip-ink)] disabled:opacity-50"
                      >
                        {translate('退出')}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={loggingOut || workingTask !== null}
                      onClick={() => setAuthOpen(true)}
                      data-variant="soft"
                      className="plip-btn plip-press-control plip-nav-hit relative"
                    >
                      <User className="size-3.5" aria-hidden="true" />
                      <span>{translate('登录账号')}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <form
              noValidate
              data-tauri-drag-region="false"
              className="flex min-w-0 items-center gap-2 page-desktop:w-fit page-desktop:max-w-full"
              onSubmit={(event) => {
                event.preventDefault();
                if (!query.trim()) {
                  inputRef.current?.focus();
                  return;
                }
                inputRef.current?.blur();
                void runSearch(query, 1);
              }}
            >
              <LibrarySearchBar
                wide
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
                    className="plip-press-control grid h-[calc(var(--plip-search-h,2rem)-0.5rem)] min-w-12 grid-cols-1 place-items-center whitespace-nowrap rounded-full bg-[var(--plip-accent-soft-solid)] px-3 text-[length:var(--plip-control-font-xs)] leading-none font-medium text-[var(--plip-accent)] transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft-solid-hover)] page-desktop:bg-[var(--plip-btn-secondary-bg)] page-desktop:text-[var(--plip-ink)] page-desktop:shadow-[var(--plip-btn-secondary-shadow)] page-desktop:enabled:hover:bg-[var(--plip-btn-secondary-hover-bg)] page-desktop:enabled:hover:shadow-[var(--plip-btn-secondary-hover-shadow)] disabled:opacity-60"
                  >
                    <span className={searching ? 'invisible col-start-1 row-start-1' : 'col-start-1 row-start-1'}>
                      {translate('搜书')}
                    </span>
                    {searching && <Loader2 className="col-start-1 row-start-1 size-3 motion-safe:animate-spin" aria-hidden="true" />}
                  </button>
                }
              />
              {availableSites.length > 1 && (
                <SelectMenu
                  id={`plugin-site-select-${manifest.id}`}
                  label={translate('切换书库站点')}
                  prefix={translate('站点')}
                  size="lg"
                  value={selectedSite}
                  options={availableSites.map((host) => ({ value: host, label: host }))}
                  onChange={handleSwitchSite}
                  disabled={workingTask !== null}
                  className="shrink-0"
                />
              )}
            </form>
          </div>

          {hasSearched && !error && items.length > 0 && (
            <div className="mt-2.5">
              <div className="plip-no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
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
                    aria-pressed={formatFilter === item.id}
                    data-variant="plain"
                    onClick={() => setFormatFilter(item.id)}
                    className="plip-chip plip-press-control plip-nav-hit relative shrink-0 whitespace-nowrap"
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
              {workingTask && <Loader2 className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />}
              <span className="break-words">{notice}</span>
            </div>
          )}

          {downloadError && !error && (
            <div
              role="alert"
              className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--plip-danger-soft)] px-3 py-2 text-xs text-[var(--plip-danger)]"
            >
              <span className="min-w-0 flex-1 leading-relaxed">{downloadError}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {authNeeded && supportsAuth && (
                  <button
                    type="button"
                    data-variant="primary"
                    data-size="xs"
                    onClick={() => setAuthOpen(true)}
                    className="plip-btn plip-press-control plip-nav-hit relative"
                  >
                    <User className="size-3" aria-hidden="true" />
                    <span>{translate('登录账号')}</span>
                  </button>
                )}
                <button
                  type="button"
                  aria-label={translate('关闭')}
                  onClick={() => {
                    setDownloadError('');
                    setAuthNeeded(false);
                  }}
                  className="plip-close-button plip-close-clear grid shrink-0 cursor-pointer place-items-center text-[var(--plip-danger)]/80 transition hover:bg-[var(--plip-danger)]/10 hover:text-[var(--plip-danger)]"
                >
                  <X aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </header>

        <div data-scrolled={scrolled ? 'true' : undefined} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
        <div
          ref={listRef}
          onScroll={(event) => {
            const next = event.currentTarget.scrollTop > 4;
            setScrolled((prev) => (prev === next ? prev : next));
          }}
          className={`plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain ${
            showPagination ? '[--plip-pager-clearance:64px] sm:[--plip-pager-clearance:56px]' : ''
          }`}
        >
          {isLanding ? (
            <div className="flex w-full flex-col pt-1.5">
              {history.length > 0 && (
                <div>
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
                        className="plip-chip plip-press-control"
                      >
                        {term}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className={history.length > 0 ? 'mt-6' : ''}>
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
                      className="plip-chip plip-press-control"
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
                  className="flex motion-safe:animate-pulse items-start gap-3.5 rounded-2xl bg-[var(--plip-card-bg)] p-3.5 shadow-[var(--plip-settings-card-shadow)]"
                >
                  <div className="h-[62px] w-[44px] shrink-0 rounded bg-[var(--plip-surface-muted)]" />
                  <div className="flex-1 space-y-2 py-0.5">
                    <div className="h-4 w-3/4 rounded bg-[var(--plip-surface-muted)]" />
                    <div className="h-3 w-1/2 rounded bg-[var(--plip-surface-muted)]" />
                    <div className="h-6 w-24 rounded-full bg-[var(--plip-surface-muted)]" />
                  </div>
                </div>
              ))}
            </div>
          ) : error ? (
            <div
              role="alert"
              className="mt-4 flex flex-col items-start gap-3 rounded-2xl bg-[var(--plip-danger-soft)] p-4 text-xs text-[var(--plip-danger)]"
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
                    data-variant="secondary"
                    className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    <span>{translate('重新连接')}</span>
                  </button>
                )}
                {authNeeded && supportsAuth && (
                  <button
                    type="button"
                    onClick={() => setAuthOpen(true)}
                    data-variant="primary"
                    className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                  >
                    <User className="size-3.5" aria-hidden="true" />
                    <span>{translate('登录账号')}</span>
                  </button>
                )}
                {submittedQuery && (
                  <button
                    type="button"
                    onClick={() => void runSearch(submittedQuery, page)}
                    data-variant="secondary"
                    className="plip-btn plip-press-control plip-nav-hit relative"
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
                  data-variant="soft"
                  className="plip-btn plip-press-control plip-nav-hit relative mt-3"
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
                      className="plip-eink-card group flex items-start gap-3.5 rounded-2xl bg-[var(--plip-card-bg)] p-3.5 shadow-[var(--plip-settings-card-shadow)] transition-shadow hover:shadow-[var(--plip-toolbar-shadow)]"
                    >
                      <SearchBookCover item={item} coverDataUrl={coversById[item.externalId]} />
                      <div className="flex min-w-0 flex-1 flex-col self-stretch">
                        <h2 className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-[var(--plip-ink)]">
                          {item.title}
                        </h2>
                        {item.author && (
                          <p className="mt-1 break-words text-[11.5px] leading-snug text-[var(--plip-ink-soft)]">
                            {item.author}
                          </p>
                        )}
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--plip-ink-muted)]">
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
                            {alreadyOnShelf ? (
                              <Badge tone="neutral" size="md">
                                <CheckCircle2 className="size-3.5 shrink-0 text-[var(--plip-success)]" aria-hidden="true" />
                                <span>{translate('已在书架')}</span>
                              </Badge>
                            ) : !importProblem ? (
                              <button
                                type="button"
                                data-variant="soft"
                                data-size="xs"
                                disabled={workingTask !== null}
                                onClick={() => void handleDownloadTask(item, 'shelf')}
                                className="plip-btn plip-press-control plip-nav-hit relative"
                              >
                                {isDownloadingShelf ? (
                                  <>
                                    <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                                    <span className="tabular-nums">{formatDownloadLabel(downloadProgress)}</span>
                                  </>
                                ) : (
                                  <>
                                    <Download className="size-3" aria-hidden="true" />
                                    <span>{translate('加入书架')}</span>
                                  </>
                                )}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              data-variant="secondary"
                              data-size="xs"
                              disabled={workingTask !== null}
                              onClick={() => void handleDownloadTask(item, 'file')}
                              className="plip-btn plip-press-control plip-nav-hit relative"
                            >
                              <span className="tabular-nums">
                                {isDownloadingFile ? formatDownloadLabel(downloadProgress) : translate('保存原文件')}
                              </span>
                            </button>
                            {(isDownloadingShelf || isDownloadingFile) && isTauriApp() && (
                              <button
                                type="button"
                                data-variant="danger"
                                data-size="xs"
                                onClick={handleCancelActiveDownload}
                                aria-label={translate('取消下载')}
                                className="plip-btn plip-press-control plip-nav-hit relative"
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
        </div>

        {showPagination && (
          <nav
            aria-label={translate('搜索结果分页')}
            className="absolute bottom-[calc(var(--plip-bottom-chrome-height,0px)+8px)] left-1/2 z-[var(--plip-z-sticky)] flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-full bg-[var(--plip-surface)] p-1 text-xs whitespace-nowrap shadow-[var(--plip-toolbar-shadow)] sm:bottom-[calc(var(--plip-bottom-chrome-height,0px)+16px)]"
          >
            <button
              type="button"
              disabled={searching || page <= 1}
              onClick={() => void runSearch(submittedQuery, page - 1)}
              className="plip-nav-hit relative inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--plip-control-radius-md)] px-2.5 font-medium text-[var(--plip-ink-soft)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-35"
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
                className={`plip-nav-hit relative grid h-7 min-w-7 shrink-0 place-items-center rounded-full px-2 font-medium tabular-nums transition enabled:cursor-pointer disabled:opacity-40 ${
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
              className="plip-nav-hit relative inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--plip-control-radius-md)] px-2.5 font-medium text-[var(--plip-ink-soft)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-35"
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
            initialSession={sessionState}
            promptReason={authNeeded ? translate('该书源需要登录后才能下载。') : undefined}
            onAuthChanged={(nextSignedIn, nextLabel) => {
              setAuthNeeded(false);
              setError('');
              setDownloadError('');
              setNotice('');
              setSessionState(nextSignedIn ? { signedIn: true, label: nextLabel } : { signedIn: false });
              void refreshSession();
            }}
            onClose={() => setAuthOpen(false)}
          />
        )}
      </MotionPresence>
    </div>
  );
});
