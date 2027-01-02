import { getSubpageExitMs, PopoverPresence, ScreenPresence } from '../common/MotionPresence';
import { formatBookAuthor, formatShelfGroup } from '../../lib/i18n/libraryLabels';
import { useLocale, translate } from '../../lib/i18n';
import { NavBackButton } from '../common/NavBackButton';
import { lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  Import,
  Lock,
  RefreshCw,
  Search,
  Unlock,
} from '../icons/IconfontIcons';
import type { BookMeta, BookMetaUpdate, CollectionMeta, ReaderDestination } from '../../types/book';
import { getCoverPalette } from '../../lib/parsers/coverGenerator';
import { useLibraryTextSearch } from '../../hooks/useLibraryTextSearch';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
import { PlipLogo } from '../common/PlipLogo';
import { getOfficialWebsiteHref, isStandaloneWebApp } from '../../lib/web/siteLinks';
import { BookCover } from '../common/BookCover';
import { YoutubeIcon } from '../icons/YoutubeIcon';
import { LibrarySearchBar } from './LibrarySearchBar';
import { EmptyBookshelf } from './EmptyBookshelf';
import { PendingShelfBook, ShelfBookCard, ShelfBookRow, type PendingBookImport } from './ShelfBookCards';
import { BookActionMenuItems } from './BookActionMenu';
import { ShelfImportPopover } from './ShelfImportMenu';
import { WebImportCard, type WebImportTarget } from './WebImportCard';
import { CollectionCard } from './CollectionCard';
import { isAndroidRuntime, isTauriApp, type NativeBookSource } from '../../lib/native/tauriBridge';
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
import { isMotionReduced } from '../../lib/eink';
import { useExitTransition } from '../../hooks/useExitTransition';
import { cancelIosBackGesture } from '../../hooks/useIosBackGesture';
import { computeSettleDuration, dampedRubberBand } from '../../lib/gesturePhysics';
import { isIosDevice } from '../../lib/iosKeyboard';
import { triggerHaptic } from '../../lib/native/haptics';
import { bookMediaKeys, collectionSourcePluginId, mediaItemKey } from '../../lib/media/mediaSourceIdentity';
import {
  bookOnShelf,
  revealShelfFilter,
  syncScrolledPair,
  TEXT_RESULTS_EXIT_MS,
  type SearchScope,
  type ShelfTab,
  type SortBy,
} from './bookshelfHelpers';
import { ShelfControlsBar } from './ShelfControlsBar';

const ShelfEditBookSubpage = lazy(() =>
  import('./ShelfEditBookSubpage').then((m) => ({ default: m.ShelfEditBookSubpage })),
);
const ShelfCollectionSubpage = lazy(() =>
  import('./ShelfCollectionSubpage').then((m) => ({ default: m.ShelfCollectionSubpage })),
);
const ShelfBookDetailSubpage = lazy(() =>
  import('./ShelfBookDetailSubpage').then((m) => ({ default: m.ShelfBookDetailSubpage })),
);
const WifiTransferPanel = lazy(() =>
  import('./WifiTransferDrawer').then((m) => ({ default: m.WifiTransferPanel })),
);

const DEFAULT_COLLECTION_PROVIDERS: ReadonlyArray<CollectionSourceProvider<typeof YoutubeIcon>> = [
  youtubeCollectionProvider,
];
const EMPTY_PENDING_IMPORTS: readonly PendingBookImport[] = [];

interface BookshelfViewProps {
  books: BookMeta[];
  showPrivateShelf: boolean;
  privateAuthPending: boolean;
  onTogglePrivateShelf: () => void;
  libraryRevision: number;
  libraryStatus: 'loading' | 'ready' | 'error';
  onRetryLibrary: () => void;
  importing: boolean;
  pendingImports: readonly PendingBookImport[];
  /**
   * Books whose files are downloading. A number is how much of that file has
   * arrived, from 0 to 100. Null means the download has not reported a size yet.
   */
  downloadProgress?: ReadonlyMap<string, number | null>;
  onTriggerImport: () => void;
  onImportSources?: (sources: (File | NativeBookSource)[]) => Promise<{ imported: number; failed: number; busy?: boolean } | void>;
  onImportWebUrl: (url: string, openAfterImport?: boolean) => Promise<BookMeta | undefined>;
  onOpenBook: (book: BookMeta, destination?: ReaderDestination) => void;
  onPrefetchBook?: (book: BookMeta, destination?: ReaderDestination) => void;
  onListenBook: (book: BookMeta) => void;
  onDeleteBooks: (bookIds: string[]) => void;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
  onExportBookNotes?: (book: BookMeta) => void;
  /** Collections group books and videos together; the shelf shows them as cards. */
  collections: CollectionMeta[];
  onDeleteCollection: (collectionId: string) => void;
  onToggleBookInCollection: (bookId: string, collectionId: string, member: boolean) => void;
  /** Unified media source host capability surface (video/collection/channel imports & refresh). */
  mediaSourceHost: ShelfMediaSourceHost;
  /** Registered collection source providers used to resolve collection badges. */
  collectionProviders?: ReadonlyArray<CollectionSourceProvider<typeof YoutubeIcon>>;
  /** The open collection, so the system back gesture can leave it. */
  onCollectionOpenChange?: (collectionId: string | null) => void;
  /** Closes the open collection when that gesture finishes. */
  closeCollectionRef?: MutableRefObject<(() => void) | null>;
  /** Installed external `.plipx` source plugins exposed as shelf quick entries. */
  externalPlugins?: ReadonlyArray<ExternalPluginSummary>;
  onOpenExternalPlugin?: (plugin: ExternalPluginSummary, initialQuery?: string) => void;
  /** Optional pull-to-refresh callback on mobile touch devices. */
  onRefreshShelf?: () => Promise<void>;
  onToast?: (message: string) => void;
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
  onImportSources,
  onImportWebUrl,
  onOpenBook,
  onPrefetchBook,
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
  onToast,
}: BookshelfViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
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
  // Entering a collection fades in on desktop or pushes in on mobile; leaving reverses.
  const {
    closing: collectionClosing,
    begin: beginCollectionExit,
    cancel: cancelCollectionExit,
  } = useExitTransition(getSubpageExitMs, () => setActiveCollectionId(null));
  const openCollection = useCallback((id: string) => {
    cancelCollectionExit();
    setActiveCollectionId(id);
  }, [cancelCollectionExit]);
  const closeCollection = useCallback(() => {
    // Drop any half-finished edge-swipe first: its inline offset and seam
    // would otherwise sit on top of the slide-out and freeze the split view.
    cancelIosBackGesture();
    if (isMotionReduced()) {
      cancelCollectionExit();
      setActiveCollectionId(null);
      return;
    }
    beginCollectionExit();
  }, [beginCollectionExit, cancelCollectionExit]);
  // The page mounts off to the right, then this flips so the move can ease.
  // Setting it in the same commit as the mount would skip the transition.
  const [collectionEntered, setCollectionEntered] = useState(false);
  const collectionHeaderRef = useRef<HTMLElement>(null);
  const collectionViewportRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    syncScrolledPair(collectionHeaderRef.current, collectionViewportRef.current, false);
    if (!activeCollectionId) {
      setCollectionEntered(false);
      return;
    }
    const frame = requestAnimationFrame(() => setCollectionEntered(true));
    return () => cancelAnimationFrame(frame);
  }, [activeCollectionId]);
  const nativeMobileBack = isTauriApp() && (isIosDevice() || isAndroidRuntime());
  const pageTopInset = 'plip-safe-top';
  const [sortBy, setSortBy] = useState<SortBy>('recent');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const visibleImports = showPrivateShelf ? EMPTY_PENDING_IMPORTS : pendingImports;
  const showingTextResults = searchScope === 'fulltext' && Boolean(searchQuery.trim());
  const currentMinute = Math.floor(Date.now() / 60_000);
  const [manageMode, setManageMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bookMenu, setBookMenu] = useState<{ bookId: string; anchor: HTMLElement } | null>(null);
  const [mobileImportPopoverOpen, setMobileImportPopoverOpen] = useState(false);
  const [importPopoverOpen, setImportPopoverOpen] = useState(false);
  const mobileImportButtonRef = useRef<HTMLButtonElement>(null);
  const desktopImportButtonRef = useRef<HTMLButtonElement>(null);
  const shelfHeaderRef = useRef<HTMLElement>(null);
  const shelfViewportRef = useRef<HTMLDivElement>(null);
  const [ptrRefreshing, setPtrRefreshing] = useState(false);
  const ptrRefreshingRef = useRef(false);
  ptrRefreshingRef.current = ptrRefreshing;
  const ptrIndicatorRef = useRef<HTMLDivElement>(null);
  const ptrIconRef = useRef<HTMLSpanElement>(null);
  const ptrLabelRef = useRef<HTMLSpanElement>(null);
  const ptrContentRef = useRef<HTMLDivElement>(null);
  const onRefreshShelfRef = useRef(onRefreshShelf);
  onRefreshShelfRef.current = onRefreshShelf;
  const bookMenuId = useId();
  const shelfRef = useRef<HTMLDivElement>(null);
  const shelfScrollRef = useRef<HTMLDivElement>(null);
  const shelfScrollTop = useRef(0);

  // 120fps compositor-only pull-to-refresh: zero React re-renders during drag,
  // zero layout-height reflow (pure translate3d + opacity) with clean transform reset at rest.
  useEffect(() => {
    const scroller = shelfScrollRef.current;
    if (!scroller || !onRefreshShelf) return;

    let active = false;
    let dragging = false;
    let moveAttached = false;
    let startY = 0;
    let startX = 0;
    let lockY = 0;
    let distance = 0;
    let crossed = false;
    let rafId = 0;
    let settleTimer: number | null = null;

    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const detachMove = () => {
      if (!moveAttached) return;
      moveAttached = false;
      scroller.removeEventListener('touchmove', onTouchMove);
    };

    const attachMove = () => {
      if (moveAttached) return;
      moveAttached = true;
      scroller.addEventListener('touchmove', onTouchMove, { passive: false });
    };

    const setRestTransform = (yPx: number, durationMs: number, clearAfter: boolean) => {
      const content = ptrContentRef.current;
      const indicator = ptrIndicatorRef.current;
      const icon = ptrIconRef.current;
      clearSettleTimer();
      if (content) {
        content.style.transition = `transform ${durationMs}ms var(--plip-spring-screen)`;
        content.style.transform = `translate3d(0, ${yPx}px, 0)`;
      }
      if (indicator) {
        indicator.style.transition = `transform ${durationMs}ms var(--plip-spring-screen), opacity ${Math.min(durationMs, 180)}ms ease`;
        indicator.style.opacity = yPx > 0 ? '1' : '0';
        indicator.style.transform = yPx > 0 ? 'translate3d(0, 0px, 0) scale(1)' : 'translate3d(0, -10px, 0) scale(0.86)';
      }
      if (icon && yPx === 0) {
        icon.style.removeProperty('transform');
      }
      if (clearAfter) {
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          if (content) {
            content.style.removeProperty('transition');
            content.style.removeProperty('transform');
          }
          if (indicator) {
            indicator.style.removeProperty('transition');
            indicator.style.removeProperty('transform');
            indicator.style.opacity = '0';
          }
        }, durationMs + 30);
      }
    };

    const paintDrag = () => {
      rafId = 0;
      const content = ptrContentRef.current;
      const indicator = ptrIndicatorRef.current;
      const icon = ptrIconRef.current;
      const label = ptrLabelRef.current;
      const progress = Math.min(1, distance / 48);
      if (content) {
        content.style.transition = 'none';
        content.style.transform = `translate3d(0, ${distance.toFixed(1)}px, 0)`;
      }
      if (indicator) {
        indicator.style.transition = 'none';
        indicator.style.opacity = Math.min(1, distance / 36).toFixed(3);
        const indY = Math.min(distance, 56) * 0.5 - 16;
        const scale = 0.84 + 0.16 * progress;
        indicator.style.transform = `translate3d(0, ${indY.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
      }
      if (icon) {
        icon.style.transform = `rotate(${Math.min(200, distance * 3.8).toFixed(1)}deg)`;
      }
      if (label) {
        const nextText = crossed ? translate('松开立即同步') : translate('下拉刷新书架');
        if (label.textContent !== nextText) label.textContent = nextText;
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      if (ptrRefreshingRef.current || event.touches.length !== 1) {
        if (active) finishPull(true);
        else detachMove();
        return;
      }
      if (scroller.scrollTop > 1) {
        detachMove();
        return;
      }
      const touch = event.touches[0];
      clearSettleTimer();
      active = true;
      dragging = false;
      startY = touch.clientY;
      startX = touch.clientX;
      lockY = touch.clientY;
      distance = 0;
      crossed = false;
      attachMove();
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!active) {
        detachMove();
        return;
      }
      if (event.touches.length !== 1) {
        finishPull(true);
        return;
      }
      if (scroller.scrollTop > 1) {
        active = false;
        detachMove();
        if (dragging) {
          dragging = false;
          setRestTransform(0, 160, true);
        }
        return;
      }
      const touch = event.touches[0];
      const dy = touch.clientY - startY;
      const dx = touch.clientX - startX;
      if (!dragging) {
        if (dy < -3 || (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy))) {
          active = false;
          detachMove();
          return;
        }
        if (dy > 6 && dy > Math.abs(dx) * 1.15) {
          if (!event.cancelable) {
            active = false;
            detachMove();
            return;
          }
          dragging = true;
          lockY = touch.clientY;
        } else {
          return;
        }
      }
      if (event.cancelable) event.preventDefault();
      const rawPull = Math.max(0, touch.clientY - lockY);
      distance = dampedRubberBand(rawPull, 78, 155);
      const nowCrossed = distance >= 48;
      if (nowCrossed && !crossed) {
        crossed = true;
        triggerHaptic('light');
      } else if (!nowCrossed && crossed) {
        crossed = false;
      }
      if (!rafId) rafId = window.requestAnimationFrame(paintDrag);
    };

    const finishPull = (cancelled: boolean) => {
      detachMove();
      if (!active) return;
      active = false;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (!dragging) return;
      dragging = false;
      const shouldRefresh = !cancelled && distance >= 48 && Boolean(onRefreshShelfRef.current);
      const releaseDist = distance;
      distance = 0;
      crossed = false;

      if (shouldRefresh && onRefreshShelfRef.current) {
        setRestTransform(44, 350, false);
        setPtrRefreshing(true);
        void onRefreshShelfRef.current()
          .then(() => triggerHaptic('success'))
          .catch(() => {})
          .finally(() => {
            setPtrRefreshing(false);
            setRestTransform(0, 370, true);
          });
      } else {
        const duration = computeSettleDuration({
          remainingPx: releaseDist,
          velocityPxPerMs: 0,
          minMs: 280,
          maxMs: 390,
          baseSpeedPxPerMs: 0.25,
        });
        setRestTransform(0, duration, true);
      }
    };

    const onTouchEnd = () => finishPull(false);
    const onTouchCancel = () => finishPull(true);

    scroller.addEventListener('touchstart', onTouchStart, { passive: true });
    scroller.addEventListener('touchend', onTouchEnd, { passive: true });
    scroller.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      detachMove();
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchend', onTouchEnd);
      scroller.removeEventListener('touchcancel', onTouchCancel);
      if (rafId) window.cancelAnimationFrame(rafId);
      clearSettleTimer();
    };
  }, [Boolean(onRefreshShelf)]);
  const selectedFilterRef = useRef<HTMLButtonElement | null>(null);
  const bookMenuRef = useRef<HTMLDivElement>(null);
  const [detailBook, setDetailBook] = useState<BookMeta | null>(null);
  const [editingBook, setEditingBook] = useState<BookMeta | null>(null);
  const [editSubpageMounted, setEditSubpageMounted] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editAuthor, setEditAuthor] = useState('');
  const [editGroup, setEditGroup] = useState('');
  const [editPublisher, setEditPublisher] = useState('');
  const [editLanguage, setEditLanguage] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editCoverTheme, setEditCoverTheme] = useState('');
  const [editCoverDataUrl, setEditCoverDataUrl] = useState<string | undefined>(undefined);
  const [batchGroupOpen, setBatchGroupOpen] = useState(false);
  const [batchGroupInput, setBatchGroupInput] = useState('');
  const coverUploadRef = useRef<HTMLInputElement>(null);

  // Webpage URL inline bar & Wi-Fi transfer subpage state.
  const [webImportOpen, setWebImportOpen] = useState(false);
  const [wifiTransferOpen, setWifiTransferOpen] = useState(false);
  const detailHeaderRef = useRef<HTMLElement>(null);
  const detailViewportRef = useRef<HTMLDivElement>(null);
  const editHeaderRef = useRef<HTMLElement>(null);
  const editViewportRef = useRef<HTMLDivElement>(null);
  const wifiHeaderRef = useRef<HTMLElement>(null);
  const wifiViewportRef = useRef<HTMLDivElement>(null);
  const [webImportUrl, setWebImportUrl] = useState('');
  const [webImportTarget, setWebImportTarget] = useState<WebImportTarget | null>(null);
  const [webImportError, setWebImportError] = useState<string | null>(null);
  const webImportInputRef = useRef<HTMLInputElement>(null);
  const openWebImport = useCallback(() => {
    setWebImportError(null);
    setWebImportOpen(true);
    shelfScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    requestAnimationFrame(() => webImportInputRef.current?.focus());
  }, []);
  const closeMobileImportPopover = useCallback(() => setMobileImportPopoverOpen(false), []);
  const closeDesktopImportPopover = useCallback(() => setImportPopoverOpen(false), []);
  const openWifiTransfer = useCallback(() => setWifiTransferOpen(true), []);
  useEffect(() => {
    if (!webImportOpen) return;
    setWebImportError(null);
    const frame = requestAnimationFrame(() => webImportInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [webImportOpen]);

  const activeShelfSubpageId = editingBook
    ? `edit:${editingBook.id}`
    : detailBook
      ? `detail:${detailBook.id}`
      : wifiTransferOpen
        ? 'wifi'
        : activeCollectionId;

  const closeTopShelfSubpage = useCallback(() => {
    cancelIosBackGesture();
    if (editingBook) {
      setEditingBook(null);
      return;
    }
    if (detailBook) {
      setDetailBook(null);
      return;
    }
    if (wifiTransferOpen) {
      setWifiTransferOpen(false);
      return;
    }
    if (activeCollectionId) {
      closeCollection();
    }
  }, [activeCollectionId, closeCollection, detailBook, editingBook, wifiTransferOpen]);

  useEffect(() => {
    onCollectionOpenChange?.(activeShelfSubpageId);
    return () => onCollectionOpenChange?.(null);
  }, [onCollectionOpenChange, activeShelfSubpageId]);

  useEffect(() => {
    if (!closeCollectionRef) return;
    closeCollectionRef.current = closeTopShelfSubpage;
    return () => {
      closeCollectionRef.current = null;
    };
  }, [closeCollectionRef, closeTopShelfSubpage]);

  const submitWebImport = useCallback(async (openAfterImport: boolean) => {
    const trimmed = webImportUrl.trim();
    if (!trimmed || webImportTarget !== null) return;
    setWebImportTarget(openAfterImport ? 'read' : 'shelf');
    setWebImportError(null);
    try {
      await onImportWebUrl(trimmed, openAfterImport);
      setWebImportUrl('');
      setWebImportOpen(false);
    } catch (err) {
      setWebImportError(err instanceof Error && err.message ? err.message : translate('读取网页失败，请检查链接或稍后重试'));
    } finally {
      setWebImportTarget(null);
    }
  }, [onImportWebUrl, webImportTarget, webImportUrl]);

  useLayoutEffect(() => {
    setActiveGroup(null);
  }, [showPrivateShelf]);

  useLayoutEffect(() => {
    revealShelfFilter(selectedFilterRef.current);
  }, [activeGroup, activeTab, sortBy]);

  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  const privateCount = useMemo(() => books.filter((b) => b.isPrivate).length, [books]);
  const trackedImportIds = useMemo(
    () => new Set(visibleImports.flatMap((item) => (item.bookId ? [item.bookId] : []))),
    [visibleImports],
  );
  const { savedImportBooks, shownSavedIds } = useMemo(() => {
    const saved = new Map<string, BookMeta>();
    const shown = new Set<string>();
    for (const item of visibleImports) {
      const book = item.saved && item.bookId ? bookMap.get(item.bookId) : undefined;
      if (!book || book.isPrivate || shown.has(book.id)) continue;
      saved.set(item.id, book);
      shown.add(book.id);
    }
    return { savedImportBooks: saved, shownSavedIds: shown };
  }, [visibleImports, bookMap]);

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

  const shelfQuery = searchScope === 'shelf' ? deferredSearchQuery.trim().toLowerCase() : '';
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
  const libraryShelfBooks = useMemo(
    () => (trackedImportIds.size ? libraryBooks.filter((book) => !trackedImportIds.has(book.id)) : libraryBooks),
    [libraryBooks, trackedImportIds],
  );
  const collectionShelfBooks = useMemo(
    () => (trackedImportIds.size ? collectionMemberBooks.filter((book) => !trackedImportIds.has(book.id)) : collectionMemberBooks),
    [collectionMemberBooks, trackedImportIds],
  );
  const shelfBooks = activeCollectionId ? collectionShelfBooks : libraryShelfBooks;
  const canManageBooks = shelfBooks.length > 0 || savedImportBooks.size > 0;

  const shelfBookOrderKey = useMemo(
    () => libraryShelfBooks.map((book) => book.id).join('\0'),
    [libraryShelfBooks],
  );
  const prevBooksRef = useRef(books);
  const prevShelfBookOrderKeyRef = useRef(shelfBookOrderKey);
  useLayoutEffect(() => {
    const booksChanged = prevBooksRef.current !== books;
    const orderChanged = prevShelfBookOrderKeyRef.current !== shelfBookOrderKey;
    prevBooksRef.current = books;
    prevShelfBookOrderKeyRef.current = shelfBookOrderKey;
    if (!booksChanged || !orderChanged) return;
    // Keep the same place when a library/progress update changes the order or count of books.
    const scroller = shelfScrollRef.current;
    if (scroller && Math.abs(scroller.scrollTop - shelfScrollTop.current) > 1) {
      scroller.scrollTop = shelfScrollTop.current;
    }
  }, [books, shelfBookOrderKey]);

  const menuBook = !manageMode && bookMenu
    ? shownSavedIds.has(bookMenu.bookId)
      ? bookMap.get(bookMenu.bookId)
      : shelfBooks.find((book) => book.id === bookMenu.bookId)
    : undefined;

  useLayoutEffect(() => {
    const shelf = shelfRef.current;
    const menu = bookMenuRef.current;
    if (!bookMenu || !shelf || !menu) return;

    const { anchor } = bookMenu;
    const scroller = anchor.closest<HTMLElement>('.plip-content-scroll') ?? shelfScrollRef.current;
    if (!scroller) return;

    const positionMenu = () => {
      // Read all geometry before any style writes so we never force synchronous layout.
      const bounds = shelf.getBoundingClientRect();
      const scrollBounds = scroller.getBoundingClientRect();
      const trigger = anchor.getBoundingClientRect();
      const scrollPaddingBottom = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      const rawWidth = menu.offsetWidth;
      const rawHeight = menu.offsetHeight;

      const gutter = 8;
      const right = bounds.right - gutter;
      const left = bounds.left + gutter;
      const top = bounds.top + gutter;
      const bottom = scrollBounds.bottom - scrollPaddingBottom;
      if (!anchor.isConnected || !trigger.width || trigger.bottom <= scrollBounds.top || trigger.top >= scrollBounds.bottom) {
        setBookMenu(null);
        return;
      }

      const maxWidth = Math.max(0, right - left);
      const maxHeight = Math.max(0, bottom - top);
      const width = Math.min(rawWidth, maxWidth);
      const height = Math.min(rawHeight, maxHeight);
      const below = trigger.bottom + gutter;
      const above = trigger.top - gutter - height;
      const opensAbove = below + height > bottom && above >= top;
      const preferredTop = opensAbove ? above : below;
      const menuLeft = Math.max(left, Math.min(trigger.right - width, right - width));
      const originX = Math.min(width, Math.max(0, trigger.left + trigger.width / 2 - menuLeft));

      if (rawWidth > maxWidth) menu.style.maxWidth = `${maxWidth}px`;
      else if (menu.style.maxWidth) menu.style.removeProperty('max-width');
      if (rawHeight > maxHeight) menu.style.maxHeight = `${maxHeight}px`;
      else if (menu.style.maxHeight) menu.style.removeProperty('max-height');
      menu.style.left = `${menuLeft - bounds.left}px`;
      menu.style.top = `${Math.max(top, Math.min(preferredTop, bottom - height)) - bounds.top}px`;
      menu.style.transformOrigin = `${originX}px ${opensAbove ? 'bottom' : 'top'}`;
      menu.style.setProperty('--plip-popover-offset', opensAbove ? '4px' : '-4px');
    };

    const handleOutsidePress = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || menu.contains(event.target) || anchor.contains(event.target)) return;
      setBookMenu(null);
    };
    const handleScrollDismiss = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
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
    window.addEventListener('scroll', handleScrollDismiss, { capture: true, passive: true });
    window.addEventListener('resize', schedulePositionMenu, { passive: true });
    document.addEventListener('pointerdown', handleOutsidePress, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      if (menuFrame) window.cancelAnimationFrame(menuFrame);
      window.removeEventListener('scroll', handleScrollDismiss, { capture: true });
      window.removeEventListener('resize', schedulePositionMenu);
      document.removeEventListener('pointerdown', handleOutsidePress, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [bookMenu, menuBook?.id, viewMode]);

  useOutsideDismiss({
    open: manageMode && batchGroupOpen,
    onDismiss: () => setBatchGroupOpen(false),
    isInside: (target) =>
      target instanceof Element &&
      Boolean(target.closest('[data-batch-group-panel="true"], [data-batch-group-trigger="true"]')),
  });

  const showBookMenu = useCallback((bookId: string, anchor: HTMLElement, toggle = true) => {
    setBookMenu((current) => toggle && current?.bookId === bookId ? null : { bookId, anchor });
  }, []);

  const closeBookMenu = useCallback(() => {
    setBookMenu(null);
  }, []);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const openEditDrawer = useCallback((book: BookMeta) => {
    setEditSubpageMounted(true);
    setEditingBook(book);
    setEditTitle(book.title);
    setEditAuthor(formatBookAuthor(book.author));
    setEditGroup(formatShelfGroup(book.group));
    setEditPublisher(book.publisher ?? '');
    setEditLanguage(Array.isArray(book.language) ? (book.language[0] ?? '') : (book.language ?? ''));
    setEditDescription(book.description ?? '');
    setEditCoverTheme(getCoverPalette(book.coverTheme).id);
    setEditCoverDataUrl(book.coverDataUrl);
    setBookMenu(null);
  }, []);

  const applyBatchUpdate = (patch: BookMetaUpdate) => {
    if (selectedIds.size === 0) return;
    for (const id of selectedIds) {
      onUpdateBook(id, patch);
    }
    setSelectedIds(new Set());
    setBatchGroupOpen(false);
    setManageMode(false);
  };

  const handleSaveEditBook = () => {
    if (!editingBook) return;
    onUpdateBook(editingBook.id, {
      title: editTitle.trim() || editingBook.title,
      author: editAuthor.trim() === formatBookAuthor(editingBook.author)
        ? editingBook.author
        : editAuthor.trim() || editingBook.author,
      group: editGroup.trim() === formatShelfGroup(editingBook.group)
        ? editingBook.group || '默认书架'
        : editGroup.trim() || '默认书架',
      publisher: editPublisher.trim() || undefined,
      language: editLanguage.trim() || undefined,
      description: editDescription.trim() || undefined,
      coverTheme: editCoverTheme || editingBook.coverTheme,
      ...(editCoverDataUrl !== editingBook.coverDataUrl
        ? { coverDataUrl: editCoverDataUrl ?? null }
        : {}),
    });
    setEditingBook(null);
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

  const renderBook = (book: BookMeta, key: string, deferred = false, eager = !deferred, priority = false) => {
    const props = {
      book, locale, manageMode, deferred, eager, priority, onOpenBook, onPrefetchBook,
      downloading: downloadProgress?.has(book.id),
      downloadPercent: downloadProgress?.get(book.id) ?? undefined,
      selected: selectedIds.has(book.id),
      expandedMenuId: bookMenu?.bookId === book.id ? bookMenuId : undefined,
      onToggleSelect: toggleSelect,
      onBookMenu: showBookMenu,
    };
    return viewMode === 'list'
      ? <ShelfBookRow key={key} {...props} currentMinute={currentMinute} onListenBook={onListenBook} />
      : <ShelfBookCard key={key} {...props} />;
  };
  const importCards = visibleImports.flatMap((item, idx) => {
    const deferred = idx >= 12;
    // While the transcript is being made the card keeps the progress bar,
    // so the user sees the work without opening the reader.
    if (!item.saved || item.working) {
      return [<PendingShelfBook key={`import:${item.id}`} item={item} list={viewMode === 'list'} eager={!deferred} />];
    }
    const book = savedImportBooks.get(item.id);
    return book ? [renderBook(book, `import:${item.id}`, deferred, !deferred, idx < 2)] : [];
  });
  // Collections are only listed while browsing the whole shelf: inside a
  // collection the user is looking at its members, not at the other groups.
  const importCardCount = importCards.length;
  const collectionCards = useMemo(() => {
    if (activeGroup || activeTab !== 'all' || deferredSearchQuery.trim()) return [];
    return collections.map((collection, idx) => {
      const provider = resolveCollectionProvider(collection, collectionProviders);
      const deferred = idx + importCardCount >= 12;
      const card = (
        <CollectionCard
          key={collection.id}
          collection={collection}
          count={collectionCounts.get(collection.id) ?? 0}
          active={false}
          list={viewMode === 'list'}
          badgeIcon={provider?.badgeIcon}
          onOpen={openCollection}
          onDelete={onDeleteCollection}
        />
      );
      if (!deferred) return card;
      return (
        <div
          key={collection.id}
          className={
            viewMode === 'list'
              ? 'plip-deferred-row'
              : 'plip-deferred-card h-full min-w-0'
          }
        >
          {card}
        </div>
      );
    });
  }, [
    activeGroup,
    activeTab,
    deferredSearchQuery,
    collections,
    collectionProviders,
    collectionCounts,
    importCardCount,
    viewMode,
    openCollection,
    onDeleteCollection,
  ]);

  const shownDetailBook = detailBook ? (bookMap.get(detailBook.id) ?? detailBook) : null;
  const hasShelfSubpage = Boolean(activeCollection || shownDetailBook || editingBook || wifiTransferOpen);

  const renderShelfControlsBar = (surface: 'mobile' | 'desktop') => (
    <ShelfControlsBar
      surface={surface}
      manageMode={manageMode}
      libraryShelfBooks={libraryShelfBooks}
      selectedIds={selectedIds}
      batchGroupOpen={batchGroupOpen}
      showPrivateShelf={showPrivateShelf}
      privateAuthPending={privateAuthPending}
      privateCount={privateCount}
      groups={groups}
      activeTab={activeTab}
      activeGroup={activeGroup}
      sortBy={sortBy}
      canManageBooks={canManageBooks}
      viewMode={viewMode}
      selectedFilterRef={selectedFilterRef}
      onSetSelectedIds={setSelectedIds}
      onExitManageMode={() => {
        setManageMode(false);
        setBatchGroupOpen(false);
        setSelectedIds(new Set());
      }}
      onToggleBatchGroupOpen={() => {
        setBatchGroupInput('');
        setBatchGroupOpen((open) => !open);
      }}
      onApplyBatchUpdate={applyBatchUpdate}
      onDeleteSelected={() => {
        if (selectedIds.size === 0) return;
        triggerHaptic('warning');
        onDeleteBooks(Array.from(selectedIds));
        setSelectedIds(new Set());
        setBatchGroupOpen(false);
        setManageMode(false);
      }}
      onSetActiveTab={setActiveTab}
      onTogglePrivateShelf={onTogglePrivateShelf}
      onSetActiveGroup={setActiveGroup}
      onSetSortBy={setSortBy}
      onEnterManageMode={() => setManageMode(true)}
      onSetViewMode={setViewMode}
    />
  );

  return (
    <div
      ref={shelfRef}
      className="plip-shelf-stage plip-aura-surface relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)]"
      onClick={() => {
        if (bookMenu) setBookMenu(null);
      }}
    >
      <div
        className={`${pageTopInset} plip-underlay-stage plip-aura-surface flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--plip-surface)] ${
          hasShelfSubpage && !collectionClosing ? 'plip-underlay-parked' : ''
        }`}
        data-ios-back-reveal={nativeMobileBack && hasShelfSubpage ? '' : undefined}
        inert={hasShelfSubpage ? true : undefined}
      >
      <header
        ref={shelfHeaderRef}
        data-tauri-drag-region="deep"
        className="plip-sticky-header plip-page-gutter relative z-[var(--plip-z-sticky)] shrink-0 select-none pt-0.5 pb-1.5 page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex flex-col gap-2 page-desktop:flex-row page-desktop:items-center page-desktop:gap-3 @[720px]/page:gap-4">
          <div className="flex min-h-8 page-desktop:min-h-[var(--plip-control-h-lg)] shrink-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {(() => {
                const hideLeftRail = isIosDevice();
                const logoVisibility = hideLeftRail ? 'inline-flex' : 'inline-flex sm:hidden';
                if (!isTauriApp()) {
                  const websiteHref = getOfficialWebsiteHref();
                  const openInNewTab = isStandaloneWebApp() || websiteHref.startsWith('http');
                  return (
                    <a
                      href={websiteHref}
                      target={openInNewTab ? '_blank' : undefined}
                      rel={openInNewTab ? 'noopener noreferrer' : undefined}
                      title={translate("访问 Plip 官网")}
                      aria-label={translate("访问 Plip 官网")}
                      className={`${logoVisibility} shrink-0 items-center rounded-md transition-opacity hover:opacity-80 active:opacity-70`}
                    >
                      <PlipLogo size={34} className="shrink-0 drop-shadow-xs" />
                    </a>
                  );
                }
                return (
                  <span className={`${logoVisibility} shrink-0 items-center`} aria-hidden="true">
                    <PlipLogo size={34} className="shrink-0 drop-shadow-xs" />
                  </span>
                );
              })()}
              <h1 className="shrink-0 text-[16px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                {showPrivateShelf ? translate("私密书架") : translate("书架")}
              </h1>
            </div>
            <div className="flex items-center gap-2 page-desktop:hidden">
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
                data-variant={showPrivateShelf ? 'soft' : 'ghost'}
                data-icon-only="true"
                data-pill="true"
                className={`plip-btn plip-press-control plip-nav-hit relative ${
                  showPrivateShelf
                    ? ''
                    : 'bg-[color-mix(in_srgb,var(--plip-ink)_6%,transparent)] text-[var(--plip-ink-soft)] hover:bg-[color-mix(in_srgb,var(--plip-ink)_10%,transparent)] hover:text-[var(--plip-ink)] dark:bg-[color-mix(in_srgb,var(--plip-ink)_10%,transparent)]'
                }`}
              >
                {showPrivateShelf
                  ? <Unlock className="size-[16px] shrink-0" aria-hidden="true" />
                  : <Lock className="size-[16px] shrink-0" aria-hidden="true" />}
              </button>
              <div
                data-tauri-drag-region="false"
                className="relative flex items-center"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  ref={mobileImportButtonRef}
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    setMobileImportPopoverOpen((open) => !open);
                  }}
                  disabled={importing}
                  aria-label={translate("导入到书架")}
                  aria-haspopup="menu"
                  aria-expanded={mobileImportPopoverOpen}
                  data-variant="soft"
                  data-pill="true"
                  className="plip-btn plip-press-control plip-nav-hit relative px-3"
                >
                  <Import className="size-[15px] shrink-0" aria-hidden="true" />
                  <span>{importing ? translate("解析中…") : translate("导入")}</span>
                </button>
                <ShelfImportPopover
                  open={mobileImportPopoverOpen}
                  triggerRef={mobileImportButtonRef}
                  locale={locale}
                  canWifiTransfer={isTauriApp() && Boolean(onImportSources)}
                  externalYoutubePlugin={sourceEntries.externalYoutubePlugin}
                  extraShelfPlugins={sourceEntries.extraShelfPlugins}
                  onClose={closeMobileImportPopover}
                  onTriggerLocalImport={onTriggerImport}
                  onOpenWebImport={openWebImport}
                  onOpenWifiTransfer={openWifiTransfer}
                  onOpenExternalPlugin={onOpenExternalPlugin}
                />
              </div>
            </div>
          </div>
          <div
            className="flex w-full min-w-0 items-center gap-2 page-desktop:flex-1 page-desktop:justify-between page-desktop:gap-3"
          >
            <LibrarySearchBar
              fluid
              className="page-desktop:max-w-[480px]"
              inputProps={{
                type: 'text',
                enterKeyHint: 'search',
                value: searchQuery,
                onChange: (event) => setSearchQuery(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Escape' && !searchQuery) {
                    event.currentTarget.blur();
                    return;
                  }
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 &&
                    window.matchMedia('(pointer: coarse)').matches) {
                    event.currentTarget.blur();
                  }
                },
                placeholder: searchScope === 'shelf' ? translate("搜书名、作者…") : translate("搜全书库正文…"),
                'aria-label': searchScope === 'shelf' ? translate("搜索书架书名或作者") : translate("跨书库全文检索"),
              }}
              clearLabel={translate("清空搜索")}
              onClear={() => {
                setSearchQuery('');
              }}
              actions={
                <div role="group" className="-mr-0.5 inline-flex items-center gap-0.5 rounded-full bg-[var(--plip-ctrl-fill)] p-0.5">
                  <button
                    type="button"
                    aria-pressed={searchScope === 'shelf'}
                    onClick={() => {
                      triggerHaptic('selection');
                      setSearchScope('shelf');
                    }}
                    className={`plip-press-control inline-flex h-[calc(var(--plip-search-h,2rem)-0.5rem)] items-center justify-center rounded-full px-2 page-desktop:px-2.5 leading-none font-medium whitespace-nowrap transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] ${searchScope === 'shelf' ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-elev-ctrl)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_84%,white_16%)]' : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'}`}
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
                    className={`plip-press-control inline-flex h-[calc(var(--plip-search-h,2rem)-0.5rem)] items-center justify-center rounded-full px-2 page-desktop:px-2.5 leading-none font-medium whitespace-nowrap transition cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] ${searchScope === 'fulltext' ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-elev-ctrl)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_84%,white_16%)]' : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'}`}
                  >
                    {translate("全文")}
                  </button>
                </div>
              }
            />

              {/* Unified import menu matching mobile's "+ 导入" workflow */}
              <div
                data-tauri-drag-region="false"
                className="relative hidden page-desktop:flex items-center shrink-0"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  ref={desktopImportButtonRef}
                  type="button"
                  onClick={() => setImportPopoverOpen((open) => !open)}
                  disabled={importing}
                  aria-label={translate("导入到书架")}
                  aria-haspopup="menu"
                  aria-expanded={importPopoverOpen}
                  data-variant="soft"
                  data-size="lg"
                  className="plip-btn plip-press-control"
                >
                  <Import className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{importing ? translate("解析中…") : translate("导入")}</span>
                </button>
                <ShelfImportPopover
                  open={importPopoverOpen}
                  triggerRef={desktopImportButtonRef}
                  locale={locale}
                  canWifiTransfer={isTauriApp() && Boolean(onImportSources)}
                  externalYoutubePlugin={sourceEntries.externalYoutubePlugin}
                  extraShelfPlugins={sourceEntries.extraShelfPlugins}
                  onClose={closeDesktopImportPopover}
                  onTriggerLocalImport={onTriggerImport}
                  onOpenWebImport={openWebImport}
                  onOpenWifiTransfer={openWifiTransfer}
                  onOpenExternalPlugin={onOpenExternalPlugin}
                />
              </div>
          </div>
        </div>
        {libraryStatus === 'ready' && !showingTextResults && renderShelfControlsBar('mobile')}
      </header>

      {/* Scrollable Reading Room Body */}
      <div ref={shelfViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
      <div
        ref={shelfScrollRef}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          shelfScrollTop.current = top;
          syncScrolledPair(shelfHeaderRef.current, shelfViewportRef.current, top > 4);
        }}
        className="plip-page-gutter plip-content-scroll relative min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-y-contain pt-3 page-desktop:pt-1"
      >
        {onRefreshShelf && (
          <div
            ref={ptrIndicatorRef}
            role="status"
            aria-live="polite"
            aria-hidden={!ptrRefreshing ? true : undefined}
            className="plip-ptr-indicator"
          >
            <span ref={ptrIconRef} className="inline-flex">
              <RefreshCw
                className={`size-3.5 ${ptrRefreshing ? 'motion-safe:animate-spin text-[var(--plip-accent)]' : ''}`}
                aria-hidden="true"
              />
            </span>
            <span ref={ptrLabelRef}>
              {ptrRefreshing ? translate("正在同步…") : translate("下拉刷新书架")}
            </span>
          </div>
        )}
        <div ref={ptrContentRef} className="min-w-0">
          {webImportOpen && (
            <WebImportCard
              url={webImportUrl}
              inputRef={webImportInputRef}
              busyTarget={webImportTarget}
              error={webImportError}
              onUrlChange={(value) => {
                setWebImportUrl(value);
                if (webImportError) setWebImportError(null);
              }}
              onClearUrl={() => {
                setWebImportUrl('');
                if (webImportError) setWebImportError(null);
              }}
              onSubmit={(openAfterImport) => { void submitWebImport(openAfterImport); }}
              onClose={() => setWebImportOpen(false)}
            />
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
                data-variant="secondary"
                data-size="md"
                className="plip-btn plip-press-control plip-nav-hit relative mt-3"
              >
                {translate("重试")}
              </button>
            </div>
          ) : (
            <>
              <div className="plip-shelf-layers grid">
                {(showingTextResults || textResultsClosing) && (
                  <div className={`plip-shelf-text-results space-y-3 pb-12 pt-0 page-desktop:pt-2 ${
                    textResultsClosing ? 'plip-shelf-text-results-closing' : ''
                  }`}>
                    <div className="flex items-center justify-between text-xs text-[var(--plip-ink-muted)]">
                      <span role="status">
                        {searchFailed ? translate("搜索失败，请稍后重试。") : searchingGlobal
                          ? translate("正在搜索当前书架…")
                          : translate("显示 {length} 处匹配「{value2}」", { length: globalHits.length, value2: searchQuery.trim() })}
                      </span>
                      <button
                        type="button"
                        onClick={returnToShelf}
                        data-variant="soft"
                        data-size="sm"
                        className="plip-btn plip-press-control plip-nav-hit relative"
                      >
                        {translate("返回书架")}
                      </button>
                    </div>

                    {searchingGlobal || searchFailed ? null : globalHits.length === 0 ? (
                      <div className="rounded-2xl bg-[var(--plip-surface-muted)] py-16 text-center text-xs text-[var(--plip-ink-muted)]">
                        {translate("未在已导入书籍的正文中找到「{query}」", { query: searchQuery.trim() })}
                      </div>
                    ) : (
                      <div className="space-y-0.5 rounded-2xl bg-[var(--plip-card-bg)] p-1.5 shadow-[var(--plip-settings-card-shadow)]">
                        {globalHits.map((hit, idx) => {
                          const book = trackedImportIds.has(hit.bookId) && !shownSavedIds.has(hit.bookId) ? undefined : bookMap.get(hit.bookId);
                          if (!book) return null;
                          return (
                            <button
                              key={`${hit.bookId}-${hit.chapterIndex}-${hit.blockIndex}-${idx}`}
                              onPointerDown={() => onPrefetchBook?.(book, {
                                chapterIndex: hit.chapterIndex,
                                blockIndex: hit.blockIndex,
                                textOffset: hit.textOffset,
                                searchQuery: searchQuery.trim(),
                              })}
                              onClick={() => onOpenBook(book, {
                                chapterIndex: hit.chapterIndex,
                                blockIndex: hit.blockIndex,
                                textOffset: hit.textOffset,
                                searchQuery: searchQuery.trim(),
                              })}
                              className="flex w-full items-start gap-3.5 rounded-xl px-3 py-3 text-left transition hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                            >
                              <BookCover book={book} size="sm" eager={idx < 12} className="!w-10 shrink-0" />
                              <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                                  <span title={book.title} className="min-w-0 truncate font-semibold text-[var(--plip-ink)]">《{book.title}》</span>
                                  <span title={hit.chapterTitle} className="max-w-[45%] shrink-0 truncate text-[var(--plip-accent)]">· {hit.chapterTitle}</span>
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
                  <div className={textResultsClosing ? 'min-w-0 plip-shelf-returning' : 'min-w-0'}>
                    {/* Opening a collection narrows the grid to its members. The
                        collection cards themselves live in the grid below. */}

                    {renderShelfControlsBar('desktop')}

                    {manageMode && batchGroupOpen && (
                      <div
                        data-batch-group-panel="true"
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.stopPropagation();
                            setBatchGroupOpen(false);
                          }
                        }}
                        className="mb-3 rounded-2xl bg-[var(--plip-surface-muted)] p-3 text-xs shadow-[var(--plip-field-shadow)]"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--plip-ink)]">{translate("批量移至分组")}</span>
                          <input
                            value={batchGroupInput}
                            onChange={(e) => setBatchGroupInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && batchGroupInput.trim()) {
                                e.preventDefault();
                                applyBatchUpdate({ group: batchGroupInput.trim() });
                              }
                            }}
                            placeholder={translate("输入新分组名称或选择已有分组")}
                            className="plip-settings-field min-w-[12rem] flex-1 bg-[var(--plip-surface)] shadow-[var(--plip-elev-ctrl)]"
                          />
                          <button
                            type="button"
                            disabled={!batchGroupInput.trim()}
                            onClick={() => {
                              const target = batchGroupInput.trim();
                              if (!target) return;
                              applyBatchUpdate({ group: target });
                            }}
                            data-variant="primary"
                            data-size="md"
                            className="plip-btn plip-press-control plip-nav-hit relative"
                          >
                            {translate("确认移动")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setBatchGroupOpen(false)}
                            data-variant="ghost"
                            data-size="md"
                            className="plip-btn plip-press-control plip-nav-hit relative"
                          >
                            {translate("取消")}
                          </button>
                        </div>
                        {groups.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {groups.map((grp) => (
                              <button
                                key={grp}
                                type="button"
                                onClick={() => applyBatchUpdate({ group: grp })}
                                className="rounded-[var(--plip-control-radius-md)] bg-[var(--plip-btn-secondary-bg)] px-3 py-1 text-xs font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)] transition cursor-pointer"
                              >
                                {formatShelfGroup(grp)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="min-w-0">
                        {importCards.length === 0 && books.length === 0 && collections.length === 0 && !showPrivateShelf && activeTab === 'all' && !activeGroup && !searchQuery.trim() ? (
                          <EmptyBookshelf onTriggerImport={onTriggerImport} />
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
                                        data-variant="soft"
                  className="plip-btn plip-press-control plip-nav-hit relative"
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
                            ref={libraryShelfBooks.length <= 30 ? resultsMotionRef : undefined}
                            className={viewMode === 'grid' ? 'plip-motion-page plip-shelf-grid pb-10' : 'plip-motion-page min-w-0'}
                          >
                            {importCards}
                            {collectionCards}
                            {libraryShelfBooks.map((book, idx) => {
                              const shelfIdx = idx + importCards.length + collectionCards.length;
                              return renderBook(book, book.id, shelfIdx >= 12, shelfIdx < 12, shelfIdx < 2);
                            })}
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
      </div>

      {activeCollection && (
        <Suspense fallback={null}>
          <ShelfCollectionSubpage
            activeCollection={activeCollection}
            collectionEntered={collectionEntered}
            collectionClosing={collectionClosing}
            nativeMobileBack={nativeMobileBack}
            pageTopInset={pageTopInset}
            collectionHeaderRef={collectionHeaderRef}
            collectionViewportRef={collectionViewportRef}
            collectionMotionRef={collectionMotionRef}
            collectionCount={collectionCounts.get(activeCollection.id) ?? 0}
            collectionPending={collectionPending}
            collectionBusy={collectionBusy}
            collectionError={collectionError}
            collectionProviders={collectionProviders}
            collectionShelfBooks={collectionShelfBooks}
            activeTab={activeTab}
            sortBy={sortBy}
            viewMode={viewMode}
            renderBook={renderBook}
            onClose={closeCollection}
            onSetActiveTab={setActiveTab}
            onSetSortBy={setSortBy}
            onSetViewMode={setViewMode}
            onImportAll={() => void importAllCollectionVideos()}
            onImportItem={(videoId) => void importCollectionVideo(videoId)}
            onRefresh={() => void refreshCollectionVideos()}
          />
        </Suspense>
      )}

      <PopoverPresence>{menuBook && (
        <div
          ref={bookMenuRef}
          id={bookMenuId}
          role="group"
          aria-label={translate("书籍操作")}
          onClick={(e) => e.stopPropagation()}
          className="plip-menu absolute z-[var(--plip-z-popover)] w-44 max-w-[calc(100vw-16px)] max-h-[min(70dvh,420px)] overflow-y-auto overscroll-contain"
        >
          <BookActionMenuItems
            book={menuBook}
            variant="popover"
            collections={collections}
            onClose={closeBookMenu}
            onShowDetails={setDetailBook}
            onListenBook={onListenBook}
            onUpdateBook={onUpdateBook}
            onEditBook={openEditDrawer}
            onToggleBookInCollection={onToggleBookInCollection}
            onExportBookNotes={onExportBookNotes}
            onDeleteBooks={onDeleteBooks}
          />
        </div>
      )}</PopoverPresence>

      {/* Native Book Detail Subpage */}
      <ScreenPresence>{shownDetailBook && !editingBook && (
        <div
          key={`detail-${shownDetailBook.id}`}
          data-opaque-subpage="true"
          data-ios-back-screen={nativeMobileBack ? '' : undefined}
          className={`${pageTopInset} plip-collection-page`}
        >
          <Suspense fallback={null}>
            <ShelfBookDetailSubpage
              book={shownDetailBook}
              locale={locale}
              detailHeaderRef={detailHeaderRef}
              detailViewportRef={detailViewportRef}
              onClose={() => setDetailBook(null)}
              onEdit={openEditDrawer}
              onPrefetchBook={onPrefetchBook}
              onOpenBook={onOpenBook}
              onListenBook={onListenBook}
            />
          </Suspense>
        </div>
      )}</ScreenPresence>

      {/* Native Edit Book Subpage */}
      {editSubpageMounted && (
        <Suspense fallback={null}>
          <ShelfEditBookSubpage
            editingBook={editingBook}
            hasDetailBook={Boolean(detailBook)}
            nativeMobileBack={nativeMobileBack}
            pageTopInset={pageTopInset}
            editHeaderRef={editHeaderRef}
            editViewportRef={editViewportRef}
            coverUploadRef={coverUploadRef}
            groups={groups}
            editTitle={editTitle}
            editAuthor={editAuthor}
            editGroup={editGroup}
            editLanguage={editLanguage}
            editPublisher={editPublisher}
            editDescription={editDescription}
            editCoverTheme={editCoverTheme}
            editCoverDataUrl={editCoverDataUrl}
            onChangeTitle={setEditTitle}
            onChangeAuthor={setEditAuthor}
            onChangeGroup={setEditGroup}
            onChangeLanguage={setEditLanguage}
            onChangePublisher={setEditPublisher}
            onChangeDescription={setEditDescription}
            onChangeCoverTheme={setEditCoverTheme}
            onChangeCoverDataUrl={setEditCoverDataUrl}
            onCoverFileSelected={handleCoverFileSelected}
            onSave={handleSaveEditBook}
            onClose={() => setEditingBook(null)}
          />
        </Suspense>
      )}

      {/* Native Wi-Fi Transfer Subpage */}
      <ScreenPresence>{wifiTransferOpen && onImportSources && (
        <div
          key="wifi-transfer"
          data-opaque-subpage="true"
          data-ios-back-screen={nativeMobileBack ? '' : undefined}
          className={`${pageTopInset} plip-collection-page`}
        >
          <header
            ref={wifiHeaderRef}
            data-tauri-drag-region="deep"
            className="plip-nav-bar plip-page-gutter shrink-0 select-none page-desktop:pt-3 page-desktop:pb-2.5"
          >
            <div className="flex h-11 items-center gap-2 page-desktop:h-auto page-desktop:min-h-[var(--plip-control-h-lg)] page-desktop:gap-2">
              <div className="flex shrink-0 items-center gap-2">
                <NavBackButton
                  onClick={() => setWifiTransferOpen(false)}
                  label={translate("返回书架")}
                  desktopLabel={translate("书架")}
                />
                <span aria-hidden="true" className="plip-breadcrumb-slash hidden page-desktop:inline">/</span>
              </div>
              <h1 className="min-w-0 flex-1 truncate text-[15px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                {translate("局域网 Wi-Fi 传书")}
              </h1>
            </div>
          </header>

          <div ref={wifiViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
          <div
            onScroll={(event) => {
              syncScrolledPair(wifiHeaderRef.current, wifiViewportRef.current, event.currentTarget.scrollTop > 4);
            }}
            className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2 pb-10"
          >
            <Suspense fallback={null}>
              <WifiTransferPanel onImportSources={onImportSources} onToast={onToast} />
            </Suspense>
          </div>
          </div>
        </div>
      )}</ScreenPresence>
    </div>
  );
});
