import { MotionPresence, PopoverPresence } from '../common/MotionPresence';
import { formatBookAuthor, formatShelfGroup } from '../../lib/i18n/libraryLabels';
import { useLocale, translate } from '../../lib/i18n';
import { Drawer, DrawerCloseButton, DrawerHeader } from '../common/Drawer';
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { wholeBookTranslationManager } from '../../lib/ai/wholeBookTranslationManager';
import {
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  Eye,
  EyeOff,
  FileText,
  FolderPlus,
  GitBranch,
  Grid2x2,
  Headphones,
  ImagePlus,
  Info,
  List,
  Lock,
  Pin,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
  Unlock,
} from '../icons/IconfontIcons';
import type { BookMeta, BookMetaUpdate, CollectionMeta, DailyReadingStats, ReaderDestination } from '../../types/book';
import { COVER_PALETTES, getCoverPalette } from '../../lib/parsers/coverGenerator';
import { useLibraryTextSearch } from '../../hooks/useLibraryTextSearch';
import { type YoutubeCaptionTrack, type YoutubeChannelPlaylist } from '../../lib/native/youtube';
import type { YoutubePlaylistInfo, YoutubeSourceKind, YoutubeSubscribedChannel } from '../../lib/native/youtubeSource';
import { BookCover } from '../common/BookCover';
import { YoutubeIcon } from '../icons/YoutubeIcon';
import { SelectMenu } from '../common/SelectMenu';
import { LibrarySearchBar } from './LibrarySearchBar';
import { EmptyBookshelf } from './EmptyBookshelf';
import { PendingShelfBook, ShelfBookCard, ShelfBookRow, type PendingBookImport } from './ShelfBookCards';
import { CollectionCard } from './CollectionCard';
import { CollectionPendingList } from './CollectionPendingList';
import { useListTransition } from '../../hooks/useListTransition';
import { audiobookEnabledOnThisDevice } from '../../lib/native/mobileFeatures';

const YoutubeImportDrawer = lazy(() =>
  import('./YoutubeImportDrawer').then((m) => ({ default: m.YoutubeImportDrawer })),
);
import {
  formatCharCount,
  formatFileSize,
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
  pendingImports: readonly PendingBookImport[];
  onOpenOnlineSearch?: (initialQuery: string) => void;
  /** Phone tab bar has no news tab; the shelf header links to it. */
  onOpenNews?: () => void;
  onTriggerImport: () => void;
  onImportYoutube: (url: string, track: YoutubeCaptionTrack | null, onStage: (status: string) => void) => Promise<void>;
  onOpenBook: (book: BookMeta, destination?: ReaderDestination) => void;
  onOpenMindMap: (book: BookMeta) => void;
  onListenBook: (book: BookMeta) => void;
  onDeleteBooks: (bookIds: string[]) => void;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
  onExportBookNotes: (book: BookMeta) => void;
  onOpenStatsProfile: () => void;
  /** Collections group books and videos together; the shelf shows them as cards. */
  collections: CollectionMeta[];
  onDeleteCollection: (collectionId: string) => void;
  onToggleBookInCollection: (bookId: string, collectionId: string, member: boolean) => void;
  /** Resolve a YouTube playlist / channel URL into a listing. */
  onFetchYoutubePlaylist: (url: string) => Promise<YoutubePlaylistInfo>;
  /** Create a collection from a YouTube listing and return its id. */
  onCreateYoutubeCollection: (info: YoutubePlaylistInfo, kind: YoutubeSourceKind) => Promise<string>;
  /** Import YouTube videos into an existing collection. */
  onImportCollectionItems: (videoIds: string[], collectionId: string) => Promise<void>;
  /** Import one YouTube video into a collection. */
  onImportCollectionVideo: (videoId: string, collectionId: string) => Promise<void>;
  /** Re-list a YouTube collection so its pending videos show up again. */
  onRefreshCollection: (collectionId: string) => Promise<void>;
  /** Read the channels the signed-in YouTube account subscribes to. */
  onFetchYoutubeSubscriptions: () => Promise<YoutubeSubscribedChannel[]>;
  /** Turn a subscribed channel into a collection. */
  onCreateChannelCollection: (channel: YoutubeSubscribedChannel) => Promise<void>;
  /** Search YouTube for channels. */
  onSearchYoutubeChannels: (query: string) => Promise<YoutubeSubscribedChannel[]>;
  /** The playlists a channel publishes. */
  onFetchYoutubeChannelPlaylists: (url: string) => Promise<YoutubeChannelPlaylist[]>;
  /** Open the in-app YouTube sign-in window. */
  onOpenYoutubeLogin: () => Promise<boolean>;
  /** Lift the YouTube session from the browser. */
  onImportYoutubeCookies: (browser?: string) => Promise<{ browser: string; signedIn: boolean }>;
  /** Report a finished import to the user. */
  onToast?: (message: string) => void;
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

export const BookshelfView = memo(function BookshelfView({
  books,
  showPrivateShelf,
  privateAuthPending,
  onTogglePrivateShelf,
  libraryRevision,
  libraryStatus,
  onRetryLibrary,
  annotationCounts,
  importing,
  pendingImports,
  onOpenOnlineSearch,
  onOpenNews,
  onTriggerImport,
  onImportYoutube,
  onOpenBook,
  onOpenMindMap,
  onListenBook,
  onDeleteBooks,
  onUpdateBook,
  onExportBookNotes,
  collections,
  onDeleteCollection,
  onToggleBookInCollection,
  onFetchYoutubePlaylist,
  onCreateYoutubeCollection,
  onImportCollectionItems,
  onImportCollectionVideo,
  onRefreshCollection,
  onFetchYoutubeSubscriptions,
  onCreateChannelCollection,
  onSearchYoutubeChannels,
  onFetchYoutubeChannelPlaylists,
  onOpenYoutubeLogin,
  onImportYoutubeCookies,
  onToast,
}: BookshelfViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchScope, setSearchScope] = useState<SearchScope>('shelf');

  const [activeTab, setActiveTab] = useState<ShelfTab>('all');
  const locale = useLocale();
  const [activeGroup, setActiveGroup] = useState<string | null>(null);
  const [activeCollectionId, setActiveCollectionId] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SortBy>('recent');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [sessionImportBookIds, setSessionImportBookIds] = useState<ReadonlySet<string>>(() => new Set());
  const visibleImports = showPrivateShelf ? [] : pendingImports;
  const showingTextResults = searchScope === 'fulltext' && Boolean(searchQuery.trim());
  const currentMinute = Math.floor(Date.now() / 60_000);
  const [manageMode, setManageMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bookMenu, setBookMenu] = useState<{ bookId: string; anchor: HTMLElement } | null>(null);
  const bookMenuId = useId();
  const shelfRef = useRef<HTMLDivElement>(null);
  const shelfScrollRef = useRef<HTMLDivElement>(null);
  const shelfScrollTop = useRef(0);
  const selectedFilterRef = useRef<HTMLButtonElement | null>(null);
  const bookMenuRef = useRef<HTMLDivElement>(null);
  const [detailBook, setDetailBook] = useState<BookMeta | null>(null);
  const [editingBook, setEditingBook] = useState<BookMeta | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editAuthor, setEditAuthor] = useState('');
  const [editGroup, setEditGroup] = useState('');
  const [editCoverTheme, setEditCoverTheme] = useState('');
  const [editCoverDataUrl, setEditCoverDataUrl] = useState<string | undefined>(undefined);
  const coverUploadRef = useRef<HTMLInputElement>(null);

  // YouTube import drawer state (mounted lazily on first open so its chunk stays out of initial startup).
  const [youtubeDrawerOpen, setYoutubeDrawerOpen] = useState(false);
  const [youtubeDrawerMounted, setYoutubeDrawerMounted] = useState(false);
  useEffect(() => {
    if (youtubeDrawerOpen) setYoutubeDrawerMounted(true);
  }, [youtubeDrawerOpen]);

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

  useLayoutEffect(() => {
    const addedIds = pendingImports.flatMap(item => item.bookId ? [item.bookId] : []);
    if (!addedIds.length) return;
    setSessionImportBookIds(previous => {
      if (addedIds.every(id => previous.has(id))) return previous;
      return new Set([...previous, ...addedIds]);
    });
  }, [pendingImports]);

  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  const activeTranslations = useSyncExternalStore(
    wholeBookTranslationManager.subscribe,
    wholeBookTranslationManager.getActiveJobsSnapshot,
    wholeBookTranslationManager.getActiveJobsSnapshot,
  );
  const visibleBackgroundTranslations = useMemo(
    () => activeTranslations
      .map(job => ({ job, book: bookMap.get(job.bookId) }))
      .filter((entry): entry is { job: typeof activeTranslations[number]; book: BookMeta } =>
        entry.book !== undefined && Boolean(entry.book.isPrivate) === showPrivateShelf,
      ),
    [activeTranslations, bookMap, showPrivateShelf],
  );
  const privateCount = useMemo(() => books.filter((b) => b.isPrivate).length, [books]);
  const audiobookAllowed = audiobookEnabledOnThisDevice();
  const trackedImportIds = new Set(visibleImports.flatMap(item => item.bookId ? [item.bookId] : []));
  const savedImportBooks = new Map<string, BookMeta>();
  const shownSavedIds = new Set<string>();
  for (const item of visibleImports) {
    const book = item.saved && item.bookId ? bookMap.get(item.bookId) : undefined;
    if (!book || book.isPrivate || shownSavedIds.has(book.id)) continue;
    savedImportBooks.set(item.id, book);
    shownSavedIds.add(book.id);
  }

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

  // Collections group books across shelves; the shelf shows them as cards and
  // opening one narrows the grid down to its members.
  const collectionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    visiblePool.forEach((book) => {
      for (const id of book.collectionIds ?? []) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    });
    return counts;
  }, [visiblePool]);

  const activeCollection = useMemo(
    () => collections.find((collection) => collection.id === activeCollectionId) ?? null,
    [collections, activeCollectionId],
  );

  // Which of the collection's known videos already made it onto the shelf.
  const importedVideoIds = useMemo(() => {
    const ids = new Set<string>();
    visiblePool.forEach((book) => {
      if (book.youtubeVideoId) ids.add(book.youtubeVideoId);
    });
    return ids;
  }, [visiblePool]);

  // The collection block owns its own busy state so the shelf stays calm.
  const [collectionBusy, setCollectionBusy] = useState<string | null>(null);
  const [collectionError, setCollectionError] = useState('');
  const collectionAutoTried = useRef<string | null>(null);

  // The videos of the open collection that are not on the shelf yet.
  const collectionPending = useMemo(() => {
    if (!activeCollection) return [];
    return (activeCollection.pendingItems ?? []).filter(item => !importedVideoIds.has(item.videoId));
  }, [activeCollection, importedVideoIds]);

  const refreshCollectionVideos = useCallback(async () => {
    if (!activeCollection) return;
    setCollectionBusy('__refresh__');
    setCollectionError('');
    try {
      await onRefreshCollection(activeCollection.id);
    } catch (error) {
      setCollectionError(String(error));
    } finally {
      setCollectionBusy(null);
    }
  }, [activeCollection, onRefreshCollection]);

  const importCollectionVideo = useCallback(async (videoId: string) => {
    if (!activeCollection) return;
    setCollectionBusy(videoId);
    setCollectionError('');
    try {
      await onImportCollectionVideo(videoId, activeCollection.id);
    } catch (error) {
      setCollectionError(String(error));
    } finally {
      setCollectionBusy(null);
    }
  }, [activeCollection, onImportCollectionVideo]);

  const importAllCollectionVideos = useCallback(async () => {
    if (!activeCollection || !collectionPending.length) return;
    setCollectionBusy('__all__');
    setCollectionError('');
    try {
      await onImportCollectionItems(collectionPending.map(item => item.videoId), activeCollection.id);
    } catch (error) {
      setCollectionError(String(error));
    } finally {
      setCollectionBusy(null);
    }
  }, [activeCollection, collectionPending, onImportCollectionItems]);

  // An empty collection should fill itself: the source is often known even
  // when the videos were never listed, so try once without asking.
  useEffect(() => {
    if (!activeCollection || collectionAutoTried.current === activeCollection.id) return;
    if ((activeCollection.pendingItems ?? []).length) return;
    collectionAutoTried.current = activeCollection.id;
    void refreshCollectionVideos();
  }, [activeCollection, refreshCollectionVideos]);

  const titleOrder = useMemo(() => new Intl.Collator(locale), [locale]);
  const sortedBooks = useMemo(() => [...visiblePool].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    if (sortBy === 'added') return b.addedAt - a.addedAt;
    if (sortBy === 'progress') return b.progress.percent - a.progress.percent;
    if (sortBy === 'title') return titleOrder.compare(a.title, b.title);
    return (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt);
  }), [visiblePool, sortBy, titleOrder]);

  const filteredBooks = useMemo(() => {
    const q = searchScope === 'shelf' ? searchQuery.trim().toLowerCase() : '';
    return sortedBooks.filter((book) => {
      if (activeTab === 'reading' && (book.finished || book.progress.percent <= 0)) return false;
      if (activeTab === 'finished' && !book.finished && book.progress.percent < 99) return false;
      if (activeGroup !== null && (book.group || '默认书架') !== activeGroup) return false;
      if (activeCollectionId) {
        if (!(book.collectionIds ?? []).includes(activeCollectionId)) return false;
      } else if ((book.collectionIds ?? []).length) {
        // A book that belongs to a collection lives in that collection:
        // the shelf stays a list of loose books, and the collection card
        // is the way in.
        return false;
      }
      if (!q) return true;
      return (
        book.title.toLowerCase().includes(q) ||
        book.author.toLowerCase().includes(q) ||
        formatBookAuthor(book.author).toLowerCase().includes(q) ||
        book.fileName.toLowerCase().includes(q)
      );
    });
  }, [locale, sortedBooks, searchQuery, searchScope, activeTab, activeGroup, activeCollectionId]);
  const shelfBooks = trackedImportIds.size ? filteredBooks.filter(book => !trackedImportIds.has(book.id)) : filteredBooks;
  const canManageBooks = shelfBooks.length > 0 || savedImportBooks.size > 0;

  const menuBook = !manageMode && bookMenu
    ? shownSavedIds.has(bookMenu.bookId)
      ? bookMap.get(bookMenu.bookId)
      : shelfBooks.find((book) => book.id === bookMenu.bookId)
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

  const showBookMenu = useCallback((bookId: string, anchor: HTMLElement, toggle = true) => {
    setBookMenu((current) => toggle && current?.bookId === bookId ? null : { bookId, anchor });
  }, []);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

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
    if (showPrivateShelf || manageMode || activeTab !== 'all' || activeGroup !== null || searchQuery.trim() || visiblePool.length === 0) {
      return null;
    }
    // Keep a newly imported book in its shelf slot until it has a reading position.
    // Inserting a second copy above the grid would shift the completed cover.
    return visiblePool.reduce<BookMeta | null>((latest, book) => (
      (!sessionImportBookIds.has(book.id) || book.lastReadAt !== undefined) &&
      (!latest || (book.lastReadAt ?? book.addedAt) > (latest.lastReadAt ?? latest.addedAt)) ? book : latest
    ), null);
  }, [visiblePool, showPrivateShelf, manageMode, activeTab, activeGroup, searchQuery, sessionImportBookIds]);
  const resumeLabel = translate(heroBook?.lastReadAt || (heroBook?.progress.percent ?? 0) > 0 ? "继续阅读" : "最近导入");
  const resultsMotionRef = useListTransition<HTMLDivElement>(`${activeTab}|${activeGroup ?? ''}|${sortBy}`);
  const renderBook = (book: BookMeta, key: string, deferred = false) => {
    const props = {
      book, locale, manageMode, deferred, onOpenBook,
      selected: selectedIds.has(book.id),
      expandedMenuId: bookMenu?.bookId === book.id ? bookMenuId : undefined,
      onToggleSelect: toggleSelect,
      onBookMenu: showBookMenu,
    };
    return viewMode === 'list'
      ? <ShelfBookRow key={key} {...props} currentMinute={currentMinute} onShowDetails={setDetailBook}
          onOpenMindMap={onOpenMindMap} onListenBook={onListenBook} />
      : <ShelfBookCard key={key} {...props} noteCount={annotationCounts[book.id] ?? 0} />;
  };
  const importCards = visibleImports.flatMap(item => {
    // While the transcript is being made the card keeps the progress bar,
    // so the user sees the work without opening the reader.
    if (!item.saved || item.working) return [<PendingShelfBook key={`import:${item.id}`} item={item} list={viewMode === 'list'} />];
    const book = savedImportBooks.get(item.id);
    return book ? [renderBook(book, `import:${item.id}`)] : [];
  });
  // Collections are only listed while browsing the whole shelf: inside a
  // collection the user is looking at its members, not at the other groups.
  const collectionCards = (activeCollectionId || activeGroup || activeTab !== 'all' || searchQuery.trim())
    ? []
    : [
      ...collections.map((collection) => (
        <CollectionCard
          key={collection.id}
          collection={collection}
          count={collectionCounts.get(collection.id) ?? 0}
          active={false}
          onOpen={setActiveCollectionId}
          onDelete={onDeleteCollection}
        />
      )),
    ];

  return (
    <div
      ref={shelfRef}
      className="plip-shelf-stage relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)]"
      onClick={() => {
        if (bookMenu) setBookMenu(null);
      }}
    >
      <header
        data-tauri-drag-region
        className="plip-page-gutter relative z-10 shrink-0 pt-0.5 page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex flex-col gap-2 page-desktop:flex-row page-desktop:items-center page-desktop:justify-between page-desktop:gap-2.5">
          <div className="flex min-h-7 shrink-0 items-center">
            <h1 className="shrink-0 text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
              {showPrivateShelf ? translate("私密书架") : translate("书架")}
            </h1>
          </div>
          <div className="flex w-full min-w-0 items-center gap-2 page-desktop:gap-3">
            <LibrarySearchBar
              fluid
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

              {/* Every import source is its own button: no dropdown menu. */}
              <div
                className="hidden page-desktop:flex items-center gap-1.5 shrink-0"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  onClick={onTriggerImport}
                  disabled={importing}
                  aria-label={translate("导入本地书籍")}
                  className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-semibold text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-60 cursor-pointer"
                >
                  <BookOpen className="h-3.5 w-3.5" />
                  <span>{importing ? translate("解析中…") : translate("导入书籍")}</span>
                </button>
                {/* The online sources live in one drawer: they are peers, and a
                    row of three loud buttons would out-shout the shelf. */}
                <button
                  type="button"
                  onClick={() => setYoutubeDrawerOpen(true)}
                  aria-label={translate('导入 YouTube')}
                  title={translate('导入 YouTube')}
                  className="flex size-8 items-center justify-center rounded-md text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface)] hover:text-[var(--plip-ink)] cursor-pointer"
                >
                  <YoutubeIcon className="h-4.5 w-4.5" />
                </button>
              </div>
          </div>
          <div className="flex items-center gap-2 ps-1 leading-4 page-desktop:hidden">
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
                  className="inline-flex h-9 min-w-11 items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium transition enabled:cursor-pointer enabled:text-[var(--plip-danger)] enabled:hover:bg-[var(--plip-danger-soft)] enabled:active:bg-[var(--plip-danger-soft)] disabled:text-[var(--plip-ink-muted)]"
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
                <button
                  type="button"
                  onClick={() => {
                    onTriggerImport();
                  }}
                  disabled={importing}
                  aria-label={translate("导入本地书籍")}
                  className="inline-flex h-11 min-w-11 items-center gap-1.5 rounded-lg pr-1.5 text-[13px] leading-4 font-semibold text-[var(--plip-accent)] active:bg-[var(--plip-accent-soft)] disabled:opacity-60 cursor-pointer"
                >
                  <BookOpen className="size-4 shrink-0" aria-hidden="true" />
                  <span>{translate("导入书籍")}</span>
                </button>
                {/* The online sources live in one drawer: they are peers, and a
                    row of three loud buttons would out-shout the shelf. */}
                <button
                  type="button"
                  onClick={() => setYoutubeDrawerOpen(true)}
                  aria-label={translate('导入 YouTube')}
                  title={translate('导入 YouTube')}
                  className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition active:bg-[var(--plip-surface-hover)] cursor-pointer"
                >
                  <YoutubeIcon className="size-5 w-5" />
                </button>
                {onOpenOnlineSearch && (
                  <button
                    type="button"
                    onClick={() => onOpenOnlineSearch('')}
                    aria-label={translate("z-library 搜书")}
                    title={translate("z-library 搜书")}
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition active:bg-[var(--plip-surface-hover)] cursor-pointer"
                  >
                    <Search className="size-5" aria-hidden="true" />
                  </button>
                )}
                {onOpenNews && (
                  <button
                    type="button"
                    onClick={onOpenNews}
                    aria-label={translate('新闻')}
                    title={translate('新闻')}
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition active:bg-[var(--plip-surface-hover)] cursor-pointer"
                  >
                    <ScrollText className="size-5" aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setManageMode(true)}
                  disabled={!canManageBooks || showingTextResults}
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
                  className="ml-auto flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition-colors hover:text-[var(--plip-accent)] aria-pressed:text-[var(--plip-accent)]"
                >
                  {showPrivateShelf
                    ? <Unlock viewBox="160 112 704 800" className="size-3.5" aria-hidden="true" />
                    : <Lock viewBox="160 112 704 800" className="size-3.5" aria-hidden="true" />}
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
        className="plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-y-contain pt-1"
      >
        <div>
          {visibleBackgroundTranslations.length > 0 && (
            <div className="mb-3 space-y-2">
              {visibleBackgroundTranslations.map(({ job, book }) => (
                <div
                  key={`${job.bookId}|${job.engine}|${job.language}`}
                  className="flex items-center gap-3 rounded-xl bg-[var(--plip-surface)] px-3.5 py-2.5 text-xs shadow-[var(--plip-shadow-sm)] ring-1 ring-[var(--plip-border)]"
                >
                  <button
                    type="button"
                    onClick={() => onOpenBook(book)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                  >
                    <BookOpen className="size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-[var(--plip-ink)]">{book.title}</span>
                        <span className="shrink-0 text-[11px] text-[var(--plip-accent)]">
                          {translate('已完成 {completed}/{total} 章', {
                            completed: job.completed,
                            total: job.total,
                          })}
                        </span>
                      </div>
                      <div className="mt-1 h-1 overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                        <div
                          className="h-full rounded-full bg-[var(--plip-accent)] motion-safe:transition-[width]"
                          style={{ width: `${job.total > 0 ? Math.min(100, (job.completed / job.total) * 100) : 0}%` }}
                        />
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => wholeBookTranslationManager.pause(job.bookId, job.engine, job.language)}
                    className="shrink-0 cursor-pointer rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
                  >
                    {translate('暂停翻译')}
                  </button>
                </div>
              ))}
            </div>
          )}
          {importCards.length > 0 && (libraryStatus !== 'ready' || showingTextResults) && (
            <div className={viewMode === 'grid' ? 'plip-shelf-grid mb-3' : 'mb-3'}>
              {importCards}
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
          ) : showingTextResults ? (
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
                    const book = trackedImportIds.has(hit.bookId) && !shownSavedIds.has(hit.bookId) ? undefined : bookMap.get(hit.bookId);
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
              {heroBook && (
                <section
                  aria-label={resumeLabel}
                  className="plip-shelf-resume mb-4 flex items-center justify-between gap-3 rounded-xl px-3 py-2 @[520px]/shelf:px-3.5 @[520px]/shelf:py-2.5"
                >
                  <button
                    type="button"
                    onClick={() => onOpenBook(heroBook)}
                    className="group flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
                  >
                    <BookCover
                      book={heroBook}
                      size="sm"
                      className="!h-10 !w-7 shrink-0 @[640px]/shelf:!h-11 @[640px]/shelf:!w-8"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] font-semibold text-[var(--plip-ink)] transition-colors group-hover:text-[var(--plip-accent)] @[520px]/shelf:text-[13.5px]">
                        {heroBook.title}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] @[640px]/shelf:text-[11px] text-[var(--plip-ink-muted)] min-w-0">
                        <span className="truncate">
                          {heroBook.toc[heroBook.progress.chapterIndex]?.title || formatBookAuthor(heroBook.author)}
                        </span>
                        <span className="hidden @[640px]/shelf:inline-block h-1 w-20 shrink-0 overflow-hidden rounded-full bg-[var(--plip-border-strong)]/70">
                          <span
                            className="block h-full rounded-full bg-[var(--plip-accent)]"
                            style={{ width: `${Math.min(100, Math.max(0, heroBook.progress.percent))}%` }}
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
                    <span className="hidden @[440px]/shelf:inline me-1.5 whitespace-nowrap text-[11px] font-semibold tabular-nums text-[var(--plip-accent)]">
                      {heroBook.finished || heroBook.progress.percent >= 99
                        ? translate("已读完")
                        : `${heroBook.progress.percent.toFixed(1)}%`}
                    </span>
                    {audiobookAllowed && (
                    <button
                      type="button"
                      onClick={() => onListenBook(heroBook)}
                      title={translate("AI 接着听")}
                      aria-label={translate("AI 接着听")}
                      className="flex h-7 @[640px]/shelf:h-7.5 w-7 @[480px]/shelf:w-auto items-center justify-center gap-1 rounded-full @[640px]/shelf:rounded-lg bg-[var(--plip-surface)] @[480px]/shelf:px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)] transition cursor-pointer"
                    >
                      <Headphones className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
                      <span className="hidden @[480px]/shelf:inline">{translate("听书")}</span>
                    </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenBook(heroBook)}
                      className="plip-compact-action flex items-center justify-center gap-1 rounded-full bg-[var(--plip-accent)] px-2.5 text-[11.5px] font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] @[480px]/shelf:px-3 @[640px]/shelf:rounded-lg @[640px]/shelf:text-xs"
                    >
                      <BookOpen className="h-3.5 w-3.5 hidden @[480px]/shelf:inline" />
                      <span>{heroBook.progress.percent > 0 ? translate("继续") : translate("阅读")}</span>
                    </button>
                  </div>
                </section>
              )}

              {/* Opening a collection narrows the grid to its members. The
                  collection cards themselves live in the grid below. */}

              <div className="mb-2 flex items-center justify-between gap-3 page-desktop:mb-3 page-desktop:gap-2">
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
                  <div className="plip-shelf-status flex shrink-0 items-center gap-2 page-desktop:gap-3">
                    {([
                      { id: 'all', label: translate("全部") },
                      { id: 'reading', label: translate("在读") },
                      { id: 'finished', label: translate("已读完") },
                    ] as const).map(({ id, label }) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={activeTab === id}
                        onClick={() => setActiveTab(id)}
                        className="plip-shelf-status-tab"
                      >
                        <span>{label}</span>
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
                <div className="ml-auto flex shrink-0 items-center gap-1 page-desktop:gap-3">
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
                        disabled={!canManageBooks}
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
                    className="group flex size-11 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] page-desktop:hidden"
                  >
                    <span className="flex size-7 items-center justify-center rounded-lg transition-colors group-hover:bg-[var(--plip-surface-muted)] group-active:bg-[var(--plip-surface-hover)]">
                      {viewMode === 'grid' ? (
                        <List viewBox="104 104 816 816" className="size-3.5" />
                      ) : (
                        <Grid2x2 viewBox="144 144 736 736" className="size-3.5" />
                      )}
                    </span>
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

              {/* The collection bar sits above the shelf: it tells the user
                  where they are and offers the way back before the books. */}
              {activeCollection && (
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveCollectionId(null)}
                    aria-label={translate("返回合集")}
                    title={translate("返回合集")}
                    className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-full bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="truncate text-[15px] font-semibold text-[var(--plip-ink)]">
                    {activeCollection.title}
                  </span>
                  <span className="shrink-0 text-[12px] text-[var(--plip-ink-muted)]">
                    {collectionCounts.get(activeCollection.id) ?? 0} {translate("个条目")}
                  </span>
                  {collectionPending.length > 0 && (
                    <span className="shrink-0 text-[12px] text-[var(--plip-ink-muted)]">
                      · {collectionPending.length} {translate("个待导入")}
                    </span>
                  )}
                  <div className="ml-auto flex shrink-0 items-center gap-1.5">
                    {collectionPending.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void importAllCollectionVideos()}
                        disabled={collectionBusy !== null}
                        className="h-8 cursor-pointer rounded-full bg-[var(--plip-surface-muted)] px-3.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-60"
                      >
                        {collectionBusy === '__all__' ? translate("正在导入…") : translate("全部导入")}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void refreshCollectionVideos()}
                      disabled={collectionBusy !== null}
                      aria-label={translate("刷新")}
                      title={translate("刷新")}
                      className="grid size-8 cursor-pointer place-items-center rounded-full bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-60"
                    >
                      <RefreshCw className={collectionBusy === '__refresh__' ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
                    </button>
                  </div>
                </div>
              )}

              {importCards.length === 0 && books.length === 0 && collections.length === 0 && !showPrivateShelf && activeTab === 'all' && !activeGroup && !searchQuery.trim() ? (
                <EmptyBookshelf />
              ) : importCards.length === 0 && shelfBooks.length === 0 && collectionCards.length === 0 ? (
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
                      <span>{translate("去「z-library 搜书」查找「{query}」", { query: searchQuery.trim() })}</span>
                    </button>
                  )}
                </div>
              ) : (
                <div
                  key={viewMode}
                  ref={resultsMotionRef}
                  className={viewMode === 'grid' ? `plip-motion-page plip-shelf-grid ${activeCollection ? 'pb-3' : 'pb-10'}` : 'plip-motion-page'}
                >
                  {importCards}
                  {/* Collections sit in the grid next to the books: they are
                      the entry points that group those books together. */}
                  {collectionCards}
                  {shelfBooks.map((book, idx) => renderBook(book, book.id, idx + importCards.length >= 12))}
                </div>
              )}
            </>
          )}

          {/* The videos of a collection that are not on the shelf yet come
              after the books, so the shelf itself stays the focus. */}
          {activeCollection && (
            <section aria-label={translate("合集")} className="mb-3">
              <CollectionPendingList
                items={collectionPending}
                busy={collectionBusy}
                error={collectionError}
                hasKnownVideos={(activeCollection.pendingItems ?? []).length > 0}
                onImport={(videoId) => void importCollectionVideo(videoId)}
                onRefresh={() => void refreshCollectionVideos()}
              />
            </section>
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
          {audiobookAllowed && (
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
          )}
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
          {collections.length > 0 && (
            <div className="px-2.5 py-1.5">
              <div className="mb-1 text-[10px] font-medium text-[var(--plip-ink-muted)]">
                {translate("加入合集")}
              </div>
              <div className="flex flex-wrap gap-1">
                {collections.map((collection) => {
                  const member = (menuBook.collectionIds ?? []).includes(collection.id);
                  return (
                    <button
                      key={collection.id}
                      type="button"
                      aria-pressed={member}
                      onClick={() => {
                        onToggleBookInCollection(menuBook.id, collection.id, !member);
                        setBookMenu(null);
                      }}
                      className={`rounded-lg px-2 py-1 text-[11px] transition cursor-pointer ${
                        member
                          ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                          : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
                      }`}
                    >
                      {collection.title}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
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
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[var(--plip-danger)] hover:bg-[var(--plip-danger-soft)] cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{translate("移出书架")}</span>
          </button>
        </div>
      )}</PopoverPresence>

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

          <div className={`grid shrink-0 ${audiobookAllowed ? 'grid-cols-2' : 'grid-cols-1'} gap-2.5 border-t border-[var(--plip-border)] p-4`}>
            {audiobookAllowed && (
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
            )}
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
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:bg-[var(--plip-surface)] transition"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--plip-ink-soft)]">{translate("作者")}</label>
                <input
                  value={editAuthor}
                  onChange={(e) => setEditAuthor(e.target.value)}
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:bg-[var(--plip-surface)] transition"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--plip-ink-soft)]">{translate("书架分组")}</label>
                <input
                  value={editGroup}
                  onChange={(e) => setEditGroup(e.target.value)}
                  placeholder={translate("例如：默认书架、文学小说、历史传记")}
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:bg-[var(--plip-surface)] transition"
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
                        className="text-[11px] text-[var(--plip-ink-muted)] hover:text-[var(--plip-danger)] cursor-pointer"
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

      {/* One drawer for every YouTube source: video, collection, following. */}
      {youtubeDrawerMounted && (
        <Suspense fallback={null}>
          <YoutubeImportDrawer
            open={youtubeDrawerOpen}
            onClose={() => setYoutubeDrawerOpen(false)}
            onImportYoutube={onImportYoutube}
            onFetchPlaylist={onFetchYoutubePlaylist}
            onCreateCollection={onCreateYoutubeCollection}
            onImportCollectionItems={onImportCollectionItems}
            onFetchSubscriptions={onFetchYoutubeSubscriptions}
            onCreateChannelCollection={onCreateChannelCollection}
            onSearchChannels={onSearchYoutubeChannels}
            onFetchChannelPlaylists={onFetchYoutubeChannelPlaylists}
            onOpenLogin={onOpenYoutubeLogin}
            onImportCookies={onImportYoutubeCookies}
            onToast={onToast}
          />
        </Suspense>
      )}
    </div>
  );
});
