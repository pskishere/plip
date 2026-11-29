import { MotionPresence, PopoverPresence } from '../common/MotionPresence';
import { formatBookAuthor, formatShelfGroup } from '../../lib/i18n/libraryLabels';
import { useLocale, translate } from '../../lib/i18n';
import { Drawer, DrawerCloseButton, DrawerHeader } from '../common/Drawer';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  CirclePlus,
  Eye,
  EyeOff,
  FilePlus2,
  FileText,
  FolderPlus,
  GitBranch,
  Grid2x2,
  Headphones,
  ImagePlus,
  Info,
  List,
  Lock,
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Trash2,
  Unlock,
} from '../icons/IconfontIcons';
import type { BookMeta, BookMetaUpdate, DailyReadingStats, ReaderDestination } from '../../types/book';
import { COVER_PALETTES, getCoverPalette } from '../../lib/parsers/coverGenerator';
import { useLibraryTextSearch } from '../../hooks/useLibraryTextSearch';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { BookCover } from '../common/BookCover';
import { SelectMenu } from '../common/SelectMenu';
import { LibrarySearchBar } from './LibrarySearchBar';
import { EmptyBookshelf } from './EmptyBookshelf';
import {
  formatCharCount,
  formatDuration,
  formatFileSize,
  formatRelativeTime,
} from '../../lib/utils';

interface BookshelfViewProps {
  books: BookMeta[];
  showPrivateShelf: boolean;
  privateAuthPending: boolean;
  onTogglePrivateShelf: () => void;
  libraryRevision: number;
  libraryStatus: 'loading' | 'ready' | 'error';
  onRetryLibrary: () => void;
  annotationCounts: Record<string, number>;
  dailyStats: DailyReadingStats[];
  importing: boolean;
  importStatus: string | null;
  onOpenOnlineSearch?: (initialQuery: string) => void;
  onTriggerImport: () => void;
  onImportPastedArticle: (title: string, author: string, rawText: string) => Promise<void>;
  onOpenBook: (book: BookMeta, destination?: ReaderDestination) => void;
  onOpenMindMap: (book: BookMeta) => void;
  onListenBook: (book: BookMeta) => void;
  onDeleteBooks: (bookIds: string[]) => void;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
  onExportBookNotes: (book: BookMeta) => void;
  onOpenStatsProfile: () => void;
}

type ShelfTab = 'all' | 'reading' | 'finished';
type SortBy = 'recent' | 'added' | 'progress' | 'title';
type SearchScope = 'shelf' | 'fulltext';

function revealShelfFilter(button: HTMLButtonElement | null) {
  const strip = button?.closest<HTMLElement>('.plip-shelf-filters');
  if (!button || !strip || strip.scrollWidth <= strip.clientWidth) return;
  const bounds = strip.getBoundingClientRect();
  const item = button.getBoundingClientRect();
  const inset = Math.max(0, Math.min(8, (bounds.width - item.width) / 2));
  if (item.left < bounds.left + inset || item.width > bounds.width) {
    strip.scrollLeft += item.left - bounds.left - inset;
  } else if (item.right > bounds.right - inset) {
    strip.scrollLeft += item.right - bounds.right + inset;
  }
}

export function BookshelfView({
  books,
  showPrivateShelf,
  privateAuthPending,
  onTogglePrivateShelf,
  libraryRevision,
  libraryStatus,
  onRetryLibrary,
  annotationCounts,
  importing,
  importStatus,
  onOpenOnlineSearch,
  onTriggerImport,
  onImportPastedArticle,
  onOpenBook,
  onOpenMindMap,
  onListenBook,
  onDeleteBooks,
  onUpdateBook,
  onExportBookNotes,
}: BookshelfViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchScope, setSearchScope] = useState<SearchScope>('shelf');

  const [activeTab, setActiveTab] = useState<ShelfTab>('all');
  const locale = useLocale();
  const [activeGroup, setActiveGroup] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SortBy>('recent');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [manageMode, setManageMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bookMenu, setBookMenu] = useState<{ bookId: string; anchor: HTMLElement } | null>(null);
  const bookMenuId = useId();
  const shelfRef = useRef<HTMLDivElement>(null);
  const shelfScrollRef = useRef<HTMLDivElement>(null);
  const shelfScrollTop = useRef(0);
  const selectedFilterRef = useRef<HTMLButtonElement | null>(null);
  const bookMenuRef = useRef<HTMLDivElement>(null);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [detailBook, setDetailBook] = useState<BookMeta | null>(null);
  const [editingBook, setEditingBook] = useState<BookMeta | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editAuthor, setEditAuthor] = useState('');
  const [editGroup, setEditGroup] = useState('');
  const [editCoverTheme, setEditCoverTheme] = useState('');
  const [editCoverDataUrl, setEditCoverDataUrl] = useState<string | undefined>(undefined);
  const coverUploadRef = useRef<HTMLInputElement>(null);

  // Paste article drawer state
  const [pasteDrawerOpen, setPasteDrawerOpen] = useState(false);
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [submittingPaste, setSubmittingPaste] = useState(false);
  const [pasteError, setPasteError] = useState('');

  useLayoutEffect(() => {
    setActiveGroup(null);
  }, [showPrivateShelf]);

  useLayoutEffect(() => {
    revealShelfFilter(selectedFilterRef.current);
  }, [activeGroup, activeTab, sortBy]);

  useLayoutEffect(() => {
    // Keep the same place when reading progress changes the order of books.
    const scroller = shelfScrollRef.current;
    if (scroller) scroller.scrollTop = shelfScrollTop.current;
  }, [books]);

  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  const privateCount = useMemo(() => books.filter((b) => b.isPrivate).length, [books]);

  const visiblePool = useMemo(
    () => books.filter((b) => (showPrivateShelf ? Boolean(b.isPrivate) : !b.isPrivate)),
    [books, showPrivateShelf]
  );

  const { hits: globalHits, searching: searchingGlobal, failed: searchFailed } = useLibraryTextSearch(
    searchScope === 'fulltext' ? searchQuery : '', visiblePool, 80, libraryRevision,
  );

  const groups = useMemo(() => {
    const set = new Set<string>();
    visiblePool.forEach((b) => set.add(b.group || '默认书架'));
    return Array.from(set);
  }, [visiblePool]);

  const filteredBooks = useMemo(() => {
    const q = searchScope === 'shelf' ? searchQuery.trim().toLowerCase() : '';
    const list = visiblePool.filter((book) => {
      if (activeTab === 'reading' && (book.finished || book.progress.percent <= 0)) return false;
      if (activeTab === 'finished' && !book.finished && book.progress.percent < 99) return false;
      if (activeGroup !== null && (book.group || '默认书架') !== activeGroup) return false;
      if (!q) return true;
      return (
        book.title.toLowerCase().includes(q) ||
        book.author.toLowerCase().includes(q) ||
        formatBookAuthor(book.author).toLowerCase().includes(q) ||
        book.fileName.toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if (pinDiff !== 0) return pinDiff;
      if (sortBy === 'added') return b.addedAt - a.addedAt;
      if (sortBy === 'progress') return b.progress.percent - a.progress.percent;
      if (sortBy === 'title') return a.title.localeCompare(b.title, locale);
      return (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt);
    });
  }, [locale, visiblePool, searchQuery, searchScope, activeTab, activeGroup, sortBy]);

  const menuBook = !manageMode && bookMenu
    ? filteredBooks.find((book) => book.id === bookMenu.bookId)
    : undefined;

  useLayoutEffect(() => {
    const shelf = shelfRef.current;
    const scroller = shelfScrollRef.current;
    const menu = bookMenuRef.current;
    if (!bookMenu || !shelf || !scroller || !menu) return;

    const { anchor } = bookMenu;
    const positionMenu = () => {
      const bounds = shelf.getBoundingClientRect();
      const scrollBounds = scroller.getBoundingClientRect();
      const trigger = anchor.getBoundingClientRect();
      const gutter = 8;
      const right = bounds.right - gutter;
      const left = bounds.left + gutter;
      const top = bounds.top + gutter;
      const bottom = scrollBounds.bottom - parseFloat(getComputedStyle(scroller).paddingBottom);
      if (!anchor.isConnected || !trigger.width || trigger.bottom <= scrollBounds.top || trigger.top >= scrollBounds.bottom) {
        setBookMenu(null);
        return;
      }

      menu.style.maxWidth = `${right - left}px`;
      menu.style.maxHeight = `${bottom - top}px`;
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;
      const below = trigger.bottom + gutter;
      const above = trigger.top - gutter - height;
      const opensAbove = below + height > bottom && above >= top;
      const preferredTop = opensAbove ? above : below;
      const menuLeft = Math.max(left, Math.min(trigger.right - width, right - width));
      const originX = Math.min(width, Math.max(0, trigger.left + trigger.width / 2 - menuLeft));
      menu.style.left = `${menuLeft - bounds.left}px`;
      menu.style.top = `${Math.max(top, Math.min(preferredTop, bottom - height)) - bounds.top}px`;
      menu.style.transformOrigin = `${originX}px ${opensAbove ? 'bottom' : 'top'}`;
      menu.style.setProperty('--plip-popover-offset', opensAbove ? '4px' : '-4px');
    };

    const handleOutsidePress = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || menu.contains(event.target) || anchor.contains(event.target)) return;
      setBookMenu(null);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setBookMenu(null);
      anchor.focus({ preventScroll: true });
    };

    positionMenu();
    menu.querySelector('button')?.focus({ preventScroll: true });
    scroller.addEventListener('scroll', positionMenu);
    window.addEventListener('resize', positionMenu);
    document.addEventListener('pointerdown', handleOutsidePress);
    document.addEventListener('keydown', handleEscape);
    return () => {
      scroller.removeEventListener('scroll', positionMenu);
      window.removeEventListener('resize', positionMenu);
      document.removeEventListener('pointerdown', handleOutsidePress);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [bookMenu, menuBook?.id, viewMode]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openEditDrawer = (book: BookMeta) => {
    setEditingBook(book);
    setEditTitle(book.title);
    setEditAuthor(formatBookAuthor(book.author));
    setEditGroup(formatShelfGroup(book.group));
    setEditCoverTheme(getCoverPalette(book.coverTheme).id);
    setEditCoverDataUrl(book.coverDataUrl);
    setBookMenu(null);
  };

  const handleCoverFileSelected = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const src = typeof reader.result === 'string' ? reader.result : '';
      if (!src) return;
      const img = new Image();
      img.onload = () => {
        const maxW = 480;
        const scale = img.width > maxW ? maxW / img.width : 1;
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          setEditCoverDataUrl(canvas.toDataURL('image/jpeg', 0.85));
        } else {
          setEditCoverDataUrl(src);
        }
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  };

  const heroBook = useMemo(() => {
    if (showPrivateShelf || manageMode || searchQuery.trim().length > 0 || visiblePool.length === 0) {
      return null;
    }
    return [...visiblePool].sort(
      (a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt)
    )[0];
  }, [visiblePool, showPrivateShelf, manageMode, searchQuery]);

  const handleSubmitPasteArticle = async () => {
    if (!pasteText.trim() || submittingPaste) return;
    setSubmittingPaste(true);
    setPasteError('');
    try {
      await onImportPastedArticle(pasteTitle, '', pasteText);
      setPasteTitle('');
      setPasteText('');
      setPasteDrawerOpen(false);
    } catch (error) {
      setPasteError(localizeNativeError(error));
    } finally {
      setSubmittingPaste(false);
    }
  };

  return (
    <div
      ref={shelfRef}
      className="plip-shelf-stage relative flex h-full flex-col overflow-hidden bg-[var(--plip-surface)]"
      onClick={() => {
        if (bookMenu) setBookMenu(null);
        if (importMenuOpen) setImportMenuOpen(false);
      }}
    >
      <header
        data-tauri-drag-region
        className="plip-page-gutter relative z-10 shrink-0 bg-[var(--plip-surface)]/92 pt-2.5 @[520px]/shelf:pt-3.5 page-desktop:pb-2.5 @[820px]/shelf:pt-4 backdrop-blur-md"
      >
        <div className="flex flex-col gap-0.5 page-desktop:flex-row page-desktop:items-center page-desktop:justify-between page-desktop:gap-2.5">
          <h1 className="sr-only page-desktop:not-sr-only shrink-0 text-[18.5px] font-bold tracking-tight text-[var(--plip-ink)]">
            {showPrivateShelf ? translate("私密书架") : translate("书架")}
          </h1>
          <div className="flex w-full page-desktop:w-auto items-center gap-2">
            <LibrarySearchBar
              inputProps={{
                type: 'text',
                enterKeyHint: 'done',
                value: searchQuery,
                onChange: (event) => setSearchQuery(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 &&
                    window.matchMedia('(pointer: coarse)').matches) {
                    event.currentTarget.blur();
                  }
                },
                placeholder: searchScope === 'shelf' ? translate("搜书名、作者…") : translate("搜全书库正文…"),
                'aria-label': searchScope === 'shelf' ? translate("搜索书架书名或作者") : translate("跨书库全文检索"),
              }}
              clearLabel={translate("清空搜索")}
              onClear={() => setSearchQuery('')}
              actions={
                <>
                  <button
                    type="button"
                    aria-pressed={searchScope === 'shelf'}
                    onClick={() => setSearchScope('shelf')}
                    className={`rounded-md px-2 py-0.5 font-medium transition cursor-pointer ${searchScope === 'shelf' ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs' : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'}`}
                  >
                    {translate("书名")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={searchScope === 'fulltext'}
                    onClick={() => setSearchScope('fulltext')}
                    className={`rounded-md px-2 py-0.5 font-medium transition cursor-pointer ${searchScope === 'fulltext' ? 'bg-[var(--plip-accent)] text-white shadow-2xs' : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'}`}
                  >
                    {translate("全文")}
                  </button>
                </>
              }
            />

            <div
              className="hidden page-desktop:flex relative items-center shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center overflow-hidden rounded-lg bg-[var(--plip-accent)] text-white">
                <button
                  onClick={onTriggerImport}
                  disabled={importing}
                  aria-label={translate("导入本地书籍")}
                  className="flex h-8 items-center gap-1.5 pl-3 pr-2 text-xs font-semibold transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-60 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{importing ? translate("解析中…") : translate("导入")}</span>
                </button>
                <span className="h-3.5 w-px bg-white/25" />
                <button
                  type="button"
                  onClick={() => setImportMenuOpen((v) => !v)}
                  aria-label={translate("粘贴文章导入")}
                  aria-expanded={importMenuOpen}
                  className="flex h-8 w-6.5 items-center justify-center transition hover:bg-[var(--plip-accent-hover)] cursor-pointer"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>
              </div>

              <PopoverPresence>{importMenuOpen && (
                <div className="absolute right-0 top-full mt-1.5 z-40 w-44 rounded-xl bg-[var(--plip-surface)]/96 p-1 shadow-[0_12px_32px_rgba(15,23,42,0.14)] backdrop-blur-2xl text-xs">
                  <button
                    onClick={() => {
                      setImportMenuOpen(false);
                      setPasteDrawerOpen(true);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                  >
                    <FilePlus2 className="h-3.5 w-3.5 text-[var(--plip-accent)] shrink-0" />
                    <span className="font-medium text-[var(--plip-ink)]">{translate("粘贴文章导入")}</span>
                  </button>
                </div>
              )}</PopoverPresence>
            </div>
          </div>
          <div className="flex items-center gap-2 px-1 leading-4 page-desktop:hidden">
            {manageMode ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (selectedIds.size === 0) return;
                    onDeleteBooks(Array.from(selectedIds));
                    setSelectedIds(new Set());
                    setManageMode(false);
                  }}
                  disabled={selectedIds.size === 0}
                  className="inline-flex h-9 min-w-11 items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium transition enabled:cursor-pointer enabled:text-red-600 enabled:hover:bg-red-500/8 enabled:active:bg-red-500/12 disabled:text-[var(--plip-ink-muted)] dark:enabled:text-red-400"
                >
                  <Trash2 className="size-4" />
                  <span>{selectedIds.size > 0 ? translate("删除 ({count})", { count: selectedIds.size }) : translate("删除")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setManageMode(false);
                    setSelectedIds(new Set());
                  }}
                  className="ml-auto inline-flex h-9 min-w-11 cursor-pointer items-center justify-center rounded-md px-1.5 text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft)] active:bg-[var(--plip-accent-soft)]"
                >
                  <span>{translate("完成")}</span>
                </button>
              </>
            ) : (
              <>
                <div className="relative flex items-center" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => setImportMenuOpen((v) => !v)}
                    disabled={importing}
                    aria-expanded={importMenuOpen}
                    className="inline-flex h-11 min-w-11 items-center gap-1.5 rounded-lg pr-1.5 text-[13px] leading-4 font-semibold text-[var(--plip-accent)] active:bg-[var(--plip-accent-soft)] disabled:opacity-60 cursor-pointer"
                  >
                    <CirclePlus className="size-4 shrink-0" aria-hidden="true" />
                    <span>{translate("新增")}</span>
                  </button>

                  <PopoverPresence>{importMenuOpen && (
                    <div className="absolute left-0 top-full mt-1 z-40 w-44 rounded-2xl bg-[var(--plip-surface)]/96 p-1.5 shadow-[0_14px_34px_rgba(15,23,42,0.16)] backdrop-blur-2xl text-xs">
                      <button
                        onClick={() => {
                          setImportMenuOpen(false);
                          onTriggerImport();
                        }}
                        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5 text-[var(--plip-accent)] shrink-0" />
                        <span className="font-medium text-[var(--plip-ink)]">{translate("导入本地电子书")}</span>
                      </button>
                      <button
                        onClick={() => {
                          setImportMenuOpen(false);
                          setPasteDrawerOpen(true);
                        }}
                        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                      >
                        <FilePlus2 className="h-3.5 w-3.5 text-[var(--plip-accent)] shrink-0" />
                        <span className="font-medium text-[var(--plip-ink)]">{translate("粘贴文章导入")}</span>
                      </button>
                    </div>
                  )}</PopoverPresence>
                </div>
                <button
                  type="button"
                  onClick={() => setManageMode(true)}
                  disabled={filteredBooks.length === 0 || (searchScope === 'fulltext' && Boolean(searchQuery.trim()))}
                  className="inline-flex h-11 min-w-11 items-center gap-1.5 rounded-lg px-1.5 text-[13px] leading-4 font-medium text-[var(--plip-ink-soft)] enabled:hover:bg-[var(--plip-surface-hover)] enabled:cursor-pointer disabled:opacity-40"
                >
                  <CheckCircle2 viewBox="64 64 896 896" className="size-4 shrink-0" aria-hidden="true" />
                  <span>{translate("批量")}</span>
                </button>
                <button
                  type="button"
                  onClick={onTogglePrivateShelf}
                  disabled={privateAuthPending}
                  aria-busy={privateAuthPending || undefined}
                  aria-label={showPrivateShelf ? translate("返回公开书架") : translate("私密书架")}
                  aria-pressed={showPrivateShelf}
                  className="ml-auto flex size-11 shrink-0 cursor-pointer items-center justify-end rounded-lg text-[var(--plip-ink-soft)] transition-colors hover:text-[var(--plip-accent)] aria-pressed:text-[var(--plip-accent)]"
                >
                  {showPrivateShelf
                    ? <Unlock viewBox="160 112 704 800" preserveAspectRatio="xMaxYMid meet" className="size-3.5" aria-hidden="true" />
                    : <Lock viewBox="160 112 704 800" preserveAspectRatio="xMaxYMid meet" className="size-3.5" aria-hidden="true" />}
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Scrollable Reading Room Body */}
      <div
        ref={shelfScrollRef}
        onScroll={(event) => { shelfScrollTop.current = event.currentTarget.scrollTop; }}
        className="plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-y-contain page-desktop:pt-1"
      >
        <div>
          {importStatus && (
            <div className="mb-5 flex items-center gap-2.5 rounded-xl bg-[var(--plip-accent-soft)] px-4 py-2.5 text-xs font-medium text-[var(--plip-accent)]">
              <div className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
              <span>{importStatus}</span>
            </div>
          )}

          {/* Cross-Book Full-Text Search Results Panel */}
          {libraryStatus === 'loading' ? (
            <p role="status" className="px-4 py-16 text-center text-sm text-[var(--plip-ink-soft)]">
              {translate("正在加载书架…")}
            </p>
          ) : libraryStatus === 'error' ? (
            <div className="px-4 py-16 text-center text-sm text-[var(--plip-ink-soft)]">
              <p role="status">{translate("书架加载失败")}</p>
              <button
                type="button"
                onClick={onRetryLibrary}
                className="mt-3 min-h-11 cursor-pointer rounded-lg bg-[var(--plip-surface-muted)] px-4 font-medium text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]"
              >
                {translate("重试")}
              </button>
            </div>
          ) : searchScope === 'fulltext' && searchQuery.trim().length > 0 ? (
            <div className="space-y-3 pb-12 pt-2">
              <div className="flex items-center justify-between text-xs text-[var(--plip-ink-muted)]">
                <span role="status">
                  {searchFailed ? translate("搜索失败，请稍后重试。") : searchingGlobal
                    ? translate("正在搜索当前书架…")
                    : translate("显示 {length} 处匹配「{value2}」", { length: globalHits.length, value2: searchQuery.trim() })}
                </span>
                <button
                  onClick={() => {
                    setSearchQuery('');
                    setSearchScope('shelf');
                  }}
                  className="text-[var(--plip-accent)] hover:underline cursor-pointer"
                >
                  {translate("返回书架")}
                </button>
              </div>

              {searchingGlobal || searchFailed ? null : globalHits.length === 0 ? (
                <div className="rounded-2xl bg-[var(--plip-surface-muted)]/40 py-16 text-center text-xs text-[var(--plip-ink-muted)]">
                  {translate("未在已导入书籍的正文中找到「{query}」", { query: searchQuery.trim() })}
                </div>
              ) : (
                <div className="divide-y divide-[var(--plip-border)] overflow-hidden rounded-2xl bg-[var(--plip-surface)]">
                  {globalHits.map((hit, idx) => {
                    const book = bookMap.get(hit.bookId);
                    if (!book) return null;
                    return (
                      <button
                        key={`${hit.bookId}-${hit.chapterIndex}-${hit.blockIndex}-${idx}`}
                        onClick={() => onOpenBook(book, {
                          chapterIndex: hit.chapterIndex,
                          blockIndex: hit.blockIndex,
                          textOffset: hit.textOffset,
                          searchQuery: searchQuery.trim(),
                        })}
                        className="flex w-full items-start gap-3.5 px-4 py-3.5 text-left transition hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                      >
                        <BookCover book={book} size="sm" className="!w-10 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <span className="font-bold text-[var(--plip-ink)]">《{book.title}》</span>
                            <span className="text-[var(--plip-accent)]">· {hit.chapterTitle}</span>
                          </div>
                          <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                            {hit.snippet}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Ultra-Compact Single-Row Resume Strip (~58px tall, zero oversized banners or duplicated stats) */}
              {heroBook && (
                <section
                  aria-label={translate("继续阅读")}
                  className="mb-4 flex items-center justify-between gap-3 rounded-xl bg-[var(--plip-surface-muted)]/60 px-3 py-2 @[520px]/shelf:px-3.5 @[520px]/shelf:py-2.5 transition hover:bg-[var(--plip-surface-hover)]"
                >
                  <button
                    type="button"
                    onClick={() => onOpenBook(heroBook)}
                    className="group flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
                  >
                    <BookCover
                      book={heroBook}
                      size="sm"
                      className="!w-7 !h-10 @[640px]/shelf:!w-8 @[640px]/shelf:!h-11 shrink-0 !rounded-[3px_5px_5px_3px]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="truncate text-[12.5px] @[520px]/shelf:text-[13.5px] font-semibold text-[var(--plip-ink)] group-hover:text-[var(--plip-accent)] transition-colors">
                          {heroBook.title}
                        </span>
                        <span className="hidden @[440px]/shelf:inline shrink-0 text-[11px] font-semibold tabular-nums text-[var(--plip-accent)]">
                          {heroBook.finished || heroBook.progress.percent >= 99
                            ? translate("已读完")
                            : `${heroBook.progress.percent.toFixed(1)}%`}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] @[640px]/shelf:text-[11px] text-[var(--plip-ink-muted)] min-w-0">
                        <span className="truncate">
                          {heroBook.toc[heroBook.progress.chapterIndex]?.title || formatBookAuthor(heroBook.author)}
                        </span>
                        <span className="hidden @[640px]/shelf:inline-block h-1 w-20 shrink-0 overflow-hidden rounded-full bg-[var(--plip-border-strong)]/70">
                          <span
                            className="block h-full rounded-full bg-[var(--plip-accent)]"
                            style={{
                              width: `${Math.min(100, Math.max(3, heroBook.progress.percent))}%`,
                            }}
                          />
                        </span>
                        <span className="@[440px]/shelf:hidden shrink-0 font-medium tabular-nums text-[var(--plip-accent)]">
                          {heroBook.finished || heroBook.progress.percent >= 99
                            ? translate("已读完")
                            : `${Math.round(heroBook.progress.percent)}%`}
                        </span>
                      </div>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      onClick={() => onListenBook(heroBook)}
                      title={translate("AI 接着听")}
                      aria-label={translate("AI 接着听")}
                      className="flex h-7 @[640px]/shelf:h-7.5 w-7 @[480px]/shelf:w-auto items-center justify-center gap-1 rounded-full @[640px]/shelf:rounded-lg bg-[var(--plip-surface)] @[480px]/shelf:px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)] transition cursor-pointer"
                    >
                      <Headphones className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
                      <span className="hidden @[480px]/shelf:inline">{translate("听书")}</span>
                    </button>
                    <button
                      onClick={() => onOpenBook(heroBook)}
                      className="flex h-7 @[640px]/shelf:h-7.5 items-center gap-1 rounded-full @[640px]/shelf:rounded-lg bg-[var(--plip-accent)] px-2.5 @[480px]/shelf:px-3 text-[11.5px] @[640px]/shelf:text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] transition cursor-pointer"
                    >
                      <BookOpen className="h-3.5 w-3.5 hidden @[480px]/shelf:inline" />
                      <span>{heroBook.progress.percent > 0 ? translate("继续") : translate("阅读")}</span>
                    </button>
                  </div>
                </section>
              )}

              <div className="mb-2 flex items-center justify-between gap-3 px-1 page-desktop:mb-3 page-desktop:gap-2 page-desktop:px-0">
                <div
                  className="plip-shelf-filters plip-no-scrollbar flex min-w-0 flex-1 items-center gap-3 overflow-x-auto overscroll-x-contain py-0.5 pr-3 page-desktop:gap-1.5 page-desktop:pr-0"
                  onClick={event => {
                    const button = event.target instanceof Element ? event.target.closest('button') : null;
                    if (button) {
                      selectedFilterRef.current = button;
                      revealShelfFilter(button);
                    }
                  }}
                >
                  <div className="flex shrink-0 items-center gap-1 page-desktop:hidden">
                    {(
                      [
                        { id: 'all', label: translate("全部") },
                        { id: 'reading', label: translate("在读") },
                        { id: 'finished', label: translate("已读完") },
                      ] as Array<{ id: ShelfTab; label: string }>
                    ).map((tab) => {
                      const active = activeTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setActiveTab(tab.id)}
                          className={`flex h-11 shrink-0 items-center justify-center rounded-md px-1 first:pl-0 text-[13px] leading-4 whitespace-nowrap transition cursor-pointer ${
                            active ? 'font-semibold text-[var(--plip-ink)]' : 'font-medium text-[var(--plip-ink-soft)]'
                          }`}
                        >
                          <span className="relative">
                            {tab.label}
                            {active && <span aria-hidden="true" className="absolute left-1/2 -bottom-1.5 h-0.5 w-3.5 -translate-x-1/2 rounded-full bg-[var(--plip-accent)]" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Refined macOS Segmented Tabs (>=640px) */}
                  <div className="hidden page-desktop:inline-flex shrink-0 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5">
                    {(
                      [
                        { id: 'all', label: translate("全部") },
                        { id: 'reading', label: translate("在读") },
                        { id: 'finished', label: translate("已读完") },
                      ] as Array<{ id: ShelfTab; label: string }>
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                          activeTab === tab.id
                            ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] font-semibold shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                            : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={onTogglePrivateShelf}
                    disabled={privateAuthPending}
                    aria-busy={privateAuthPending || undefined}
                    title={translate("切换公开书架与私密书架")}
                    className={`hidden page-desktop:flex shrink-0 items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                      showPrivateShelf
                        ? 'bg-violet-500/14 text-violet-600 dark:text-violet-400'
                        : 'text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                    }`}
                  >
                    {showPrivateShelf ? (
                      <Unlock className="h-3.5 w-3.5" />
                    ) : (
                      <Lock className="h-3.5 w-3.5" />
                    )}
                    <span>{translate("私密")}{privateCount > 0 ? ` (${privateCount})` : ''}</span>
                  </button>

                  {groups.length > 1 && (
                    <div className="flex shrink-0 items-center gap-2 page-desktop:ml-0.5 page-desktop:gap-1 page-desktop:border-l page-desktop:border-[var(--plip-border)] page-desktop:pl-2">
                      {[null, ...groups].map((grp) => (
                        <button
                          key={grp ?? ""}
                          aria-pressed={activeGroup === grp}
                          onClick={() => setActiveGroup(grp)}
                          className={`rounded-lg px-2 py-1 text-[11.5px] @[640px]/shelf:text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                            activeGroup === grp
                              ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] font-semibold'
                              : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                          }`}
                        >
                          {grp === null ? translate("全部") : formatShelfGroup(grp)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Right-side compact controls */}
                <div className="ml-auto flex shrink-0 items-center gap-0 page-desktop:gap-3">
                  {manageMode ? (
                    <div className="hidden page-desktop:flex items-center gap-1.5">
                      <button
                        onClick={() => {
                          if (selectedIds.size === 0) return;
                          onDeleteBooks(Array.from(selectedIds));
                          setSelectedIds(new Set());
                          setManageMode(false);
                        }}
                        disabled={selectedIds.size === 0}
                        className="flex h-7.5 items-center gap-1 rounded-xl bg-red-500 px-3 text-xs font-medium text-white disabled:opacity-40 cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                        {translate("删除 ({count})", { count: selectedIds.size })}
                      </button>
                      <button
                        onClick={() => {
                          setManageMode(false);
                          setSelectedIds(new Set());
                        }}
                        className="h-7.5 rounded-xl px-3 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                      >
                        {translate("完成")}
                      </button>
                    </div>
                  ) : (
                    <>
                      <SelectMenu<SortBy>
                        label={translate("书架排序方式")}
                        value={sortBy}
                        onChange={setSortBy}
                        options={[
                          { value: 'recent', label: translate("最近阅读") },
                          { value: 'added', label: translate("最近导入") },
                          { value: 'progress', label: translate("阅读进度") },
                          { value: 'title', label: translate("按书名") },
                        ]}
                        comfortable
                        className="h-7 leading-4 @[640px]/shelf:h-7.5"
                      />
                      <button
                        onClick={() => setManageMode(true)}
                        disabled={filteredBooks.length === 0}
                        className="hidden page-desktop:inline-flex h-7.5 items-center rounded-xl px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] disabled:opacity-40"
                      >
                        {translate("整理")}
                      </button>
                    </>
                  )}

                  {/* Single-Tap Mobile View Toggle (<640px) */}
                  <button
                    type="button"
                    onClick={() => setViewMode((v) => (v === 'grid' ? 'list' : 'grid'))}
                    aria-label={viewMode === 'grid' ? translate("切换列表视图") : translate("切换网格视图")}
                    className="-mr-2 flex size-11 items-center justify-end rounded-lg pr-2 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] transition cursor-pointer page-desktop:hidden"
                  >
                    {viewMode === 'grid' ? (
                      <List viewBox="104 104 816 816" className="size-3.5" />
                    ) : (
                      <Grid2x2 viewBox="144 144 736 736" className="size-3.5" />
                    )}
                  </button>

                  {/* Desktop Grid/List Switch (>=640px) */}
                  <div className="hidden page-desktop:flex items-center rounded-xl bg-[var(--plip-surface-muted)] p-0.5">
                    <button
                      onClick={() => setViewMode('grid')}
                      aria-label={translate("网格视图")}
                      title={translate("网格视图")}
                      className={`flex h-6.5 w-6.5 items-center justify-center rounded-lg transition cursor-pointer ${
                        viewMode === 'grid'
                          ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs'
                          : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                      }`}
                    >
                      <Grid2x2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      onClick={() => setViewMode('list')}
                      aria-label={translate("列表视图")}
                      title={translate("列表视图")}
                      className={`flex h-6.5 w-6.5 items-center justify-center rounded-lg transition cursor-pointer ${
                        viewMode === 'list'
                          ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs'
                          : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                      }`}
                    >
                      <List className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              {books.length === 0 && !showPrivateShelf && activeTab === 'all' && !activeGroup && !searchQuery.trim() ? (
                <EmptyBookshelf />
              ) : filteredBooks.length === 0 ? (
                <div className="rounded-2xl py-16 px-4 text-center text-xs text-[var(--plip-ink-muted)]">
                  <p>
                    {showPrivateShelf && visiblePool.length === 0
                      ? translate("私密书架暂无书籍，可在任意书籍的「···」菜单中移入私密书架")
                      : translate("没有找到匹配的书籍")}
                  </p>
                  {onOpenOnlineSearch && !showPrivateShelf && searchQuery.trim() && (
                    <button
                      type="button"
                      onClick={() => onOpenOnlineSearch(searchQuery.trim())}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[var(--plip-accent-soft)] px-3.5 py-1.5 text-xs font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
                    >
                      <Search className="h-3.5 w-3.5" />
                      <span>{translate("去「ZLibrary 搜书」查找「{query}」", { query: searchQuery.trim() })}</span>
                    </button>
                  )}
                </div>
              ) : viewMode === 'grid' ? (
                <div key="grid" className="plip-motion-page plip-shelf-grid pb-10">
                  {filteredBooks.map((book) => {
                    const selected = selectedIds.has(book.id);
                    const pct = Math.round(book.progress.percent);
                    const isFinished = book.finished || pct >= 99;
                    const noteCount = annotationCounts[book.id] ?? 0;

                    return (
                      <div
                        key={book.id}
                        role="button"
                        tabIndex={0}
                        aria-label={translate("打开《{title}》", { title: book.title })}
                        onContextMenu={(e) => {
                          if (manageMode) return;
                          e.preventDefault();
                          e.stopPropagation();
                          const anchor = e.currentTarget.querySelector<HTMLButtonElement>('[data-book-menu-trigger]');
                          if (anchor) setBookMenu({ bookId: book.id, anchor });
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && e.target === e.currentTarget) {
                            if (manageMode) toggleSelect(book.id);
                            else onOpenBook(book);
                          }
                        }}
                        className="group relative flex flex-col"
                        onClick={() => {
                          if (manageMode) toggleSelect(book.id);
                          else onOpenBook(book);
                        }}
                      >
                        <div className="relative cursor-pointer">
                          <BookCover book={book} />

                          {!manageMode && (book.isPrivate || book.pinned) && (
                            <div className="pointer-events-none absolute top-2 left-2 z-[3] flex flex-col gap-1">
                              {book.isPrivate && (
                                <span role="img" aria-label={translate("私密")} className="grid size-5 place-items-center rounded-md bg-black/55 text-white">
                                  <Lock className="size-3" aria-hidden="true" />
                                </span>
                              )}
                              {book.pinned && (
                                <span role="img" aria-label={translate("置顶")} className="grid size-5 place-items-center rounded-md bg-[var(--plip-accent)] text-white">
                                  <Pin className="size-3" aria-hidden="true" />
                                </span>
                              )}
                            </div>
                          )}

                          {/* Unobtrusive Cover Progress: delicate hairline along bottom rim or crisp finished pill */}
                          {!manageMode && isFinished ? (
                            <div className="absolute bottom-2 left-2 z-[3] inline-flex items-center gap-0.5 rounded-md bg-emerald-600/85 px-1.5 py-0.5 text-[9.5px] font-semibold text-white backdrop-blur-xs">
                              <Check className="h-2.5 w-2.5" />
                              <span>{translate("已读完")}</span>
                            </div>
                          ) : !manageMode && pct > 0 ? (
                            <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[3] h-[3px] overflow-hidden rounded-b-[6px] bg-black/20">
                              <div
                                className="h-full bg-[var(--plip-accent)]"
                                style={{ width: `${Math.min(100, Math.max(4, pct))}%` }}
                              />
                            </div>
                          ) : null}

                          {manageMode && (
                            <div
                              className={`absolute top-2.5 right-2.5 z-[4] flex h-6 w-6 items-center justify-center rounded-full border-2 ${
                                selected
                                  ? 'border-[var(--plip-accent)] bg-[var(--plip-accent)] text-white'
                                  : 'border-white/90 bg-black/35 text-transparent'
                              }`}
                            >
                              <Check className="h-3.5 w-3.5" />
                            </div>
                          )}

                          {!manageMode && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setBookMenu(bookMenu?.bookId === book.id ? null : { bookId: book.id, anchor: e.currentTarget });
                              }}
                              aria-label={translate("《{title}》更多操作", { title: book.title })}
                              aria-expanded={bookMenu?.bookId === book.id}
                              aria-controls={bookMenu?.bookId === book.id ? bookMenuId : undefined}
                              data-book-menu-trigger
                              title={translate("更多操作")}
                              className="absolute top-2 right-2 z-[4] flex h-6.5 w-6.5 items-center justify-center rounded-full bg-black/42 text-white backdrop-blur-xs opacity-90 transition sm:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 hover:bg-black/68 cursor-pointer"
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>

                        <div className="mt-1.5 px-0.5 cursor-pointer">
                          <h3 className="line-clamp-2 text-[11.5px] @[480px]/shelf:text-[12.5px] font-medium leading-[1.35] text-[var(--plip-ink)] group-hover:text-[var(--plip-accent)] transition-colors">
                            {book.title}
                          </h3>
                          <p className="mt-0.5 truncate text-[10px] @[480px]/shelf:text-[10.5px] text-[var(--plip-ink-muted)]">
                            {isFinished ? (
                              <span>{translate("已读完")}</span>
                            ) : pct > 0 ? (
                              <span className="font-medium text-[var(--plip-accent)] tabular-nums">
                                {pct}%
                              </span>
                            ) : (
                              <span>{translate("未读")}</span>
                            )}
                            <span>{` · ${formatBookAuthor(book.author)}`}</span>
                            {noteCount > 0 ? <span>{translate(" · {noteCount} 笔记", { noteCount })}</span> : null}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div key="list" className="plip-motion-page">
                  {filteredBooks.map((book) => {
                    const selected = selectedIds.has(book.id);
                    const pct = Math.round(book.progress.percent);
                    const finished = book.finished || pct >= 99;
                    const author = formatBookAuthor(book.author);
                    return (
                      <div
                        key={book.id}
                        className="group flex items-center gap-1 rounded-lg px-1 transition hover:bg-[var(--plip-surface-hover)]/60 page-desktop:gap-3.5 page-desktop:px-4"
                      >
                        <button
                          type="button"
                          aria-label={translate("打开《{title}》", { title: book.title })}
                          aria-pressed={manageMode ? selected : undefined}
                          onClick={() => {
                            if (manageMode) toggleSelect(book.id);
                            else onOpenBook(book);
                          }}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-2.5 text-left page-desktop:gap-3.5 page-desktop:py-3"
                        >
                          {manageMode && (
                            <span
                              aria-hidden="true"
                              className={`grid size-5 shrink-0 place-items-center rounded-full border-2 ${
                                selected
                                  ? 'border-[var(--plip-accent)] bg-[var(--plip-accent)] text-white'
                                  : 'border-[var(--plip-border-strong)]'
                              }`}
                            >
                              {selected && <Check className="size-3" />}
                            </span>
                          )}
                          <BookCover book={book} size="sm" className="shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-start gap-1.5">
                              {book.pinned && <Pin className="mt-0.5 size-3 text-[var(--plip-accent)]" />}
                              {book.isPrivate && <Lock className="mt-0.5 size-3 text-violet-500" />}
                              <span className="line-clamp-2 min-w-0 text-sm leading-tight font-semibold [overflow-wrap:anywhere] group-hover:text-[var(--plip-accent)] page-desktop:line-clamp-1">
                                {book.title}
                              </span>
                            </span>
                            <span className="mt-1 block truncate text-[11px] leading-snug text-[var(--plip-ink-muted)] page-desktop:hidden">
                              {author}
                            </span>
                            <span className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[11px] leading-snug text-[var(--plip-ink-muted)] page-desktop:hidden">
                              <span className={pct > 0 || finished ? 'shrink-0 font-medium text-[var(--plip-accent)] tabular-nums' : 'shrink-0'}>
                                {finished ? translate("已读完") : pct > 0 ? `${pct}%` : translate("未读")}
                              </span>
                              {book.readingSeconds > 0 && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="truncate">{translate("已读 {duration}", { duration: formatDuration(book.readingSeconds) })}</span>
                                </>
                              )}
                            </span>
                            <span className="mt-0.5 hidden flex-wrap items-center gap-x-2.5 text-[11px] text-[var(--plip-ink-muted)] page-desktop:flex">
                              <span>{author}</span>
                              <span>{translate("{count} 章", { count: book.totalChapters })}</span>
                              <span>{formatCharCount(book.totalChars)}</span>
                              <span>{formatFileSize(book.fileSize)}</span>
                              {book.readingSeconds > 0 && (
                                <span>{translate("已读 {duration}", { duration: formatDuration(book.readingSeconds) })}</span>
                              )}
                            </span>
                          </span>
                          <span className="hidden shrink-0 flex-col items-end text-right page-desktop:flex">
                            <span className="text-xs font-semibold tabular-nums text-[var(--plip-accent)]">
                              {pct > 0 ? `${pct}%` : translate("未开始")}
                            </span>
                            <span className="text-[10px] text-[var(--plip-ink-muted)]">
                              {formatRelativeTime(book.lastReadAt)}
                            </span>
                          </span>
                        </button>
                        {!manageMode && (
                          <div className="flex shrink-0 items-center page-desktop:gap-1.5">
                            <button
                              type="button"
                              onClick={() => onOpenMindMap(book)}
                              className="hidden rounded-lg px-2.5 py-1.5 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] cursor-pointer page-desktop:block"
                            >
                              {translate("导图")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setDetailBook(book)}
                              className="hidden rounded-lg px-2.5 py-1.5 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer page-desktop:block"
                            >
                              {translate("详情")}
                            </button>
                            <button
                              type="button"
                              onClick={() => onListenBook(book)}
                              aria-label={translate("AI 听书：{title}", { title: book.title })}
                              title={translate("听书")}
                              className="group/listen grid size-11 cursor-pointer place-items-center rounded-xl text-[var(--plip-accent)] transition page-desktop:flex page-desktop:h-auto page-desktop:w-auto page-desktop:gap-1 page-desktop:bg-[var(--plip-accent-soft)] page-desktop:px-3 page-desktop:py-1.5 page-desktop:text-xs page-desktop:font-medium page-desktop:hover:bg-[var(--plip-accent)] page-desktop:hover:text-white"
                            >
                              <span className="grid size-8 place-items-center rounded-xl bg-[var(--plip-accent-soft)] group-active/listen:bg-[var(--plip-accent)] group-active/listen:text-white page-desktop:contents">
                                <Headphones className="size-[18px] page-desktop:size-3.5" />
                              </span>
                              <span className="hidden page-desktop:inline">{translate("听书")}</span>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => setBookMenu(bookMenu?.bookId === book.id ? null : { bookId: book.id, anchor: e.currentTarget })}
                              aria-label={translate("《{title}》更多操作", { title: book.title })}
                              aria-expanded={bookMenu?.bookId === book.id}
                              aria-controls={bookMenu?.bookId === book.id ? bookMenuId : undefined}
                              title={translate("更多操作")}
                              className="grid size-11 cursor-pointer place-items-center rounded-xl text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] aria-expanded:bg-[var(--plip-surface-hover)] page-desktop:hidden"
                            >
                              <MoreHorizontal className="size-[18px]" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <PopoverPresence>{menuBook && (
        <div
          ref={bookMenuRef}
          id={bookMenuId}
          role="group"
          aria-label={translate("书籍操作")}
          onClick={(e) => e.stopPropagation()}
          className="absolute z-40 w-44 overflow-y-auto overscroll-contain rounded-2xl bg-[var(--plip-surface)]/96 p-1.5 shadow-[var(--plip-shadow-lg)] backdrop-blur-2xl text-xs"
        >
          <button
            onClick={() => {
              setDetailBook(menuBook);
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            <Info className="h-3.5 w-3.5 text-[var(--plip-ink-soft)]" />
            <span>{translate("书籍详情与目录")}</span>
          </button>
          <button
            onClick={() => {
              onOpenMindMap(menuBook);
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            <GitBranch className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
            <span>{translate("全书大纲 / 思维导图")}</span>
          </button>
          <button
            onClick={() => {
              onListenBook(menuBook);
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[var(--plip-accent)] font-medium hover:bg-[var(--plip-accent-soft)] cursor-pointer"
          >
            <Headphones className="h-3.5 w-3.5" />
            <span>{translate("开始 AI 听书")}</span>
          </button>
          <button
            onClick={() => {
              onUpdateBook(menuBook.id, { pinned: !menuBook.pinned });
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            <Pin className="h-3.5 w-3.5 text-[var(--plip-ink-soft)]" />
            <span>{menuBook.pinned ? translate("取消置顶") : translate("置顶此书")}</span>
          </button>
          <button
            onClick={() => {
              onUpdateBook(menuBook.id, { finished: !menuBook.finished });
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
            <span>{menuBook.finished ? translate("标为在读") : translate("标记已读完")}</span>
          </button>
          <button
            onClick={() => {
              onUpdateBook(menuBook.id, { isPrivate: !menuBook.isPrivate });
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            {menuBook.isPrivate ? (
              <Eye className="h-3.5 w-3.5 text-[var(--plip-ink-soft)]" />
            ) : (
              <EyeOff className="h-3.5 w-3.5 text-[var(--plip-ink-soft)]" />
            )}
            <span>{menuBook.isPrivate ? translate("移出私密书架") : translate("移入私密书架")}</span>
          </button>
          <button
            onClick={() => openEditDrawer(menuBook)}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            <FolderPlus className="h-3.5 w-3.5 text-[var(--plip-ink-soft)]" />
            <span>{translate("分组与编辑信息")}</span>
          </button>
          <button
            onClick={() => {
              onExportBookNotes(menuBook);
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            <FileText className="h-3.5 w-3.5 text-[var(--plip-ink-soft)]" />
            <span>{translate("导出本书笔记")}</span>
          </button>
          <div className="my-1 h-px bg-[var(--plip-border)]" />
          <button
            onClick={() => {
              onDeleteBooks([menuBook.id]);
              setBookMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-red-500 hover:bg-red-500/10 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{translate("移出书架")}</span>
          </button>
        </div>
      )}</PopoverPresence>

      {/* Paste Article Drawer */}
      <MotionPresence>{pasteDrawerOpen && (
        <Drawer label={translate("粘贴文章导入")} onClose={() => setPasteDrawerOpen(false)} width="sm:max-w-lg">
          <DrawerHeader title={translate("粘贴文章导入")} onClose={() => setPasteDrawerOpen(false)}
            icon={<FilePlus2 className="size-4 shrink-0 text-[var(--plip-accent)]" />} />
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
            <input
              value={pasteTitle}
              readOnly={submittingPaste}
              onChange={(e) => setPasteTitle(e.target.value)}
              placeholder={translate("文章标题（留空则自动取首行）")}
              className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3.5 py-2.5 text-xs outline-none focus:border-[var(--plip-accent)]/60 focus:bg-[var(--plip-surface)] transition"
            />

            <textarea
              value={pasteText}
              readOnly={submittingPaste}
              onChange={(e) => setPasteText(e.target.value)}
              rows={8}
              placeholder={translate("在此粘贴文章正文内容，自动排版并支持划线、记想法与 AI 听书…")}
              data-drawer-autofocus
              className="w-full resize-none rounded-xl bg-[var(--plip-surface-muted)]/40 p-3.5 text-xs leading-relaxed outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] focus:bg-[var(--plip-surface)] transition"
            />

            {pasteError && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {translate("导入文章失败：{message}", { message: pasteError })}
              </p>
            )}

            <div className="flex items-center justify-between text-xs pt-0.5">
              <span className="text-[var(--plip-ink-muted)] tabular-nums">
                {translate("已输入 {count} 字", { count: pasteText.trim().length })}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setPasteDrawerOpen(false)}
                  className="rounded-xl px-3.5 py-1.5 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] transition cursor-pointer"
                >
                  {translate("取消")}
                </button>
                <button
                  onClick={handleSubmitPasteArticle}
                  disabled={!pasteText.trim() || submittingPaste}
                  className="rounded-xl bg-[var(--plip-accent)] px-4.5 py-1.5 font-semibold text-white hover:bg-[var(--plip-accent-hover)] disabled:opacity-40 transition cursor-pointer"
                >
                  {submittingPaste ? translate("生成中…") : translate("加入书架")}
                </button>
              </div>
            </div>
          </div>
        </Drawer>
      )}</MotionPresence>

      {/* Book Detail Drawer */}
      <MotionPresence>{detailBook && (
        <Drawer label={translate("书籍详情")} onClose={() => setDetailBook(null)} width="sm:max-w-lg">
          <div className="flex shrink-0 items-start gap-4 border-b border-[var(--plip-border)] px-4 sm:px-5 py-4">
            <BookCover book={detailBook} size="md" className="!w-20 sm:!w-24 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <h2 className="min-w-0 text-base sm:text-lg font-bold leading-snug [overflow-wrap:anywhere]">{detailBook.title}</h2>
                <DrawerCloseButton onClose={() => setDetailBook(null)} />
              </div>
              <p className="mt-1 text-xs text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">{formatBookAuthor(detailBook.author)}</p>
              <div className="mt-2.5 flex flex-wrap gap-1.5 text-[11px] text-[var(--plip-ink-muted)]">
                <span className="rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5 uppercase">
                  {detailBook.format}
                </span>
                <span className="rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5">
                  {formatCharCount(detailBook.totalChars)}
                </span>
                {detailBook.fileSize > 0 && (
                  <span className="rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5">
                    {formatFileSize(detailBook.fileSize)}
                  </span>
                )}
                <span className="rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5">
                  {translate("约 {minutes} 分钟", { minutes: Math.max(1, Math.round(detailBook.totalChars / 320)) })}
                </span>
                <span className="rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5 tabular-nums">
                  {Math.round(detailBook.progress.percent)}%
                </span>
              </div>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5 py-4 space-y-4 text-xs">
            {detailBook.description && (
              <div>
                <h4 className="mb-1 font-semibold text-[var(--plip-ink-muted)]">{translate("简介")}</h4>
                <p className="leading-relaxed text-[var(--plip-ink-soft)]">
                  {detailBook.description}
                </p>
              </div>
            )}

            <div>
              <div className="mb-2 flex items-center justify-between">
                <h4 className="font-semibold text-[var(--plip-ink-muted)]">
                  {translate("目录（共 {count} 章）", { count: detailBook.totalChapters })}
                </h4>
                <button
                  onClick={() => {
                    const target = detailBook;
                    setDetailBook(null);
                    onOpenMindMap(target);
                  }}
                  className="flex items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
                >
                  <GitBranch className="h-3 w-3" />
                  <span>{translate("思维导图")}</span>
                </button>
              </div>
              <div className="max-h-52 overflow-y-auto rounded-xl divide-y divide-[var(--plip-border)]">
                {detailBook.toc.slice(0, 40).map((item) => (
                  <button
                    key={item.index}
                    onClick={() => {
                      const target = detailBook;
                      setDetailBook(null);
                      onOpenBook(target, { chapterIndex: item.index });
                    }}
                    className="flex w-full items-center justify-between px-3.5 py-2 text-left hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                  >
                    <span className="truncate">{item.title}</span>
                    <span className="shrink-0 text-[10px] text-[var(--plip-ink-muted)] tabular-nums">
                      {formatCharCount(item.charCount)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="grid shrink-0 grid-cols-2 gap-2.5 border-t border-[var(--plip-border)] p-4">
            <button
              onClick={() => {
                const target = detailBook;
                setDetailBook(null);
                onListenBook(target);
              }}
              className="flex items-center justify-center gap-1.5 rounded-xl bg-[var(--plip-surface)] py-2.5 text-xs font-semibold text-[var(--plip-ink)] hover:text-[var(--plip-accent)] transition cursor-pointer"
            >
              <Headphones className="h-4 w-4 text-[var(--plip-accent)]" />
              <span>{translate("AI 听书")}</span>
            </button>
            <button
              onClick={() => {
                const target = detailBook;
                setDetailBook(null);
                onOpenBook(target);
              }}
              className="flex items-center justify-center gap-1.5 rounded-xl bg-[var(--plip-accent)] py-2.5 text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] transition cursor-pointer"
            >
              <BookOpen className="h-4 w-4" />
              <span>{detailBook.progress.percent > 0 ? translate("继续阅读") : translate("开始阅读")}</span>
            </button>
          </div>
        </Drawer>
      )}</MotionPresence>

      {/* Edit Book Drawer */}
      <MotionPresence>{editingBook && (
        <Drawer label={translate("编辑书籍信息")} onClose={() => setEditingBook(null)} width="sm:max-w-md">
          <DrawerHeader title={translate("编辑书籍信息")} onClose={() => setEditingBook(null)} />
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5">
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-[var(--plip-ink-soft)]">{translate("书名")}</label>
                <input
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:border-[var(--plip-accent)]/60 focus:bg-[var(--plip-surface)] transition"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--plip-ink-soft)]">{translate("作者")}</label>
                <input
                  value={editAuthor}
                  onChange={(e) => setEditAuthor(e.target.value)}
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:border-[var(--plip-accent)]/60 focus:bg-[var(--plip-surface)] transition"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--plip-ink-soft)]">{translate("书架分组")}</label>
                <input
                  value={editGroup}
                  onChange={(e) => setEditGroup(e.target.value)}
                  placeholder={translate("例如：默认书架、文学小说、历史传记")}
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:border-[var(--plip-accent)]/60 focus:bg-[var(--plip-surface)] transition"
                />
              </div>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[var(--plip-ink-soft)]">{translate("封面与色系")}</label>
                  <div className="flex items-center gap-2">
                    {editCoverDataUrl && (
                      <button
                        type="button"
                        onClick={() => setEditCoverDataUrl(undefined)}
                        className="text-[11px] text-[var(--plip-ink-muted)] hover:text-red-500 cursor-pointer"
                      >
                        {translate("移除图片")}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => coverUploadRef.current?.click()}
                      className="flex items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
                    >
                      <ImagePlus className="h-3 w-3" />
                      <span>{translate("上传封面")}</span>
                    </button>
                    <input
                      ref={coverUploadRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleCoverFileSelected(f);
                        e.target.value = '';
                      }}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-3 rounded-xl bg-[var(--plip-surface-muted)]/60 p-3">
                  <BookCover
                    book={{
                      title: editTitle || editingBook.title,
                      author: editAuthor || editingBook.author,
                      format: editingBook.format,
                      coverTheme: editCoverTheme || editingBook.coverTheme,
                      coverDataUrl: editCoverDataUrl,
                    }}
                    size="sm"
                    className="!w-12 !h-16 shrink-0"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {COVER_PALETTES.map((pal) => (
                      <button
                        key={pal.id}
                        type="button"
                        onClick={() => {
                          setEditCoverDataUrl(undefined);
                          setEditCoverTheme(pal.id);
                        }}
                        aria-label={pal.id}
                        className={`h-6 w-6 rounded-lg transition hover:scale-110 cursor-pointer ${
                          !editCoverDataUrl && editCoverTheme === pal.id
                            ? 'ring-2 ring-[var(--plip-accent)] ring-offset-1'
                            : ''
                        }`}
                        style={{ background: pal.bg }}
                      />
                    ))}
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setEditingBook(null)}
                className="rounded-xl px-4 py-1.5 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] transition cursor-pointer"
              >
                {translate("取消")}
              </button>
              <button
                onClick={() => {
                  onUpdateBook(editingBook.id, {
                    title: editTitle.trim() || editingBook.title,
                    author: editAuthor.trim() === formatBookAuthor(editingBook.author)
                      ? editingBook.author
                      : editAuthor.trim() || editingBook.author,
                    group: editGroup.trim() === formatShelfGroup(editingBook.group)
                      ? editingBook.group || '默认书架'
                      : editGroup.trim() || '默认书架',
                    coverTheme: editCoverTheme || editingBook.coverTheme,
                    coverDataUrl: editCoverDataUrl ?? null,
                  });
                  setEditingBook(null);
                }}
                className="rounded-xl bg-[var(--plip-accent)] px-5 py-1.5 text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] transition cursor-pointer"
              >
                {translate("保存")}
              </button>
            </div>
          </div>
        </Drawer>
      )}</MotionPresence>
    </div>
  );
}
