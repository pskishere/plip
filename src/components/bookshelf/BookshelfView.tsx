import { MotionPresence, PopoverPresence } from '../common/MotionPresence';
import { formatBookAuthor, formatShelfGroup } from '../../lib/i18n/libraryLabels';
import { useLocale, translate } from '../../lib/i18n';
import { Drawer, DrawerCloseButton, DrawerHeader } from '../common/Drawer';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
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
  Layers,
  List,
  LoaderCircle,
  Lock,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Unlock,
} from '../icons/IconfontIcons';
import type { BookMeta, BookMetaUpdate, CollectionMeta, DailyReadingStats, ReaderDestination } from '../../types/book';
import { COVER_PALETTES, getCoverPalette } from '../../lib/parsers/coverGenerator';
import { useLibraryTextSearch } from '../../hooks/useLibraryTextSearch';
import { BookCover } from '../common/BookCover';
import { YoutubeIcon } from '../icons/YoutubeIcon';
import { SelectMenu } from '../common/SelectMenu';
import { LibrarySearchBar } from './LibrarySearchBar';
import { EmptyBookshelf } from './EmptyBookshelf';
import { PendingShelfBook, ShelfBookCard, ShelfBookRow, type PendingBookImport } from './ShelfBookCards';
import { CollectionCard } from './CollectionCard';
import { CollectionPendingList } from './CollectionPendingList';
import {
  resolveCollectionProvider,
  resolvePluginDisplayName,
  type CollectionSourceProvider,
} from '../../core/plugins/sourceProtocol';
import type { ShelfMediaSourceHost } from '../../lib/media/shelfMediaSourceHost';
import { resolveShelfSourceEntries } from '../../core/plugins/sourceEntries';
import type { ExternalPluginSummary } from '../../lib/native/externalPluginBridge';
import { youtubeCollectionProvider } from '../../lib/media/youtube/collectionProvider';
import { useListTransition } from '../../hooks/useListTransition';
import { useExitTransition } from '../../hooks/useExitTransition';
import { cancelIosBackGesture } from '../../hooks/useIosBackGesture';
import { isIosDevice } from '../../lib/iosKeyboard';
import { triggerHaptic } from '../../lib/native/haptics';
import { isCoarsePointerMobile } from '../../lib/native/mobileNative';
import { isAndroidRuntime, isTauriApp } from '../../lib/native/tauriBridge';

const DEFAULT_COLLECTION_PROVIDERS: ReadonlyArray<CollectionSourceProvider<typeof YoutubeIcon>> = [
  youtubeCollectionProvider,
];
import {
  formatCharCount,
  formatFileSize,
} from '../../lib/utils';
import { bookMediaKeys, collectionSourcePluginId, mediaItemKey } from '../../lib/media/mediaSourceIdentity';

interface BookshelfViewProps {
  books: BookMeta[];
  showPrivateShelf: boolean;
  privateAuthPending: boolean;
  onTogglePrivateShelf: () => void;
  libraryRevision: number;
  libraryStatus: 'loading' | 'ready' | 'error';
  onRetryLibrary: () => void;
  dailyStats: DailyReadingStats[];
  importing: boolean;
  pendingImports: readonly PendingBookImport[];
  /**
   * Books whose files are downloading. A number is how much of that file has
   * arrived, from 0 to 100. Null means the download has not reported a size yet.
   */
  downloadProgress?: ReadonlyMap<string, number | null>;
  onTriggerImport: () => void;
  onImportWebUrl: (url: string, openAfterImport?: boolean) => Promise<BookMeta | undefined>;
  onOpenBook: (book: BookMeta, destination?: ReaderDestination) => void;
  onOpenMindMap: (book: BookMeta) => void;
  onListenBook: (book: BookMeta) => void;
  onDeleteBooks: (bookIds: string[]) => void;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
  onExportBookNotes?: (book: BookMeta) => void;
  onOpenStatsProfile: () => void;
  /** Collections group books and videos together; the shelf shows them as cards. */
  collections: CollectionMeta[];
  onDeleteCollection: (collectionId: string) => void;
  onToggleBookInCollection: (bookId: string, collectionId: string, member: boolean) => void;
  /** Unified media source host capability surface (video/collection/channel imports & refresh). */
  mediaSourceHost: ShelfMediaSourceHost;
  /** Registered collection source providers used to resolve collection badges. */
  collectionProviders?: ReadonlyArray<CollectionSourceProvider<typeof YoutubeIcon>>;
  /** Report a finished import to the user. */
  onToast?: (message: string) => void;
  /** The open collection, so the system back gesture can leave it. */
  onCollectionOpenChange?: (collectionId: string | null) => void;
  /** Closes the open collection when that gesture finishes. */
  closeCollectionRef?: MutableRefObject<(() => void) | null>;
  /** Installed external `.plipx` source plugins exposed as shelf quick entries. */
  externalPlugins?: ReadonlyArray<ExternalPluginSummary>;
  onOpenExternalPlugin?: (plugin: ExternalPluginSummary, initialQuery?: string) => void;
  /** Optional pull-to-refresh callback on mobile touch devices. */
  onRefreshShelf?: () => Promise<void>;
}

type ShelfTab = 'all' | 'reading' | 'finished';
type SortBy = 'recent' | 'added' | 'progress' | 'title';
type SearchScope = 'shelf' | 'fulltext';

// How long the full-text results take to slide out before the shelf takes
// their place. It matches the CSS transition on `.plip-shelf-text-results`.
const TEXT_RESULTS_EXIT_MS = 220;

function bookOnShelf(
  book: BookMeta,
  tab: ShelfTab,
  group: string | null,
  collectionId: string | null,
  knownCollectionIds: ReadonlySet<string>,
  query: string,
) {
  if (tab === 'reading' && (book.finished || book.progress.percent <= 0)) return false;
  if (tab === 'finished' && !book.finished && book.progress.percent < 99) return false;
  if (group !== null && (book.group || '默认书架') !== group) return false;
  const membership = book.collectionIds ?? [];
  if (collectionId) {
    if (!membership.includes(collectionId)) return false;
  } else if (membership.some((id) => knownCollectionIds.has(id))) {
    // A book that belongs to a collection on this device lives in that
    // collection. An id from the other device is not a collection here,
    // so the video stays on the shelf until the shared id catches up.
    return false;
  }
  if (!query) return true;
  const author = book.author.toLowerCase();
  return (
    book.title.toLowerCase().includes(query)
    || author.includes(query)
    || formatBookAuthor(book.author).toLowerCase().includes(query)
    || book.fileName.toLowerCase().includes(query)
  );
}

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
  importing,
  pendingImports,
  downloadProgress,
  onTriggerImport,
  onImportWebUrl,
  onOpenBook,
  onOpenMindMap,
  onListenBook,
  onDeleteBooks,
  onUpdateBook,
  onExportBookNotes,
  collections,
  onDeleteCollection,
  onToggleBookInCollection,
  mediaSourceHost,
  collectionProviders = DEFAULT_COLLECTION_PROVIDERS,
  onCollectionOpenChange,
  closeCollectionRef,
  externalPlugins,
  onOpenExternalPlugin,
  onRefreshShelf,
}: BookshelfViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchScope, setSearchScope] = useState<SearchScope>('shelf');
  // Leaving the full-text results slides them out to the right while the
  // shelf slides back in from the left, so the two move as a pair.
  const {
    closing: textResultsClosing,
    begin: beginTextResultsExit,
  } = useExitTransition(TEXT_RESULTS_EXIT_MS, () => {
    setSearchQuery('');
    setSearchScope('shelf');
  });

  const [activeTab, setActiveTab] = useState<ShelfTab>('all');
  const locale = useLocale();
  const [activeGroup, setActiveGroup] = useState<string | null>(null);
  const [activeCollectionId, setActiveCollectionId] = useState<string | null>(null);
  // Entering a collection slides it over the shelf; leaving slides it back off.
  const {
    closing: collectionClosing,
    begin: beginCollectionExit,
    cancel: cancelCollectionExit,
  } = useExitTransition(TEXT_RESULTS_EXIT_MS, () => setActiveCollectionId(null));
  const openCollection = useCallback((id: string) => {
    cancelCollectionExit();
    setActiveCollectionId(id);
  }, [cancelCollectionExit]);
  const closeCollection = useCallback(() => {
    // Drop any half-finished edge-swipe first: its inline offset and seam
    // would otherwise sit on top of the slide-out and freeze the split view.
    cancelIosBackGesture();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      cancelCollectionExit();
      setActiveCollectionId(null);
      return;
    }
    beginCollectionExit();
  }, [beginCollectionExit, cancelCollectionExit]);
  // The page mounts off to the right, then this flips so the move can ease.
  // Setting it in the same commit as the mount would skip the transition.
  const [collectionEntered, setCollectionEntered] = useState(false);
  useLayoutEffect(() => {
    if (!activeCollectionId) {
      setCollectionEntered(false);
      return;
    }
    const frame = requestAnimationFrame(() => setCollectionEntered(true));
    return () => cancelAnimationFrame(frame);
  }, [activeCollectionId]);
  const nativeIosBack = isTauriApp() && isIosDevice();
  const nativeMobileBack = isTauriApp() && (isIosDevice() || isAndroidRuntime());
  const pageTopInset = nativeIosBack ? 'plip-safe-top' : '';
  useEffect(() => {
    onCollectionOpenChange?.(activeCollectionId);
    return () => onCollectionOpenChange?.(null);
  }, [onCollectionOpenChange, activeCollectionId]);
  useEffect(() => {
    if (!closeCollectionRef) return;
    closeCollectionRef.current = closeCollection;
    return () => {
      closeCollectionRef.current = null;
    };
  }, [closeCollectionRef, closeCollection]);
  const [sortBy, setSortBy] = useState<SortBy>('recent');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const visibleImports = showPrivateShelf ? [] : pendingImports;
  const showingTextResults = searchScope === 'fulltext' && Boolean(searchQuery.trim());
  const currentMinute = Math.floor(Date.now() / 60_000);
  const [manageMode, setManageMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bookMenu, setBookMenu] = useState<{ bookId: string; anchor: HTMLElement; mobileSheet?: boolean } | null>(null);
  const [importSheetOpen, setImportSheetOpen] = useState(false);
  const [shelfScrolled, setShelfScrolled] = useState(false);
  const [ptrPull, setPtrPull] = useState(0);
  const [ptrDragging, setPtrDragging] = useState(false);
  const [ptrRefreshing, setPtrRefreshing] = useState(false);
  const ptrStateRef = useRef<{ active: boolean; startY: number; startX: number; crossed: boolean; distance: number }>({
    active: false,
    startY: 0,
    startX: 0,
    crossed: false,
    distance: 0,
  });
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

  // Webpage URL import drawer state.
  const [webImportOpen, setWebImportOpen] = useState(false);
  const [webImportUrl, setWebImportUrl] = useState('');
  const [webImportBusy, setWebImportBusy] = useState(false);
  const [webImportError, setWebImportError] = useState<string | null>(null);
  const webImportInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!webImportOpen) return;
    setWebImportError(null);
    const frame = requestAnimationFrame(() => webImportInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [webImportOpen]);

  const submitWebImport = useCallback(async (openAfterImport: boolean) => {
    const trimmed = webImportUrl.trim();
    if (!trimmed || webImportBusy) return;
    setWebImportBusy(true);
    setWebImportError(null);
    try {
      await onImportWebUrl(trimmed, openAfterImport);
      setWebImportUrl('');
      setWebImportOpen(false);
    } catch (err) {
      setWebImportError(err instanceof Error && err.message ? err.message : translate('读取网页失败，请检查链接或稍后重试'));
    } finally {
      setWebImportBusy(false);
    }
  }, [onImportWebUrl, webImportBusy, webImportUrl]);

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

  // Which of the collection's known videos already made it onto the shelf,
  // scoped by `${pluginId}:${externalId}` to avoid cross-plugin ID collisions.
  const importedVideoIds = useMemo(() => {
    const ids = new Set<string>();
    visiblePool.forEach((book) => {
      for (const key of bookMediaKeys(book)) ids.add(key);
    });
    return ids;
  }, [visiblePool]);

  // The collection block owns its own busy state so the shelf stays calm.
  const [collectionBusy, setCollectionBusy] = useState<string | null>(null);
  const [collectionError, setCollectionError] = useState('');
  const collectionAutoTried = useRef<string | null>(null);

  useEffect(() => {
    setCollectionError('');
  }, [activeCollectionId]);

  const formatCollectionError = useCallback((error: unknown): string => {
    const raw = error instanceof Error ? error.message : String(error);
    return raw.replace(/^Error:\s*/i, '');
  }, []);

  // The videos of the open collection that are not on the shelf yet.
  const collectionPending = useMemo(() => {
    if (!activeCollection) return [];
    const collectionPluginId = collectionSourcePluginId(activeCollection) ?? '';
    return (activeCollection.pendingItems ?? []).filter(
      (item) => !importedVideoIds.has(mediaItemKey(collectionPluginId, item.videoId)),
    );
  }, [activeCollection, importedVideoIds]);

  const refreshCollectionVideos = useCallback(async () => {
    if (!activeCollection) return;
    setCollectionBusy('__refresh__');
    setCollectionError('');
    try {
      await mediaSourceHost.refreshCollection(activeCollection.id);
    } catch (error) {
      setCollectionError(formatCollectionError(error));
    } finally {
      setCollectionBusy(null);
    }
  }, [activeCollection, formatCollectionError, mediaSourceHost]);

  const importCollectionVideo = useCallback(async (videoId: string) => {
    if (!activeCollection) return;
    setCollectionBusy(videoId);
    setCollectionError('');
    try {
      await mediaSourceHost.importCollectionVideo(videoId, activeCollection.id);
    } catch (error) {
      setCollectionError(formatCollectionError(error));
    } finally {
      setCollectionBusy(null);
    }
  }, [activeCollection, formatCollectionError, mediaSourceHost]);

  const importAllCollectionVideos = useCallback(async () => {
    if (!activeCollection || !collectionPending.length) return;
    setCollectionBusy('__all__');
    setCollectionError('');
    try {
      const videoIds = collectionPending.map((item) => item.videoId);
      const outcome = (await mediaSourceHost.importCollectionItems(
        videoIds,
        activeCollection.id,
      )) as unknown;
      if (outcome && typeof outcome === 'object') {
        const record = outcome as {
          failed?: number | readonly unknown[];
          failures?: readonly unknown[];
          total?: number;
        };
        const failedCount =
          typeof record.failed === 'number'
            ? record.failed
            : Array.isArray(record.failed)
              ? record.failed.length
              : Array.isArray(record.failures)
                ? record.failures.length
                : 0;
        const totalCount =
          typeof record.total === 'number' && record.total > 0
            ? record.total
            : videoIds.length;
        if (failedCount > 0) {
          setCollectionError(
            translate('部分条目导入失败（{failed}/{total}）', {
              failed: failedCount,
              total: totalCount,
            }),
          );
        }
      }
    } catch (error) {
      setCollectionError(formatCollectionError(error));
    } finally {
      setCollectionBusy(null);
    }
  }, [activeCollection, collectionPending, formatCollectionError, mediaSourceHost]);

  const sourceEntries = useMemo(
    () => (
      import.meta.env.MODE === 'app-store'
        ? {
            externalYoutubePlugin: null,
            extraShelfPlugins: [],
            commandPlugins: [],
          }
        : resolveShelfSourceEntries(externalPlugins)
    ),
    [externalPlugins],
  );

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

  const shelfQuery = searchScope === 'shelf' ? searchQuery.trim().toLowerCase() : '';
  const knownCollectionIds = useMemo(
    () => new Set(collections.map((collection) => collection.id)),
    [collections],
  );
  const libraryBooks = useMemo(
    () => sortedBooks.filter((book) => bookOnShelf(book, activeTab, activeGroup, null, knownCollectionIds, shelfQuery)),
    [locale, sortedBooks, activeTab, activeGroup, knownCollectionIds, shelfQuery],
  );
  const collectionMemberBooks = useMemo(
    () => (activeCollectionId
      ? sortedBooks.filter((book) => bookOnShelf(book, activeTab, activeGroup, activeCollectionId, knownCollectionIds, shelfQuery))
      : []),
    [locale, sortedBooks, activeTab, activeGroup, activeCollectionId, knownCollectionIds, shelfQuery],
  );
  const withoutTrackedImports = (list: BookMeta[]) => (
    trackedImportIds.size ? list.filter((book) => !trackedImportIds.has(book.id)) : list
  );
  const libraryShelfBooks = withoutTrackedImports(libraryBooks);
  const collectionShelfBooks = withoutTrackedImports(collectionMemberBooks);
  const shelfBooks = activeCollectionId ? collectionShelfBooks : libraryShelfBooks;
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
    if (!bookMenu || bookMenu.mobileSheet || !shelf || !scroller || !menu) return;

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

    let menuFrame = 0;
    const schedulePositionMenu = () => {
      if (menuFrame) return;
      menuFrame = window.requestAnimationFrame(() => {
        menuFrame = 0;
        positionMenu();
      });
    };

    positionMenu();
    menu.querySelector('button')?.focus({ preventScroll: true });
    scroller.addEventListener('scroll', schedulePositionMenu, { passive: true });
    window.addEventListener('resize', schedulePositionMenu, { passive: true });
    document.addEventListener('pointerdown', handleOutsidePress);
    document.addEventListener('keydown', handleEscape);
    return () => {
      if (menuFrame) window.cancelAnimationFrame(menuFrame);
      scroller.removeEventListener('scroll', schedulePositionMenu);
      window.removeEventListener('resize', schedulePositionMenu);
      document.removeEventListener('pointerdown', handleOutsidePress);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [bookMenu, menuBook?.id, viewMode]);

  const showBookMenu = useCallback((bookId: string, anchor: HTMLElement, toggle = true) => {
    const mobileSheet = isCoarsePointerMobile() && window.innerWidth < 640;
    setBookMenu((current) => toggle && current?.bookId === bookId ? null : { bookId, anchor, mobileSheet });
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

  const resultsMotionRef = useListTransition<HTMLDivElement>(
    `${activeTab}|${activeGroup ?? ''}|${sortBy}`,
  );
  const collectionMotionRef = useListTransition<HTMLDivElement>(
    `${activeTab}|${activeGroup ?? ''}|${activeCollectionId ?? ''}|${sortBy}`,
  );

  const returnToShelf = useCallback(() => beginTextResultsExit(), [beginTextResultsExit]);

  const renderBook = (book: BookMeta, key: string, deferred = false) => {
    const props = {
      book, locale, manageMode, deferred, onOpenBook,
      downloading: downloadProgress?.has(book.id),
      downloadPercent: downloadProgress?.get(book.id) ?? undefined,
      selected: selectedIds.has(book.id),
      expandedMenuId: bookMenu?.bookId === book.id ? bookMenuId : undefined,
      onToggleSelect: toggleSelect,
      onBookMenu: showBookMenu,
    };
    return viewMode === 'list'
      ? <ShelfBookRow key={key} {...props} currentMinute={currentMinute} onShowDetails={setDetailBook}
          onOpenMindMap={onOpenMindMap} onListenBook={onListenBook} />
      : <ShelfBookCard key={key} {...props} />;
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
  const collectionCards = (activeGroup || activeTab !== 'all' || searchQuery.trim())
    ? []
    : [
      ...collections.map((collection) => {
        const provider = resolveCollectionProvider(collection, collectionProviders);
        return (
          <CollectionCard
            key={collection.id}
            collection={collection}
            count={collectionCounts.get(collection.id) ?? 0}
            active={false}
            badgeIcon={provider?.badgeIcon}
            onOpen={openCollection}
            onDelete={onDeleteCollection}
          />
        );
      }),
    ];

  return (
    <div
      ref={shelfRef}
      className="plip-shelf-stage relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)]"
      onClick={() => {
        if (bookMenu) setBookMenu(null);
      }}
    >
      <div
        className={`${pageTopInset} flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--plip-surface)]`}
        data-ios-back-reveal={nativeMobileBack && activeCollection ? '' : undefined}
        inert={activeCollection ? true : undefined}
      >
      <header
        data-tauri-drag-region
        data-scrolled={shelfScrolled ? 'true' : undefined}
        className="plip-sticky-header plip-page-gutter relative z-10 shrink-0 pt-0.5 pb-1.5 page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex flex-col gap-2 page-desktop:flex-row page-desktop:items-center page-desktop:justify-between page-desktop:gap-2.5">
          <div className="flex min-h-9 page-desktop:min-h-7 shrink-0 items-center justify-between gap-2">
            <h1 className="shrink-0 text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
              {showPrivateShelf ? translate("私密书架") : translate("书架")}
            </h1>
            <div className="flex items-center gap-0.5 page-desktop:hidden">
              {manageMode ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedIds.size === 0) return;
                      triggerHaptic('warning');
                      onDeleteBooks(Array.from(selectedIds));
                      setSelectedIds(new Set());
                      setManageMode(false);
                    }}
                    disabled={selectedIds.size === 0}
                    className="inline-flex h-9 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs font-semibold transition enabled:cursor-pointer enabled:text-[var(--plip-danger)] enabled:active:bg-[var(--plip-danger-soft)] disabled:text-[var(--plip-ink-muted)]"
                  >
                    <Trash2 className="size-4" />
                    <span>{selectedIds.size > 0 ? translate("删除 ({count})", { count: selectedIds.size }) : translate("删除")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setManageMode(false);
                      setSelectedIds(new Set());
                    }}
                    className="inline-flex h-9 min-w-11 cursor-pointer items-center justify-center rounded-lg px-2 text-xs font-semibold text-[var(--plip-accent)] transition active:bg-[var(--plip-accent-soft)]"
                  >
                    <span>{translate("完成")}</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      onTogglePrivateShelf();
                    }}
                    disabled={privateAuthPending}
                    aria-busy={privateAuthPending || undefined}
                    aria-label={showPrivateShelf ? translate("返回公开书架") : translate("私密书架")}
                    aria-pressed={showPrivateShelf}
                    className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-soft)] transition-colors aria-pressed:text-[var(--plip-accent)]"
                  >
                    {showPrivateShelf
                      ? <Unlock viewBox="160 112 704 800" className="size-4" aria-hidden="true" />
                      : <Lock viewBox="160 112 704 800" className="size-4" aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setManageMode(true);
                    }}
                    disabled={!canManageBooks || showingTextResults}
                    aria-label={translate("批量")}
                    className="flex size-10 shrink-0 items-center justify-center rounded-lg text-[var(--plip-ink-soft)] enabled:cursor-pointer disabled:opacity-40"
                  >
                    <CheckCircle2 viewBox="64 64 896 896" className="size-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setImportSheetOpen(true);
                    }}
                    disabled={importing}
                    aria-label={translate("导入书籍")}
                    className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-[var(--plip-accent-soft)] px-3 text-[13px] font-semibold text-[var(--plip-accent)] active:opacity-80 disabled:opacity-60 cursor-pointer"
                  >
                    <Plus className="size-4 shrink-0" aria-hidden="true" />
                    <span>{importing ? translate("解析中…") : translate("导入")}</span>
                  </button>
                </>
              )}
            </div>
          </div>
          <div className="flex w-full min-w-0 items-center gap-2 page-desktop:gap-3">
            <LibrarySearchBar
              fluid
              inputProps={{
                type: 'text',
                enterKeyHint: 'search',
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
                    onClick={() => {
                      triggerHaptic('selection');
                      setSearchScope('shelf');
                    }}
                    className={`rounded-md px-2.5 py-1 page-desktop:px-2 page-desktop:py-0.5 font-medium transition cursor-pointer ${searchScope === 'shelf' ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs' : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'}`}
                  >
                    {translate("书名")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={searchScope === 'fulltext'}
                    onClick={() => {
                      triggerHaptic('selection');
                      setSearchScope('fulltext');
                    }}
                    className={`rounded-md px-2.5 py-1 page-desktop:px-2 page-desktop:py-0.5 font-medium transition cursor-pointer ${searchScope === 'fulltext' ? 'bg-[var(--plip-accent)] text-white shadow-2xs' : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'}`}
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
                <button
                  type="button"
                  onClick={() => setWebImportOpen(true)}
                  aria-label={translate('导入网页链接')}
                  title={translate('导入网页链接')}
                  className="flex size-8 items-center justify-center rounded-md text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface)] hover:text-[var(--plip-ink)] cursor-pointer"
                >
                  <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="9.25" />
                    <path d="M2.9 12h18.2" />
                    <path d="M12 2.75a14.5 14.5 0 0 1 0 18.5 14.5 14.5 0 0 1 0-18.5Z" />
                  </svg>
                </button>
                {/* External `.plipx` source plugin quick entries */}
                {sourceEntries.externalYoutubePlugin && onOpenExternalPlugin && (
                  <button
                    type="button"
                    onClick={() => onOpenExternalPlugin(sourceEntries.externalYoutubePlugin!)}
                    aria-label={resolvePluginDisplayName(sourceEntries.externalYoutubePlugin, locale)}
                    title={resolvePluginDisplayName(sourceEntries.externalYoutubePlugin, locale)}
                    className="flex size-8 items-center justify-center rounded-md text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface)] hover:text-[var(--plip-ink)] cursor-pointer"
                  >
                    <YoutubeIcon className="h-4.5 w-4.5" />
                  </button>
                )}
                {onOpenExternalPlugin && sourceEntries.extraShelfPlugins.map((plugin) => {
                  const label = resolvePluginDisplayName(plugin, locale);
                  return (
                    <button
                      key={plugin.id}
                      type="button"
                      onClick={() => onOpenExternalPlugin(plugin)}
                      title={label}
                      aria-label={label}
                      className="inline-flex h-8 max-w-28 items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                    >
                      {plugin.hasBookSearch
                        ? <Search className="size-3.5 shrink-0" aria-hidden="true" />
                        : <Layers className="size-3.5 shrink-0" aria-hidden="true" />}
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
              </div>
          </div>
        </div>
      </header>

      {/* Scrollable Reading Room Body */}
      <div
        ref={shelfScrollRef}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          shelfScrollTop.current = top;
          const next = top > 4;
          setShelfScrolled((prev) => (prev === next ? prev : next));
        }}
        onTouchStart={(event) => {
          if (!onRefreshShelf || ptrRefreshing || event.touches.length !== 1) return;
          if ((shelfScrollRef.current?.scrollTop ?? 0) > 1) return;
          const touch = event.touches[0];
          ptrStateRef.current = { active: true, startY: touch.clientY, startX: touch.clientX, crossed: false, distance: 0 };
        }}
        onTouchMove={(event) => {
          const state = ptrStateRef.current;
          if (!state.active || event.touches.length !== 1) return;
          if ((shelfScrollRef.current?.scrollTop ?? 0) > 1) {
            state.active = false;
            setPtrDragging(false);
            setPtrPull(0);
            return;
          }
          const touch = event.touches[0];
          const dy = touch.clientY - state.startY;
          const dx = touch.clientX - state.startX;
          if (dy <= 6 || (state.distance === 0 && Math.abs(dx) > Math.abs(dy))) {
            if (state.distance === 0 && Math.abs(dx) > 10) state.active = false;
            return;
          }
          if (!ptrDragging) setPtrDragging(true);
          const damped = Math.round(76 * (1 - Math.exp(-dy / 160)));
          state.distance = damped;
          setPtrPull(damped);
          const crossed = damped >= 48;
          if (crossed && !state.crossed) {
            state.crossed = true;
            triggerHaptic('light');
          } else if (!crossed && state.crossed) {
            state.crossed = false;
          }
        }}
        onTouchEnd={() => {
          const state = ptrStateRef.current;
          if (!state.active) return;
          const shouldRefresh = state.distance >= 48 && Boolean(onRefreshShelf);
          state.active = false;
          state.distance = 0;
          state.crossed = false;
          setPtrDragging(false);
          if (shouldRefresh && onRefreshShelf) {
            setPtrPull(40);
            setPtrRefreshing(true);
            void onRefreshShelf()
              .then(() => triggerHaptic('success'))
              .catch(() => {})
              .finally(() => {
                setPtrRefreshing(false);
                setPtrPull(0);
              });
          } else {
            setPtrPull(0);
          }
        }}
        onTouchCancel={() => {
          ptrStateRef.current.active = false;
          ptrStateRef.current.distance = 0;
          ptrStateRef.current.crossed = false;
          setPtrDragging(false);
          setPtrPull(0);
        }}
        className="plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-y-contain pt-1"
      >
        {onRefreshShelf && (
          <div
            role="status"
            aria-live="polite"
            aria-hidden={!ptrRefreshing && ptrPull === 0 ? true : undefined}
            className="plip-ptr-indicator pointer-events-none"
            style={{
              height: `${ptrRefreshing ? 40 : ptrPull}px`,
              opacity: ptrRefreshing ? 1 : ptrPull > 0 ? Math.min(1, ptrPull / 42) : 0,
              transition: ptrDragging ? 'none' : 'height 220ms var(--plip-motion-ease), opacity 180ms ease',
            }}
          >
            <RefreshCw
              className={`size-3.5 ${ptrRefreshing ? 'animate-spin text-[var(--plip-accent)]' : ''}`}
              style={!ptrRefreshing ? { transform: `rotate(${Math.min(180, ptrPull * 3.5)}deg)` } : undefined}
              aria-hidden="true"
            />
            <span>
              {ptrRefreshing
                ? translate("正在同步…")
                : ptrPull >= 48
                  ? translate("松开立即同步")
                  : translate("下拉刷新书架")}
            </span>
          </div>
        )}
        <div>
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
          ) : (
            <>
              <div className="plip-shelf-layers grid">
                {(showingTextResults || textResultsClosing) && (
                  <div className={`plip-shelf-text-results space-y-3 pb-12 pt-2 ${
                    textResultsClosing ? 'plip-shelf-text-results-closing' : ''
                  }`}>
                    <div className="flex items-center justify-between text-xs text-[var(--plip-ink-muted)]">
                      <span role="status">
                        {searchFailed ? translate("搜索失败，请稍后重试。") : searchingGlobal
                          ? translate("正在搜索当前书架…")
                          : translate("显示 {length} 处匹配「{value2}」", { length: globalHits.length, value2: searchQuery.trim() })}
                      </span>
                      <button
                        onClick={returnToShelf}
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
                )}
                {(!showingTextResults || textResultsClosing) && (
                  <div className={textResultsClosing ? 'plip-shelf-returning' : ''}>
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
                        <div className="plip-shelf-status flex shrink-0 items-center">
                          {([
                            { id: 'all', label: translate("全部") },
                            { id: 'reading', label: translate("在读") },
                            { id: 'finished', label: translate("已读完") },
                          ] as const).map(({ id, label }) => (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={activeTab === id}
                              onClick={() => {
                                if (activeTab !== id) triggerHaptic('selection');
                                setActiveTab(id);
                              }}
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
                          className={`hidden page-desktop:flex page-desktop:h-7.5 shrink-0 items-center gap-1 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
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
                                onClick={() => {
                                  if (activeGroup !== grp) triggerHaptic('selection');
                                  setActiveGroup(grp);
                                }}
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
                              className="h-7 leading-4 page-desktop:h-7.5 @[640px]/shelf:h-7.5"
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
                          onClick={() => {
                            triggerHaptic('selection');
                            setViewMode((v) => (v === 'grid' ? 'list' : 'grid'));
                          }}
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

                    <div className="min-w-0">
                        {importCards.length === 0 && books.length === 0 && collections.length === 0 && !showPrivateShelf && activeTab === 'all' && !activeGroup && !searchQuery.trim() ? (
                          <EmptyBookshelf />
                        ) : importCards.length === 0 && libraryShelfBooks.length === 0 && collectionCards.length === 0 ? (
                          <div className="rounded-2xl py-16 px-4 text-center text-xs text-[var(--plip-ink-muted)]">
                            <p>
                              {showPrivateShelf && visiblePool.length === 0
                                ? translate("私密书架暂无书籍，可在任意书籍的「···」菜单中移入私密书架")
                                : translate("没有找到匹配的书籍")}
                            </p>
                            {import.meta.env.MODE !== 'app-store' && !showPrivateShelf && searchQuery.trim() && onOpenExternalPlugin && (() => {
                              const bookSearchPlugins = sourceEntries.commandPlugins.filter((plugin) => plugin.hasBookSearch);
                              if (bookSearchPlugins.length === 0) return null;
                              return (
                                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                                  {bookSearchPlugins.map((plugin) => {
                                    const pluginLabel = resolvePluginDisplayName(plugin, locale);
                                    return (
                                      <button
                                        key={plugin.id}
                                        type="button"
                                        onClick={() => onOpenExternalPlugin(plugin, searchQuery.trim())}
                                        className="inline-flex items-center gap-1.5 rounded-full bg-[var(--plip-accent-soft)] px-3.5 py-1.5 text-xs font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
                                      >
                                        <Search className="h-3.5 w-3.5" />
                                        <span>{translate("去「{name}」查找「{query}」", { name: pluginLabel, query: searchQuery.trim() })}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              );
                            })()}
                          </div>
                        ) : (
                          <div
                            key={viewMode}
                            ref={resultsMotionRef}
                            className={viewMode === 'grid' ? 'plip-motion-page plip-shelf-grid pb-10' : 'plip-motion-page'}
                          >
                            {importCards}
                            {collectionCards}
                            {libraryShelfBooks.map((book, idx) => renderBook(book, book.id, idx + importCards.length >= 12))}
                          </div>
                        )}
                      </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      </div>

      {activeCollection && (
        <div
          data-ios-back-screen={nativeMobileBack ? '' : undefined}
          className={`${pageTopInset} plip-collection-page ${collectionEntered && !collectionClosing ? 'plip-collection-page-in' : ''} ${collectionClosing ? 'plip-collection-page-closing' : ''}`}
          inert={collectionClosing || undefined}
        >
          <header data-tauri-drag-region className="plip-page-gutter shrink-0 border-b border-[var(--plip-border)]/70 pt-0.5 pb-3 page-desktop:pt-3">
            <button
              type="button"
              onClick={() => {
                triggerHaptic('light');
                closeCollection();
              }}
              className="-ml-1.5 inline-flex min-h-9 cursor-pointer items-center gap-0.5 rounded-lg px-1.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-ink)] page-desktop:min-h-0 page-desktop:py-0.5"
            >
              <ChevronLeft aria-hidden="true" className="size-4" />
              {translate("书架")}
            </button>
            <div className="mt-1 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h1 className="truncate text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
                  {activeCollection.title}
                </h1>
                <p className="text-[12px] text-[var(--plip-ink-muted)]">
                  {collectionCounts.get(activeCollection.id) ?? 0} {translate("个条目")}
                  {collectionPending.length > 0 && (
                    <> · {collectionPending.length} {translate("个待导入")}</>
                  )}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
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
                {activeCollection.source !== 'manual' && (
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
                )}
              </div>
            </div>
          </header>
          <div className="plip-page-gutter min-h-0 flex-1 overflow-y-auto overscroll-y-contain pt-3 pb-8">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="plip-shelf-status flex shrink-0 items-center">
                {([
                  { id: 'all', label: translate("全部") },
                  { id: 'reading', label: translate("在读") },
                  { id: 'finished', label: translate("已读完") },
                ] as const).map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={activeTab === id}
                    onClick={() => {
                      if (activeTab !== id) triggerHaptic('selection');
                      setActiveTab(id);
                    }}
                    className="plip-shelf-status-tab"
                  >
                    <span>{label}</span>
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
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
                  className="h-7 leading-4"
                />
                <div className="flex items-center rounded-xl bg-[var(--plip-surface-muted)] p-0.5">
                  <button
                    type="button"
                    onClick={() => setViewMode('grid')}
                    aria-label={translate("网格视图")}
                    title={translate("网格视图")}
                    className={`flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-lg transition ${
                      viewMode === 'grid'
                        ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs'
                        : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                    }`}
                  >
                    <Grid2x2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('list')}
                    aria-label={translate("列表视图")}
                    title={translate("列表视图")}
                    className={`flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-lg transition ${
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
            {collectionShelfBooks.length === 0 ? (
              <div className="rounded-2xl py-16 px-4 text-center text-xs text-[var(--plip-ink-muted)]">
                <p>{translate("没有找到匹配的书籍")}</p>
              </div>
            ) : (
              <div
                key={viewMode}
                ref={collectionMotionRef}
                className={viewMode === 'grid' ? 'plip-shelf-grid pb-3' : ''}
              >
                {collectionShelfBooks.map((book, idx) => renderBook(book, book.id, idx >= 12))}
              </div>
            )}
            {(activeCollection.source !== 'manual' || collectionPending.length > 0 || collectionError) && (
              <section aria-label={translate("个待导入")} className="mt-8 border-t border-[var(--plip-border)]/70 pt-4">
                {collectionPending.length > 0 && (
                  <h2 className="mb-2 text-[13px] font-semibold text-[var(--plip-ink)]">
                    {collectionPending.length} {translate("个待导入")}
                  </h2>
                )}
                <CollectionPendingList
                  items={collectionPending}
                  busy={collectionBusy}
                  error={collectionError}
                  hasKnownVideos={(activeCollection.pendingItems ?? []).length > 0}
                  sourceIcon={resolveCollectionProvider(activeCollection, collectionProviders)?.badgeIcon}
                  onImport={(videoId) => void importCollectionVideo(videoId)}
                  onRefresh={() => void refreshCollectionVideos()}
                />
              </section>
            )}
          </div>
        </div>
      )}

      <MotionPresence>{importSheetOpen && (
        <Drawer label={translate("导入书籍")} onClose={() => setImportSheetOpen(false)} compact>
          <DrawerHeader title={translate("导入到书架")} onClose={() => setImportSheetOpen(false)} />
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2">
            <button
              type="button"
              onClick={() => {
                setImportSheetOpen(false);
                onTriggerImport();
              }}
              className="plip-action-sheet-item"
            >
              <BookOpen className="size-4.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
              <span>{translate("导入本地书籍")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setImportSheetOpen(false);
                setWebImportOpen(true);
              }}
              className="plip-action-sheet-item"
            >
              <svg viewBox="0 0 24 24" className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9.25" />
                <path d="M2.9 12h18.2" />
                <path d="M12 2.75a14.5 14.5 0 0 1 0 18.5 14.5 14.5 0 0 1 0-18.5Z" />
              </svg>
              <span>{translate("导入网页链接")}</span>
            </button>
            {sourceEntries.externalYoutubePlugin && onOpenExternalPlugin && (
              <button
                type="button"
                onClick={() => {
                  setImportSheetOpen(false);
                  onOpenExternalPlugin(sourceEntries.externalYoutubePlugin!);
                }}
                className="plip-action-sheet-item"
              >
                <YoutubeIcon className="size-4.5 shrink-0" />
                <span>{resolvePluginDisplayName(sourceEntries.externalYoutubePlugin, locale)}</span>
              </button>
            )}
            {onOpenExternalPlugin && sourceEntries.extraShelfPlugins.map((plugin) => {
              const label = resolvePluginDisplayName(plugin, locale);
              return (
                <button
                  key={plugin.id}
                  type="button"
                  onClick={() => {
                    setImportSheetOpen(false);
                    onOpenExternalPlugin(plugin);
                  }}
                  className="plip-action-sheet-item"
                >
                  {plugin.hasBookSearch
                    ? <Search className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" aria-hidden="true" />
                    : <Layers className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" aria-hidden="true" />}
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </div>
        </Drawer>
      )}</MotionPresence>

      <MotionPresence>{menuBook && bookMenu?.mobileSheet && (
        <Drawer label={translate("书籍操作")} onClose={() => setBookMenu(null)} compact>
          <div className="flex shrink-0 items-center gap-3 border-b border-[var(--plip-border)] px-4 py-3">
            <BookCover book={menuBook} size="sm" className="!h-12 !w-9 shrink-0" />
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-[15px] font-bold text-[var(--plip-ink)]">{menuBook.title}</h2>
              <p className="truncate text-xs text-[var(--plip-ink-muted)]">{formatBookAuthor(menuBook.author)}</p>
            </div>
            <DrawerCloseButton onClose={() => setBookMenu(null)} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2">
            <button
              type="button"
              onClick={() => {
                setDetailBook(menuBook);
                setBookMenu(null);
              }}
              className="plip-action-sheet-item"
            >
              <Info className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" />
              <span>{translate("书籍详情与目录")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onOpenMindMap(menuBook);
                setBookMenu(null);
              }}
              className="plip-action-sheet-item"
            >
              <GitBranch className="size-4.5 shrink-0 text-[var(--plip-accent)]" />
              <span>{translate("全书大纲 / 思维导图")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onListenBook(menuBook);
                setBookMenu(null);
              }}
              className="plip-action-sheet-item text-[var(--plip-accent)]"
            >
              <Headphones className="size-4.5 shrink-0" />
              <span>{translate("开始 AI 听书")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                onUpdateBook(menuBook.id, { pinned: !menuBook.pinned });
                setBookMenu(null);
              }}
              className="plip-action-sheet-item"
            >
              <Pin className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" />
              <span>{menuBook.pinned ? translate("取消置顶") : translate("置顶此书")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                onUpdateBook(menuBook.id, { finished: !menuBook.finished });
                setBookMenu(null);
              }}
              className="plip-action-sheet-item"
            >
              <CheckCircle2 className="size-4.5 shrink-0 text-emerald-500" />
              <span>{menuBook.finished ? translate("标为在读") : translate("标记已读完")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                onUpdateBook(menuBook.id, { isPrivate: !menuBook.isPrivate });
                setBookMenu(null);
              }}
              className="plip-action-sheet-item"
            >
              {menuBook.isPrivate ? (
                <Eye className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" />
              ) : (
                <EyeOff className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" />
              )}
              <span>{menuBook.isPrivate ? translate("移出私密书架") : translate("移入私密书架")}</span>
            </button>
            <button
              type="button"
              onClick={() => openEditDrawer(menuBook)}
              className="plip-action-sheet-item"
            >
              <FolderPlus className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" />
              <span>{translate("分组与编辑信息")}</span>
            </button>
            {collections.length > 0 && (
              <div className="border-t border-[var(--plip-border)] px-4 py-3">
                <div className="mb-2 text-xs font-medium text-[var(--plip-ink-muted)]">
                  {translate("加入合集")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {collections.map((collection) => {
                    const member = (menuBook.collectionIds ?? []).includes(collection.id);
                    return (
                      <button
                        key={collection.id}
                        type="button"
                        aria-pressed={member}
                        onClick={() => {
                          triggerHaptic('selection');
                          onToggleBookInCollection(menuBook.id, collection.id, !member);
                          setBookMenu(null);
                        }}
                        className={`min-h-8 rounded-lg px-3 py-1 text-xs transition cursor-pointer ${
                          member
                            ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                            : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
                        }`}
                      >
                        {collection.title}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {onExportBookNotes && (
              <button
                type="button"
                onClick={() => {
                  onExportBookNotes(menuBook);
                  setBookMenu(null);
                }}
                className="plip-action-sheet-item"
              >
                <FileText className="size-4.5 shrink-0 text-[var(--plip-ink-soft)]" />
                <span>{translate("导出本书笔记")}</span>
              </button>
            )}
            <div className="h-2 bg-[var(--plip-surface-muted)]/70" />
            <button
              type="button"
              onClick={() => {
                triggerHaptic('warning');
                onDeleteBooks([menuBook.id]);
                setBookMenu(null);
              }}
              className="plip-action-sheet-item !text-[var(--plip-danger)]"
            >
              <Trash2 className="size-4.5 shrink-0" />
              <span>{translate("移出书架")}</span>
            </button>
          </div>
        </Drawer>
      )}</MotionPresence>

      <PopoverPresence>{menuBook && !bookMenu?.mobileSheet && (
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
          {onExportBookNotes && (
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
          )}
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
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:bg-[var(--plip-surface-hover)] transition"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--plip-ink-soft)]">{translate("作者")}</label>
                <input
                  value={editAuthor}
                  onChange={(e) => setEditAuthor(e.target.value)}
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:bg-[var(--plip-surface-hover)] transition"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--plip-ink-soft)]">{translate("书架分组")}</label>
                <input
                  value={editGroup}
                  onChange={(e) => setEditGroup(e.target.value)}
                  placeholder={translate("例如：默认书架、文学小说、历史传记")}
                  className="w-full rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/85 px-3 py-2 text-sm outline-none focus:bg-[var(--plip-surface-hover)] transition"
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
                    ...(editCoverDataUrl !== editingBook.coverDataUrl
                      ? { coverDataUrl: editCoverDataUrl ?? null }
                      : {}),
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

      <MotionPresence>{webImportOpen && (
        <Drawer
          key="web-url-import"
          label={translate('导入网页链接')}
          onClose={() => { if (!webImportBusy) setWebImportOpen(false); }}
          width="sm:max-w-lg"
        >
          <DrawerHeader
            title={translate('导入网页链接')}
            onClose={() => { if (!webImportBusy) setWebImportOpen(false); }}
          />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submitWebImport(true);
            }}
            className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4"
          >
            <div className="space-y-2">
              <label htmlFor="plip-web-import-url" className="block text-xs font-medium text-[var(--plip-ink-soft)]">
                {translate('网页链接')}
              </label>
              <input
                id="plip-web-import-url"
                ref={webImportInputRef}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                disabled={webImportBusy}
                value={webImportUrl}
                onChange={(event) => {
                  setWebImportUrl(event.target.value);
                  if (webImportError) setWebImportError(null);
                }}
                placeholder="https://example.com/article"
                className="w-full rounded-xl border border-[var(--plip-border)] bg-[var(--plip-bg)] px-3.5 py-2.5 text-sm text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:border-[var(--plip-border-strong)] focus:outline-none disabled:opacity-60"
              />
              <p className="text-xs leading-relaxed text-[var(--plip-ink-muted)]">
                {translate('粘贴公开网页链接，Plip 会自动提取正文与图片并保存到书架。')}
              </p>
            </div>

            {webImportError && (
              <div role="alert" className="rounded-xl bg-[var(--plip-danger-soft)] px-3.5 py-2.5 text-xs text-[var(--plip-danger)]">
                {webImportError}
              </div>
            )}

            <div className="mt-auto flex items-center justify-end gap-2 border-t border-[var(--plip-border)] pt-4">
              <button
                type="button"
                disabled={webImportBusy || !webImportUrl.trim()}
                onClick={() => { void submitWebImport(false); }}
                className="rounded-xl border border-[var(--plip-border)] px-3.5 py-2 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50 cursor-pointer"
              >
                {translate('添加到书架')}
              </button>
              <button
                type="submit"
                disabled={webImportBusy || !webImportUrl.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--plip-accent)] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-50 cursor-pointer"
              >
                {webImportBusy && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                <span>{webImportBusy ? translate('正在读取网页内容…') : translate('导入并阅读')}</span>
              </button>
            </div>
          </form>
        </Drawer>
      )}</MotionPresence>
    </div>
  );
});
