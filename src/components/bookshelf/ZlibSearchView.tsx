import { MotionPresence } from '../common/MotionPresence';
import { translate, type Message } from '../../lib/i18n';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Loader2,
  Sparkles,
  User,
} from '../icons/IconfontIcons';
import { bookImportProblem, type BookConversionSupport } from '../../lib/native/bookConversion';
import { isIosDevice } from '../../lib/iosKeyboard';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import type { BookMeta } from '../../types/book';
import {
  accountError,
  editionFilename,
  editionId,
  getZlibAccount,
  logoutZlib,
  transferZlibBook,
  type BookTransfer,
  type ImportZlibEdition,
} from '../../lib/native/zlibAccount';
import { SelectMenu } from '../common/SelectMenu';
import { useListTransition } from '../../hooks/useListTransition';
import { LibrarySearchBar } from './LibrarySearchBar';
import { ZlibLoginView } from './ZlibLoginView';
import { searchZlibBooks, zlibPageWindow, type ZlibBook, type ZlibSearchPage } from '../../lib/native/zlibSearch';
import { loadZlibSite, saveZlibSite, zlibSites } from '../../lib/native/zlibSites';

const SEARCH_ERRORS: Partial<Record<string, Message>> = {
  invalid_query: '请输入 200 字以内的书名、作者或 ISBN。',
  network: '无法连接当前站点，请检查网络或切换站点。',
  timeout: '当前站点响应超时，可以切换站点重新搜索。',
  unavailable: '当前站点暂时无法搜索，可以切换站点重试。',
  search_rejected: '当前站点暂时无法搜索，可以切换站点重试。',
  rate_limited: '搜索请求过于频繁，请稍后再试。',
  invalid_response: '无法读取当前站点的搜索结果，可以切换站点重试。',
};

const SITE_SELECT_ID = 'zlib-site-select';

const HISTORY_STORAGE_KEY = 'plip.reader.zlib.search-history';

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

function loadSearchHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

function saveSearchHistory(items: string[]) {
  try {
    window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, 8)));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

const formatCoverColors: Record<string, string> = {
  epub: 'from-[#1b88ee] to-[#1268c4]',
  pdf: 'from-[#e05252] to-[#b93232]',
  txt: 'from-[#1b9e6c] to-[#137952]',
  md: 'from-[#1b9e6c] to-[#137952]',
  markdown: 'from-[#1b9e6c] to-[#137952]',
  mobi: 'from-[#d97706] to-[#b45309]',
  azw3: 'from-[#d97706] to-[#b45309]',
};

function SearchBookCover({ book }: { book: ZlibBook }) {
  const [failed, setFailed] = useState(false);
  const format = (book.extension?.trim() || 'BOOK').toUpperCase();
  const showImage = book.cover && !failed;
  const background = showImage ? 'bg-[var(--plip-surface-muted)]'
    : `bg-gradient-to-br ${formatCoverColors[format.toLowerCase()] ?? 'from-[#64748b] to-[#475569]'}`;
  return (
    <div aria-hidden="true" className={`relative mt-0.5 flex h-[62px] w-[44px] shrink-0 items-center justify-center overflow-hidden rounded-none text-white shadow-sm ${background}`}>
      {showImage
        ? <img src={book.cover} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
            className="h-full w-full object-contain" onError={() => setFailed(true)} />
        : <span className="text-[9.5px] font-bold tracking-wider">{format}</span>}
    </div>
  );
}

interface ZlibSearchViewProps {
  initialQuery?: string;
  books: BookMeta[];
  importSupport?: BookConversionSupport;
  onImport?: ImportZlibEdition;
  loginOpen: boolean;
  loginInDrawer: boolean;
  onOpenLogin: () => void;
  onCloseLogin: () => void;
}

type SearchResult = ZlibSearchPage & { query: string };

export const ZlibSearchView = memo(function ZlibSearchView(props: ZlibSearchViewProps) {
  const [selection, setSelection] = useState(() => ({
    site: loadZlibSite(), query: props.initialQuery, incoming: props.initialQuery, result: null as SearchResult | null,
  }));
  return <SiteSearch key={selection.site} {...props} site={selection.site}
    initialQuery={selection.incoming === props.initialQuery ? selection.query : props.initialQuery}
    initialResult={selection.incoming === props.initialQuery ? selection.result : null}
    onSwitch={(site, query, result = null) => {
      saveZlibSite(site);
      setSelection({ site, query, incoming: props.initialQuery, result });
      if (result) return;
      requestAnimationFrame(() => document.getElementById(SITE_SELECT_ID)?.focus({ preventScroll: true }));
    }} />;
});

function SiteSearch({
  site,
  onSwitch,
  initialResult,
  initialQuery = '',
  books,
  importSupport,
  onImport,
  loginOpen,
  loginInDrawer,
  onOpenLogin,
  onCloseLogin,
}: ZlibSearchViewProps & { site: string; initialResult: SearchResult | null; onSwitch: (site: string, query: string, result?: SearchResult | null) => void }) {
  const canImport = Boolean(onImport);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastInitialQueryRef = useRef(initialResult?.query ?? '');

  const [query, setQuery] = useState(initialQuery.slice(0, 200));
  const [result, setResult] = useState(initialResult);
  const [formatFilter, setFormatFilter] = useState<FormatFilter>('all');
  const resultsMotionRef = useListTransition<HTMLUListElement>(JSON.stringify([result?.query, result?.page, formatFilter]));
  const [history, setHistory] = useState<string[]>(loadSearchHistory);
  const [loading, setLoading] = useState(false);
  const searchRequest = useRef<AbortController | null>(null);
  const [error, setError] = useState<Message | null>(null);

  const [account, setAccount] = useState<string | null>(null);
  const [checkingAccount, setCheckingAccount] = useState(true);
  const [pending, setPending] = useState<BookTransfer | null>(null);
  const loginTriggerRef = useRef<HTMLElement | null>(null);
  const resumeDownloadRef = useRef<(() => void) | null>(null);
  const [working, setWorking] = useState<BookTransfer | null>(null);
  const [transferStatus, setTransferStatus] = useState('');
  const [loginNotice, setLoginNotice] = useState<Message | null>(null);

  useEffect(() => {
    if (loginOpen) return;
    setPending(null);
    loginTriggerRef.current?.focus({ preventScroll: true });
    loginTriggerRef.current = null;
    const resumeDownload = resumeDownloadRef.current;
    resumeDownloadRef.current = null;
    resumeDownload?.();
  }, [loginOpen]);

  function openLogin(task: BookTransfer | null) {
    if (!loginOpen && document.activeElement instanceof HTMLElement) {
      loginTriggerRef.current = document.activeElement;
    }
    setPending(task);
    onOpenLogin();
  }

  const shelfEditions = useMemo(
    () => new Set(canImport ? books.map((book) => book.zlibEditionId).filter(Boolean) : []),
    [books, canImport]
  );

  useEffect(() => {
    let active = true;
    getZlibAccount(site)
      .then((value) => {
        if (active) setAccount(value);
      })
      .catch((reason) => {
        if (active && reason !== 'session_store') setTransferStatus(accountError(reason));
      })
      .finally(() => {
        if (active) setCheckingAccount(false);
      });
    return () => {
      active = false;
    };
  }, [site]);

  useEffect(() => () => {
    searchRequest.current?.abort();
    lastInitialQueryRef.current = initialResult?.query ?? '';
  }, [initialResult]);

  const clearSearch = () => {
    searchRequest.current?.abort();
    setQuery('');
    setResult(null);
    setError(null);
    setLoading(false);
  };

  const search = useCallback(async (value: string, page: number) => {
    const term = value.trim().slice(0, 200);
    if (!term) return;
    searchRequest.current?.abort();
    const request = new AbortController();
    searchRequest.current = request;
    setQuery(term);
    setError(null);
    setLoading(true);
    // A new query starts from a clean slate; turning the page keeps the
    // format filter the user picked.
    if (page === 1) setFormatFilter('all');
    setHistory((prev) => {
      const next = [term, ...prev.filter((item) => item !== term)].slice(0, 8);
      saveSearchHistory(next);
      return next;
    });
    try {
      const response = await searchZlibBooks(term, page, site, request.signal);
      if (request.signal.aborted) return;
      const found = { ...response, query: term };
      if (response.site !== site) {
        onSwitch(response.site, term, found);
        return;
      }
      setResult(found);
      if (listRef.current) listRef.current.scrollTop = 0;
    } catch (reason) {
      if (request.signal.aborted) return;
      const message = SEARCH_ERRORS[String(reason)];
      setError(typeof message === "string" ? message : "搜索失败，请稍后重试。");
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [site, onSwitch]);

  useEffect(() => {
    const incoming = initialQuery.trim().slice(0, 200);
    if (incoming && incoming !== lastInitialQueryRef.current) {
      lastInitialQueryRef.current = incoming;
      void search(incoming, 1);
    }
  }, [initialQuery, search]);

  async function download(task: BookTransfer) {
    setWorking(task);
    setTransferStatus(translate("正在下载《{title}》…", { title: task.book.title }));
    try {
      const done = await transferZlibBook(
        task, onImport, () => setTransferStatus(translate("正在解析并加入书架…")), site
      );
      setTransferStatus(done ? (task.mode === 'shelf' ? '' : translate("原文件已交给系统保存")) : translate("已取消保存"));
    } catch (reason) {
      setTransferStatus(reason instanceof Error ? localizeNativeError(reason) : accountError(reason));
      if (reason === 'login_required' || reason === 'session_store') {
        setAccount(null);
        setLoginNotice(null);
        openLogin(task);
      }
    } finally {
      setWorking(null);
    }
  }

  function requestDownload(task: BookTransfer) {
    if (!account) {
      openLogin(task);
    } else {
      void download(task);
    }
  }

  const filteredBooks = useMemo<ZlibBook[]>(() => {
    if (!result) return [];
    if (formatFilter === 'all') return result.books;
    if (formatFilter === 'shelf') {
      return result.books.filter((book) => !bookImportProblem(editionFilename(book), importSupport));
    }
    return result.books.filter((book) => (book.extension ?? '').toLowerCase() === formatFilter);
  }, [result, formatFilter, importSupport]);

  const isLanding = !result && !loading && !error;
  const showLoginPage = loginOpen && !loginInDrawer;
  const nativeIosBack = isTauriApp() && isIosDevice();
  const pageTopInset = nativeIosBack ? 'plip-safe-top' : '';
  const retainSearch = showLoginPage && nativeIosBack;
  const pagination = result && !error && (result.total_pages > 1 || result.page > 1 || result.has_more) ? result : null;

  // The pages worth offering next to the current one: a short window around
  // it, plus the first and the last one when the catalogue knows them.
  const pageNumbers = useMemo(() => {
    if (!pagination) return [];
    return zlibPageWindow(pagination.page, pagination.total_pages, pagination.has_more);
  }, [pagination]);

  return <>
    <section
      hidden={showLoginPage && !retainSearch}
      inert={showLoginPage}
      data-ios-back-reveal={retainSearch ? '' : undefined}
      aria-labelledby="zlib-search-title"
      className={`${pageTopInset} ${retainSearch ? 'plip-ios-back-retained absolute inset-0 flex' : showLoginPage ? 'relative hidden' : 'relative flex min-h-0 flex-1'} h-full min-w-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]`}
    >
      {/* Compact Workspace Header (Unified with 书架 / 笔记 / 我) */}
      <header
        data-tauri-drag-region
        className="plip-page-gutter shrink-0 border-b border-[var(--plip-border)]/80 bg-[var(--plip-surface)]/92 pt-0.5 pb-2.5 page-desktop:pt-3 page-desktop:pb-3 backdrop-blur-md"
      >
        <div className="grid min-w-0 items-center gap-y-2.5 page-desktop:grid-cols-[1fr_auto]">
          <h1 id="zlib-search-title" className="sr-only page-desktop:not-sr-only text-[18.5px] font-bold tracking-tight text-[var(--plip-ink)]">
            {translate("z-library 搜书")}
          </h1>
          <form
            role="search"
            aria-labelledby="zlib-search-title"
            className="flex min-w-0 items-center gap-2 page-desktop:col-span-2 page-desktop:row-start-2 page-desktop:w-fit"
            onSubmit={(event) => {
              event.preventDefault();
              inputRef.current?.blur();
              void search(query, 1);
            }}
          >
            <LibrarySearchBar
              wide
              inputRef={inputRef}
              inputProps={{
                name: 'query',
                type: 'search',
                'aria-label': translate("书名、作者或 ISBN"),
                value: query,
                onChange: (event) => {
                  if (event.target.value) setQuery(event.target.value);
                  else clearSearch();
                },
                placeholder: translate("书名、作者或 ISBN"),
                maxLength: 200,
                required: true,
                autoComplete: 'off',
                spellCheck: false,
                enterKeyHint: 'search',
              }}
              clearLabel={translate("清空搜索词")}
              onClear={clearSearch}
              actions={
                <button
                  type="submit"
                  aria-label={translate("搜书")}
                  disabled={loading}
                  className="grid min-w-12 grid-cols-1 place-items-center whitespace-nowrap rounded-full page-desktop:rounded-md bg-[var(--plip-surface)] px-2.5 py-0.5 font-medium text-[var(--plip-ink)] shadow-2xs transition enabled:cursor-pointer enabled:hover:text-[var(--plip-accent)] disabled:opacity-60"
                >
                  <span className={loading ? 'invisible col-start-1 row-start-1' : 'col-start-1 row-start-1'}>
                    {translate("搜书")}
                  </span>
                  {loading && <Loader2 className="col-start-1 row-start-1 size-3 animate-spin" aria-hidden="true" />}
                </button>
              }
            />
            <SelectMenu
              id={SITE_SELECT_ID}
              label={translate("切换书库站点")}
              prefix={translate("站点")}
              value={site}
              options={zlibSites.map((host) => ({ value: host, label: host }))}
              onChange={(nextSite) => onSwitch(nextSite, query)}
              disabled={!!working}
              className="h-[34px] shrink-0 rounded-full px-3 page-desktop:rounded-lg page-desktop:px-2.5"
            />
          </form>
          <div className="flex min-w-0 items-center gap-1.5 page-desktop:col-start-2 page-desktop:row-start-1 page-desktop:justify-self-end">
            {account ? (
              <div className="flex max-w-full items-center gap-1.5 rounded-full bg-[var(--plip-surface-muted)]/80 pl-2.5 pr-1 py-0.5 text-[11.5px]">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                <span
                  className="min-w-0 max-w-[116px] sm:max-w-[180px] truncate font-medium text-[var(--plip-ink-soft)]"
                  title={account}
                >
                  {account}
                </span>
                <span className="h-3 w-px shrink-0 bg-[var(--plip-border)]/80" aria-hidden="true" />
                <button
                  type="button"
                  disabled={checkingAccount || !!working}
                  onClick={async () => {
                    setCheckingAccount(true);
                    try {
                      await logoutZlib(site);
                      setAccount(null);
                      setLoginNotice(null);
                      setTransferStatus(translate("已退出登录"));
                    } catch (reason) {
                      setTransferStatus(accountError(reason));
                    } finally {
                      setCheckingAccount(false);
                    }
                  }}
                  className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-muted)] transition-colors hover:bg-[var(--plip-surface)] hover:text-[var(--plip-ink)] disabled:opacity-50 cursor-pointer"
                >
                  {translate("退出")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={checkingAccount || !!working}
                onClick={() => openLogin(null)}
                className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--plip-surface)] px-2.5 text-[11.5px] font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] disabled:opacity-50 cursor-pointer"
              >
                <User className="size-3" />
                <span>{translate("登录 z-library 账号")}</span>
              </button>
            )}
          </div>
        </div>

        {result && result.books.length > 0 && (
          <div className="mt-2.5">
            <div className="plip-no-scrollbar flex items-center gap-1 overflow-x-auto text-[11px]">
              {(
                [
                  { id: 'all', label: translate("全部") },
                  ...(canImport ? [{ id: 'shelf' as const, label: translate("可直达书架") }] : []),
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

        {transferStatus && (
          <div
            role="status"
            className="mt-2.5 inline-flex max-w-full items-center gap-2 rounded-xl bg-[var(--plip-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--plip-accent)]"
          >
            {working && <Loader2 className="size-3.5 shrink-0 animate-spin" />}
            <span className="truncate">{transferStatus}</span>
          </div>
        )}
        {loginNotice && (
          <p role="status" className="mt-2 text-xs text-[var(--plip-ink-soft)]">
            {translate(loginNotice)}
          </p>
        )}
      </header>

      {/* Main Scrollable Stage */}
      <div
        ref={listRef}
        className={`plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain ${pagination ? '[--plip-pager-clearance:64px] sm:[--plip-pager-clearance:56px]' : ''}`}
      >
        {isLanding ? (
          <div className="flex w-full flex-col pt-3">
            <p className="text-[11.5px] text-[var(--plip-ink-muted)]">
              {translate(canImport ? "按书名、作者或 ISBN 搜索，可直接下载到书架" : "按书名、作者或 ISBN 搜索，可保存原文件")}
            </p>

            {/* Recent Search History */}
            {history.length > 0 && (
              <div className="mt-5">
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--plip-ink-soft)]">
                    <Clock className="size-3.5 text-[var(--plip-ink-muted)]" />
                    {translate("最近搜索")}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setHistory([]);
                      saveSearchHistory([]);
                    }}
                    className="text-[11px] text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer"
                  >
                    {translate("清空")}
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {history.map((term) => (
                    <button
                      key={term}
                      type="button"
                      onClick={() => void search(term, 1)}
                      className="rounded-full bg-[var(--plip-surface-muted)]/60 px-3 py-1.5 text-xs text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-accent-soft)] hover:text-[var(--plip-accent)] cursor-pointer"
                    >
                      {term}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Curated Quick Discovery Chips */}
            <div className="mt-7">
              <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--plip-ink-soft)]">
                <Sparkles className="size-3.5 text-[var(--plip-accent)]" />
                <span>{translate("热门方向")}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {DISCOVERY_TOPICS.map((topic) => (
                  <button
                    key={topic}
                    type="button"
                    onClick={() => void search(translate(topic), 1)}
                    className="plip-zlib-discovery-topic cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)]"
                  >
                    {translate(topic)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          /* ==================== RESULTS & LOADING STAGE ==================== */
          <div className="pt-4">
            {error && (
              <div
                role="alert"
                className="mb-4 flex items-center justify-between gap-3 rounded-2xl bg-[var(--plip-surface-muted)]/80 px-4 py-3 text-xs text-[var(--plip-ink)]"
              >
                <span>{translate(error)}</span>
                <button
                  type="button"
                  onClick={() => void search(query, 1)}
                  className="shrink-0 rounded-lg bg-[var(--plip-surface)] px-2.5 py-1 font-semibold text-[var(--plip-accent)] cursor-pointer"
                >
                  {translate("重试")}
                </button>
              </div>
            )}

            {loading ? (
              <div className="grid grid-cols-1 gap-3 @[720px]/page:grid-cols-2">
                {Array.from({ length: 6 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="flex gap-3.5 rounded-2xl bg-[var(--plip-surface)] p-3.5 animate-pulse"
                  >
                    <div className="h-[58px] w-[42px] shrink-0 rounded-lg bg-[var(--plip-surface-muted)]" />
                    <div className="flex-1 space-y-2 py-0.5">
                      <div className="h-4 w-3/4 rounded bg-[var(--plip-surface-muted)]" />
                      <div className="h-3 w-1/2 rounded bg-[var(--plip-surface-muted)]" />
                      <div className="h-6 w-28 rounded-lg bg-[var(--plip-surface-muted)]" />
                    </div>
                  </div>
                ))}
              </div>
            ) : result && filteredBooks.length === 0 ? (
              <div className="w-full rounded-2xl py-14 px-6 text-center">
                <p className="text-sm font-medium text-[var(--plip-ink-soft)]">
                  {result.books.length === 0
                    ? translate("未找到「{query}」的相关书籍", { query: result.query })
                    : translate("当前格式筛选下暂无结果")}
                </p>
                {result.books.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setFormatFilter('all')}
                    className="mt-3 rounded-full bg-[var(--plip-accent-soft)] px-3.5 py-1.5 text-xs font-semibold text-[var(--plip-accent)] cursor-pointer"
                  >
                    {translate("查看全部格式 ({count})", { count: result.books.length })}
                  </button>
                )}
              </div>
            ) : (
              result && (
                <>
                  <ul ref={resultsMotionRef} className="grid grid-cols-1 gap-3 @[720px]/page:grid-cols-2">
                    {filteredBooks.map((book, index) => {
                      const publication = [
                        book.author,
                        book.publisher,
                        book.year && book.year !== '0' ? book.year : null,
                      ]
                        .filter(Boolean)
                        .join(' · ');
                      const importProblem = canImport ? bookImportProblem(editionFilename(book), importSupport) : undefined;
                      const alreadyOnShelf = shelfEditions.has(editionId(book));
                      const isDownloadingShelf = working?.book === book && working.mode === 'shelf';
                      const isDownloadingFile = working?.book === book && working.mode === 'file';

                      return (
                        <li
                          key={`${book.id}-${index}`}
                          className="group flex items-start gap-3.5 rounded-2xl bg-[var(--plip-surface)] p-3.5 transition hover:bg-[var(--plip-surface-hover)] hover:shadow-[var(--plip-shadow)]"
                        >
                          <SearchBookCover key={book.cover ?? book.id} book={book} />

                          <div className="flex min-w-0 flex-1 flex-col self-stretch">
                            <h2 className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-[var(--plip-ink)]">
                              {book.title}
                            </h2>
                            {publication && (
                              <p className="mt-1 line-clamp-1 text-[11.5px] text-[var(--plip-ink-soft)]">
                                {publication}
                              </p>
                            )}

                            {/* Meta Tags */}
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--plip-ink-muted)]">
                              {book.extension && (
                                <span className="rounded bg-[var(--plip-surface-muted)] px-1.5 py-0.5 font-semibold uppercase text-[var(--plip-ink-soft)]">
                                  {book.extension}
                                </span>
                              )}
                              {book.language && <span>{book.language}</span>}
                              {book.filesizeString && (
                                <>
                                  <span className="opacity-40">·</span>
                                  <span className="tabular-nums">{book.filesizeString}</span>
                                </>
                              )}
                            </div>

                            {/* Actions */}
                            {book.hash && (
                              <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-2">
                                {importProblem && !alreadyOnShelf && (
                                  <span className="basis-full text-[11px] text-[var(--plip-ink-soft)]">{importProblem}</span>
                                )}
                                {canImport && (alreadyOnShelf || !importProblem) && (
                                  <button
                                    type="button"
                                    disabled={checkingAccount || !!working || alreadyOnShelf}
                                    onClick={() => requestDownload({ book, mode: 'shelf' })}
                                    className={`inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-[11px] font-semibold transition cursor-pointer disabled:cursor-default ${
                                      alreadyOnShelf
                                        ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                                        : 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-55'
                                    }`}
                                  >
                                    {alreadyOnShelf ? (
                                      <>
                                        <Check className="size-3" />
                                        <span>{translate("已在书架")}</span>
                                      </>
                                    ) : isDownloadingShelf ? (
                                      <>
                                        <Loader2 className="size-3 animate-spin" />
                                        <span>{translate("下载中…")}</span>
                                      </>
                                    ) : (
                                      <>
                                        <Download className="size-3" />
                                        <span>{translate("加入书架")}</span>
                                      </>
                                    )}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={checkingAccount || !!working}
                                  onClick={() => requestDownload({ book, mode: 'file' })}
                                  className="inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] disabled:opacity-50 cursor-pointer"
                                >
                                  {isDownloadingFile ? translate("保存中…") : translate("保存原文件")}
                                </button>
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>

                </>
              )
            )}
          </div>
        )}
      </div>

      {pagination && (
        <nav
          aria-label={translate("搜索结果分页")}
          className="absolute bottom-[calc(var(--plip-bottom-chrome-height,0px)+8px)] left-1/2 z-10 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-full bg-[var(--plip-surface)]/95 p-1 text-xs whitespace-nowrap shadow-[var(--plip-shadow)] backdrop-blur-xl sm:bottom-[calc(var(--plip-bottom-chrome-height,0px)+16px)]"
        >
          <button
            type="button"
            disabled={loading || pagination.page <= 1}
            onClick={() => void search(pagination.query, pagination.page - 1)}
            className="inline-flex h-11 shrink-0 items-center gap-1 rounded-full px-2.5 font-medium text-[var(--plip-ink-soft)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-35 sm:h-8"
          >
            <ChevronLeft className="size-3.5" aria-hidden="true" /> {translate("上一页")}
          </button>
          <span aria-live="polite" className="sr-only">
            {pagination.total_pages > pagination.page
              ? translate("第 {page} / {total} 页", { page: pagination.page, total: pagination.total_pages })
              : translate("第 {page} 页", { page: pagination.page })}
          </span>
          {pageNumbers.map((page) => (
            <button
              key={page}
              type="button"
              disabled={loading}
              aria-current={page === pagination.page ? 'page' : undefined}
              onClick={() => void search(pagination.query, page)}
              className={`grid h-8 min-w-8 shrink-0 place-items-center rounded-full px-2 font-medium tabular-nums transition enabled:cursor-pointer disabled:opacity-40 sm:h-8 ${
                page === pagination.page
                  ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                  : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
              }`}
            >
              {page}
            </button>
          ))}
          <button
            type="button"
            disabled={loading || !pagination.has_more}
            onClick={() => void search(pagination.query, pagination.page + 1)}
            className="inline-flex h-11 shrink-0 items-center gap-1 rounded-full px-2.5 font-medium text-[var(--plip-ink-soft)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] disabled:opacity-35 sm:h-8"
          >
            {translate("下一页")} <ChevronRight className="size-3.5" aria-hidden="true" />
          </button>
        </nav>
      )}

    </section>
    <MotionPresence>{loginOpen && (
      <ZlibLoginView
        site={site}
        bookTitle={pending?.book.title}
        inDrawer={loginInDrawer}
        onBack={onCloseLogin}
        onLogin={({ account, rememberFailed, sessionOnly, site: loggedInSite }) => {
          if (loggedInSite !== site) {
            onCloseLogin();
            onSwitch(loggedInSite, query, result);
            return;
          }
          setAccount(account);
          if (sessionOnly) {
            setLoginNotice(rememberFailed
              ? "本次可继续下载。账号和密码未保存，关闭应用后需要重新登录。"
              : "本次可继续下载，关闭应用后需要重新登录。");
          } else {
            setLoginNotice(rememberFailed ? "登录成功，账号和密码未能保存到系统凭据库。" : null);
          }
          setTransferStatus('');
          if (pending) resumeDownloadRef.current = () => void download(pending);
          onCloseLogin();
        }}
      />
    )}</MotionPresence>
  </>;
}
