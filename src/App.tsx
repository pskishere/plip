import { MotionPresence, PopoverPresence, ScreenPresence } from './components/common/MotionPresence';
import { PluginErrorBoundary } from './components/common/PluginErrorBoundary';
import { invoke } from '@tauri-apps/api/core';
import { useMacUpdate } from './hooks/useMacUpdate';
import { useAndroidUpdate } from './hooks/useAndroidUpdate';
import { isOfflineModelDownloading } from './hooks/useOfflineModelDownload';
import { isIosDevice, observeIosKeyboard } from './lib/iosKeyboard';
import { observeFoldableViewport, useFoldableViewport } from './lib/foldable';
import { localizeNativeError } from './lib/native/localizedErrors';
import { discardMediaArchive, hasLocalMediaCopy, importNativeMedia, storeWebMediaFile } from './lib/native/mediaArchive';
import type { BookPageFiles } from './lib/native/bookAssets';
import { localizeLabel, syncDocumentLanguage, useLocale, translate } from './lib/i18n';
import { armReadingPageHold, desktopReadingVideoBook, detachedVideo, hideReadingPageBar, releaseDesktopVideoForBook, setDesktopReaderParked, setDetachedVideoOpener, showReadingPageBar, stopDetachedVideo, subscribeDetachedVideo, takeParkedReaderClose, type DetachedVideoSession } from './lib/media/videoBackground';
import { READING_STATS_ENABLED } from './lib/distribution';
import { buildCommandRegistry, splitWorkspaceNav } from './core/plugins/workspaceNav';
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties } from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  BarChart3,
  BookOpen,
  Layers,
  LoaderCircle,
  List,
  Moon,
  Plus,
  Search,
  Sliders,
  Sun,
  Upload,
  User,
} from './components/icons/IconfontIcons';
import {
  DEFAULT_AI_SETTINGS,
  DEFAULT_READER_SETTINGS,
  resolveAccent,
  DEFAULT_TTS_SETTINGS,
  type Annotation,
  type BookMeta,
  type BookMetaUpdate,
  type ChapterData,
  type CollectionMeta,
  type DailyReadingStats,
  type ParsedBookResult,
  type ReaderDestination,
} from './types/book';
import {
  deleteAnnotation,
  deleteBook,
  deleteCollection,
  formatNotesAsMarkdown,
  getAiChat,
  getAiSettings,
  getAllAnnotations,
  getAllBooks,
  getAllChaptersForBook,
  getAllCollections,
  getAnnotationsForBook,
  getBookChapter,
  getBookmarksForBook,
  getCachedAllChaptersForBook,
  getComicPageBlocks,
  getDailyStats,
  addTodayReadingSeconds,
  LOCAL_READING_STATS_KEY,
  migrateLegacyDailyStats,
  getReaderSettings,
  getTtsSettings,
  replaceBookChapters,
  saveAiSettings,
  saveAnnotation,
  saveBookWithChapters,
  saveCollection,
  saveReaderSettings,
  saveTtsSettings,
  updateBookMeta,
} from './lib/storage/db';
import {
  finishDocumentImportInbox,
  hasMacOverlayTitlebar,
  isAndroidRuntime,
  isIosRuntime,
  isTauriApp,
  nativeBookSources,
  pickNativeBookSources,
  readDocumentImportInbox,
  saveNativeTextFile,
  subscribeDocumentImportInbox,
  subscribeNativeDragDrop,
  syncNativeLanguage,
  type NativeBookSource,
} from './lib/native/tauriBridge';
import {
  bookImportProblem,
  NO_DESKTOP_BOOK_CONVERSION,
  readBookConversionSupport,
  type BookConversionSupport,
} from './lib/native/bookConversion';
import { bookFileType, COMIC_FORMATS, SUPPORTED_EXTENSIONS } from './lib/parsers/bookFormats';
import { createBookId, parseTitleAndAuthorFromFilename } from './lib/parsers/coverGenerator';
import { comicArchiveIsPresent, discardComicArchive, importNativeComic } from './lib/native/comicArchive';
import {
  getEdgeVoiceById,
  narrationVoice,
  resolveSentenceVoice,
  supportsLocalZipVoice,
} from './lib/audio/edgeVoices';
import { getLocalVoiceById, resolveLocalPlaybackVoice } from './lib/audio/localVoices';
import type { TranslationLanguage } from './lib/ai/bookTranslation';
import { wholeBookTranslationManager } from './lib/ai/wholeBookTranslationManager';
import { useCloudLibrarySync } from './hooks/useCloudLibrarySync';
import { useDesktopComputeWorker } from './hooks/useDesktopComputeWorker';
import { useDesktopTaskAnnouncer } from './hooks/useDesktopTaskAnnouncer';
import { DesktopTasksTray } from './components/profile/DesktopJobRow';
import { canRunDesktopComputeJobs, clearDesktopComputeJobsForBook, enqueueDesktopYoutubeTranscriptJob, shouldDelegateYoutubeTranscript } from './lib/media/desktopComputeJobs';
import { downloadTextFile } from './lib/utils';
import { useAudiobook, type SleepTimerOption } from './hooks/useAudiobook';
import { maxAudiobookRate } from './lib/audio/iosAudiobook';
import {
  planSharedVideoCollections,
} from './lib/collections/collectionSource';
import {
  collectionPendingItems,
  createYoutubeMediaSourceHost,
  isYoutubeUrl,
  upsertYoutubePluginCollection,
} from './lib/media/youtube/mediaSourceHost';
import {
  prepareVideoSubtitlesBeforeReading as prepareVideoSubtitles,
  runVideoPreOpenCheck,
} from './lib/media/youtube/videoPreOpen';
import { DeferredView, DeferredViewStatus } from './components/common/DeferredView';
import { deferredTab } from './components/common/deferredTab';
import { KeptPage, PageMotionProvider, type PageMotionDirection } from './components/common/KeptPage';
import { Drawer, DrawerHeader } from './components/common/Drawer';
import { PlipLogo } from './components/common/PlipLogo';
import { DuoNavRail } from './components/shell/DuoNavRail';
import { BookshelfView } from './components/bookshelf/BookshelfView';
import type { PendingBookImport } from './components/bookshelf/ShelfBookCards';
import { FloatingPlayerContext } from './components/audiobook/FloatingPlayerContext';
import { BookAssetRevisionContext } from './components/reader/BookAssetRevisionContext';

import { DISMISS_DRAWER_EVENT, useIosBackGesture } from './hooks/useIosBackGesture';
import { triggerHaptic } from './lib/native/haptics';
import {
  consumeBookHeroOrigin,
  isNativeMobileApp,
  mobileNativeShare,
  notifyMobileAppReady,
  scrollActiveViewToTop,
  type BookHeroOrigin,
} from './lib/native/mobileNative';
import { usePersistedSettings } from './hooks/usePersistedSettings';
import { usePwa } from './hooks/usePwa';
import { subscribePwaLaunchFiles } from './lib/pwa';
import { prepareOriginalPdf } from './components/reader/originalPdfPrep';
import { startsWithOriginalPdf } from './components/reader/pdfPageLocations';
import type { ReaderInitialData, ReaderViewHandle } from './components/reader/ReaderView';
import { VideoMiniPlayer } from './components/reader/VideoMiniPlayer';
import { isEphemeralBookId } from './lib/books/ephemeralBook';
import type { WebParseOptions } from './lib/web/webPageExtractor';
import { resolvePluginDisplayName, resolvePluginNavLabel } from './core/plugins/sourceProtocol';
import type { ShelfMediaSourceHost } from './lib/media/shelfMediaSourceHost';
import { resolveShelfSourceEntries } from './core/plugins/sourceEntries';
import {
  resolveInstalledExternalPluginRecord,
  useInstalledExternalPlugins,
  type ExternalPluginSummary,
} from './lib/native/externalPluginBridge';
import {
  AI_FEATURE_PLUGIN_ID,
  isExternalFeaturePluginsMode,
  NOTES_FEATURE_PLUGIN_ID,
  useActiveFeaturePlugins,
} from './lib/native/featurePluginRuntime';
import { getPluginNavIcon, type PluginGlyphProps } from './components/common/PluginGlyph';
import type { InstalledPluginInfo } from './lib/native/pluginHost';

const LazyExternalBookSourcePage =
  import.meta.env.MODE === 'app-store'
    ? null
    : lazy(() =>
        import('./components/bookshelf/ExternalBookSourcePage').then((m) => ({
          default: m.ExternalBookSourcePage,
        })),
      );
const LazyExternalMediaSourceDrawer =
  import.meta.env.MODE === 'app-store'
    ? null
    : lazy(() =>
        import('./components/profile/ExternalMediaSourceDrawer').then((m) => ({
          default: m.ExternalMediaSourceDrawer,
        })),
      );

const CommandPalette = lazy(() =>
  import('./components/common/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
const BookMindMapDrawer = lazy(() =>
  import('./components/reader/BookMindMapDrawer').then((m) => ({ default: m.BookMindMapDrawer })),
);
const MiniPlayerBar = lazy(() =>
  import('./components/audiobook/MiniPlayerBar').then((m) => ({ default: m.MiniPlayerBar })),
);
const MacSoftwareUpdate = lazy(() =>
  import('./components/profile/MacSoftwareUpdate').then((m) => ({ default: m.MacSoftwareUpdate })),
);
const WebAppPwaCard = lazy(() =>
  import('./components/profile/WebAppPwaCard').then((m) => ({ default: m.WebAppPwaCard })),
);
const YoutubePreOpenModal = lazy(() =>
  import('./components/bookshelf/YoutubePreOpenModal').then((m) => ({ default: m.YoutubePreOpenModal })),
);

const /** Changing this re-attaches the shelf bar after the player module is reloaded. */
VIDEO_BAR_EPOCH = 1;
/** Matches the page-switch animation in index.css. */
const PAGE_SWITCH_MS = 240;

type ActiveReader = ReaderDestination & {
  bookId: string;
  View: Awaited<ReturnType<typeof loadReaderView>>['ReaderView'];
  initialData: ReaderInitialData;
};

const EMPTY_DAILY_STATS: DailyReadingStats[] = [];
const BOOK_PARSED_PROGRESS = 85;

import {
  PlipAgentDrawer,
  agentTabFallback,
  type ActivePageContext,
  type AgentLaunchPayload,
} from './plugins/ai/entry';
import { BUILTIN_PLUGINS } from './plugins/builtin';
import {
  collectBuiltinCommands,
  collectBuiltinNavItems,
  isBuiltinPluginEnabled,
  isTabEnabledByBuiltinPlugins,
  parseBuiltinPluginPrefs,
  readBuiltinPluginPrefs,
  writeBuiltinPluginPrefs,
  type BuiltinPluginPrefs,
  type BuiltinPluginTarget,
} from './core/plugins/builtinPlugins';
import { BuiltinPluginsContext, type BuiltinPluginsState } from './core/plugins/builtinPluginsContext';
import { plipHostEvents } from './core/plugins/hostEvents';
import {
  readerThemeTokensToCssVars,
  useHostCommands,
  useReaderThemes,
  useWorkspacePages,
} from './core/plugins/hostSlots';
const loadReaderView = () => import('./components/reader/ReaderView');
const [ProfileStatsView, profileTabFallback] = deferredTab(() => import('./components/profile/ProfileStatsView').then(module => ({ default: module.ProfileStatsView })));

import {
  isAppTab,
  isPluginPageTab,
  pendingBookImport,
  pluginIdFromTab,
  pluginTabId,
  readAiSettingsPanel,
  readAppTab,
  readProfileSection,
  tabToHash,
  type AiSettingsPanel,
  type AppTab,
  type ImportFailure,
} from './appRoutes';
import { YOUTUBE_SOURCE_PLUGIN_ID } from './lib/media/mediaSourceIdentity';


export function App() {
  useEffect(observeIosKeyboard, []);
  useEffect(observeFoldableViewport, []);
  const foldable = useFoldableViewport();
  /** iPhone Duo, unfolded: wide enough for a side bar next to the content. */
  const duoWide = foldable.duoMode === 'wide';
  const locale = useLocale();
  useEffect(() => {
    syncDocumentLanguage();
    syncNativeLanguage(locale);
  }, [locale]);
  const externalFeatureMode = isExternalFeaturePluginsMode();
  const activeFeaturePlugins = useActiveFeaturePlugins();
  const [storedBuiltinPrefs, setStoredBuiltinPrefs] = useState<BuiltinPluginPrefs>(readBuiltinPluginPrefs);
  const builtinPlugins = useMemo<BuiltinPluginPrefs>(() => (
    externalFeatureMode
      ? { notes: activeFeaturePlugins.notesInstalled, ai: activeFeaturePlugins.aiInstalled }
      : storedBuiltinPrefs
  ), [activeFeaturePlugins.aiInstalled, activeFeaturePlugins.notesInstalled, externalFeatureMode, storedBuiltinPrefs]);
  const builtinPluginsRef = useRef(builtinPlugins);
  builtinPluginsRef.current = builtinPlugins;
  const builtinPluginsState = useMemo<BuiltinPluginsState>(() => ({
    prefs: builtinPlugins,
    isPluginEnabled: (pluginId) => {
      if (externalFeatureMode) {
        if (pluginId === 'feature.notes') return activeFeaturePlugins.isInstalled(NOTES_FEATURE_PLUGIN_ID);
        if (pluginId === 'feature.ai') return activeFeaturePlugins.isInstalled(AI_FEATURE_PLUGIN_ID);
        if (activeFeaturePlugins.isInstalled(pluginId)) return true;
        if (pluginId === NOTES_FEATURE_PLUGIN_ID || pluginId === AI_FEATURE_PLUGIN_ID) return false;
      }
      if (pluginId === NOTES_FEATURE_PLUGIN_ID || pluginId === 'feature.notes') return builtinPlugins.notes;
      if (pluginId === AI_FEATURE_PLUGIN_ID || pluginId === 'feature.ai') return builtinPlugins.ai;
      return isBuiltinPluginEnabled(pluginId, builtinPlugins, BUILTIN_PLUGINS);
    },
  }), [activeFeaturePlugins, builtinPlugins, externalFeatureMode]);
  const registeredWorkspacePages = useWorkspacePages(builtinPluginsState.isPluginEnabled);
  const registeredReaderThemes = useReaderThemes(builtinPluginsState.isPluginEnabled);
  const handleUpdateBuiltinPlugins = useCallback((patch: Partial<BuiltinPluginPrefs>) => {
    setStoredBuiltinPrefs((previous) => {
      const next = parseBuiltinPluginPrefs({ ...previous, ...patch });
      writeBuiltinPluginPrefs(next);
      for (const [key, value] of Object.entries(patch)) {
        if (typeof value === 'boolean' && previous[key] !== value) {
          plipHostEvents.emit('plugin:toggled', { pluginId: `feature.${key}`, enabled: value });
        }
      }
      return next;
    });
  }, []);
  const PlipAgentComponent = externalFeatureMode
    ? activeFeaturePlugins.aiExports?.PlipAgentDrawer
    : PlipAgentDrawer;
  const [activeTab, setActiveTabState] = useState<AppTab>(() => {
    const initial = readAppTab();
    if (externalFeatureMode) return initial;
    return isTabEnabledByBuiltinPlugins(initial, builtinPluginsRef.current, BUILTIN_PLUGINS) ? initial : 'shelf';
  });
  // The page being left stays visible for one beat so the new page can slide
  // over it instead of the sections cutting.
  const [pageDirection, setPageDirection] = useState<PageMotionDirection>('forward');
  const [leavingPage, setLeavingPage] = useState<AppTab | null>(null);
  const [pageMotionArmed, setPageMotionArmed] = useState(false);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const pageMotionTimerRef = useRef<number | null>(null);
  /** Phone speed-dial: the extra sections fan out from one round button. */
  const [mobileDialOpen, setMobileDialOpen] = useState(false);
  const [profileSection, setProfileSection] = useState(readProfileSection);
  const [aiSettingsPanel, setAiSettingsPanel] = useState(readAiSettingsPanel);
  const [books, setBooks] = useState<BookMeta[]>([]);
  // The shelf's books, kept in a ref as well: callbacks that read the library
  // must not change identity every time progress is saved, or the reader
  // re-renders on every scroll pause.
  const booksRef = useRef(books);
  booksRef.current = books;
  const [collections, setCollections] = useState<CollectionMeta[]>([]);
  // The shelf's collections, kept in a ref as well: an import that runs
  // while another one is still going would read a stale state and put a
  // second copy of the same source on the shelf.
  const collectionsRef = useRef<CollectionMeta[]>([]);
  const updateCollections = useCallback((update: (previous: CollectionMeta[]) => CollectionMeta[]) => {
    const next = update(collectionsRef.current);
    collectionsRef.current = next;
    setCollections(next);
  }, []);
  const [libraryRevision, setLibraryRevision] = useState(0);
  const [libraryStatus, setLibraryStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [allAnnotations, setAllAnnotations] = useState<Annotation[]>([]);
  const inTauri = isTauriApp();
  const macOverlayTitlebar = hasMacOverlayTitlebar();
  const nativeIosBack = inTauri && isIosDevice();
  const nativeAndroid = inTauri && /\bAndroid\b/i.test(navigator.userAgent);
  const nativeMobileBack = nativeIosBack || nativeAndroid;
  const nativeApple = inTauri && (isIosDevice() || navigator.userAgent.includes('Macintosh'));
  const nativeDocumentImport = nativeApple || nativeAndroid;
  const [privateShelfOpen, setPrivateShelfOpen] = useState(false);
  const [privateUnlocked, setPrivateUnlocked] = useState(false);
  const [privateAuthPending, setPrivateAuthPending] = useState(false);
  const [privateLockRevision, setPrivateLockRevision] = useState(0);
  const privateAuthAttempt = useRef<symbol | null>(null);
  const canReadPrivate = !nativeApple || privateUnlocked;
  const publicBooks = useMemo(() => books.filter((book) => !book.isPrivate), [books]);
  const publicAnnotations = useMemo(() => {
    const publicIds = new Set(publicBooks.map((book) => book.id));
    return allAnnotations.filter((annotation) => publicIds.has(annotation.bookId));
  }, [allAnnotations, publicBooks]);
  const accessibleBooks = canReadPrivate ? books : publicBooks;
  const accessibleAnnotations = canReadPrivate ? allAnnotations : publicAnnotations;
  const [readingStats, setReadingStats] = useState<{ key: string; days: DailyReadingStats[] } | null>(null);
  const readingStatsKey = LOCAL_READING_STATS_KEY;
  const dailyStats = readingStats && readingStats.key === readingStatsKey ? readingStats.days : EMPTY_DAILY_STATS;

  const [activeReader, setActiveReader] = useState<ActiveReader | null>(null);
  const [heroOrigin, setHeroOrigin] = useState<BookHeroOrigin | null>(null);
  const heroOverlayRef = useRef<HTMLDivElement>(null);
  const mobileNavRef = useRef<HTMLElement>(null);
  const mobileNavScrubRef = useRef<{ active: boolean; moved: boolean; startX: number; lastIdx: number }>({
    active: false,
    moved: false,
    startX: 0,
    lastIdx: -1,
  });
  // The reading-page video window stays mounted when the page is dismissed.
  const [readerParked, setReaderParked] = useState(false);
  const readerParkedRef = useRef(false);
  readerParkedRef.current = readerParked;
  const leaveReaderRef = useRef<() => void>(() => {});
  const [ephemeralBook, setEphemeralBook] = useState<BookMeta | null>(null);
  const [openingBook, setOpeningBook] = useState(false);
  const [openingStatus, setOpeningStatus] = useState<string | null>(null);
  // null means a download is running but has not reported a byte count yet.
  const downloadingBooks = useRef(new Map<string, number | null>());
  const [downloadProgress, setDownloadProgress] = useState<ReadonlyMap<string, number | null>>(() => new Map());
  const [bookAssetRevisions, setBookAssetRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const missingBookAssets = useRef(new Map<string, number>());
  const readerOpenAttempt = useRef<{ bookId: string } | null>(null);
  const syncLibraryRef = useRef<(() => Promise<void>) | null>(null);
  const readerViewRef = useRef<ReaderViewHandle>(null);
  const cancelOpenBook = useCallback((ids?: readonly string[]) => {
    const attempt = readerOpenAttempt.current;
    if (!attempt || (ids && !ids.includes(attempt.bookId))) return;
    readerOpenAttempt.current = null;
    setOpeningBook(false);
  }, []);

  const beginPageMotion = useCallback((from: AppTab, to: AppTab) => {
    if (from === to || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const rank = (tab: AppTab): number => {
      if (tab === 'shelf') return 10;
      if (isPluginPageTab(tab)) return 20;
      if (tab === 'agent') return 30;
      if (tab === 'notes') return 40;
      return 50;
    };
    const direction: PageMotionDirection = rank(to) < rank(from) ? 'back' : 'forward';
    if (pageMotionTimerRef.current !== null) window.clearTimeout(pageMotionTimerRef.current);
    setPageMotionArmed(true);
    setPageDirection(direction);
    setLeavingPage(from);
    pageMotionTimerRef.current = window.setTimeout(() => {
      pageMotionTimerRef.current = null;
      setLeavingPage(null);
    }, PAGE_SWITCH_MS);
  }, []);

  useLayoutEffect(() => {
    const attempt = readerOpenAttempt.current;
    if (attempt && !accessibleBooks.some(book => book.id === attempt.bookId)) cancelOpenBook();
  }, [accessibleBooks, cancelOpenBook]);
  useEffect(() => {
    const redirectUnavailableRoute = () => {
      if (window.location.hash.startsWith('#/search') || window.location.hash === '#/shelf/search') {
        window.history.replaceState(null, '', '#/shelf');
      }
      if (!externalFeatureMode && !isTabEnabledByBuiltinPlugins(readAppTab(), builtinPluginsRef.current, BUILTIN_PLUGINS)) {
        window.history.replaceState(null, '', '#/shelf');
      }
    };
    const handleNavigation = () => {
      cancelOpenBook();
      redirectUnavailableRoute();
      const next = readAppTab();
      beginPageMotion(activeTabRef.current, next);
      setActiveTabState(next);
      setProfileSection(readProfileSection());
      setAiSettingsPanel(readAiSettingsPanel());
      leaveReaderRef.current();
    };
    redirectUnavailableRoute();
    window.addEventListener('hashchange', handleNavigation);
    return () => {
      readerOpenAttempt.current = null;
      if (pageMotionTimerRef.current !== null) window.clearTimeout(pageMotionTimerRef.current);
      window.removeEventListener('hashchange', handleNavigation);
    };
  }, [beginPageMotion, cancelOpenBook]);

  const setActiveTab = useCallback((tab: AppTab, section?: 'stats' | 'settings', panel?: AiSettingsPanel) => {
    const resolvedTab: AppTab =
      isPluginPageTab(tab) || isTabEnabledByBuiltinPlugins(tab, builtinPluginsRef.current, BUILTIN_PLUGINS)
        ? tab
        : 'shelf';
    cancelOpenBook();
    if (resolvedTab === 'profile') {
      const next = !READING_STATS_ENABLED
        ? 'settings'
        : (section ?? (activeTab === 'profile' ? profileSection : 'settings'));
      const hash = next === 'settings' ? '#/profile/settings' + (panel ? '/' + panel : '') : '#/profile';
      if (window.location.hash !== hash) window.history.pushState(null, '', hash);
      setProfileSection(next);
      setAiSettingsPanel(panel);
    } else if (readAppTab() !== resolvedTab) {
      window.history.pushState(null, '', tabToHash(resolvedTab));
    }
    beginPageMotion(activeTabRef.current, resolvedTab);
    setActiveTabState(resolvedTab);
  }, [activeTab, profileSection, beginPageMotion, cancelOpenBook]);

  const [mindMapTarget, setMindMapTarget] = useState<{
    book: BookMeta;
    chapters: ChapterData[];
  } | null>(null);

  const [importing, setImporting] = useState(false);
  const importBusy = useRef(false);
  const nativePickerPending = useRef(false);
  const documentImportDrain = useRef({ active: false, requested: false, processed: new Set<string>() });
  const [documentImportRevision, setDocumentImportRevision] = useState(0);
  const [importReport, setImportReport] = useState<{ imported: number; failures: ImportFailure[] } | null>(null);
  const [pendingImports, setPendingImports] = useState<PendingBookImport[]>([]);
  const [pendingYoutubeOpen, setPendingYoutubeOpen] = useState<{
    book: BookMeta;
    destination?: ReaderDestination;
    needsDownload: boolean;
  } | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [agentDrawerOpen, setAgentDrawerOpen] = useState(false);
  const [agentPageHost, setAgentPageHost] = useState<HTMLDivElement | null>(null);
  const [agentWasOpened, setAgentWasOpened] = useState(false);
  const [agentLaunchPayload, setAgentLaunchPayload] = useState<AgentLaunchPayload | null>(null);
  const agentLaunchSeqRef = useRef(0);
  const [toast, setToast] = useState<string | null>(null);
  const longToast = Boolean(toast && (toast.length > 40 || toast.includes('\n')));

  const showToast = useCallback((message: NonNullable<typeof toast>) => {
    setToast(message);
  }, []);

  const prepareVideoSubtitlesBeforeReading = useCallback(
    async (
      book: BookMeta,
      onProgress: (message: string, percent: number | null) => void,
    ): Promise<boolean> => {
      const { tryFetchMediaCaptionsAndSave, prepareVideoTranscript } = await import('./lib/media/prepareVideoTranscript');
      return prepareVideoSubtitles(book, onProgress, {
        shouldDelegateTranscript: shouldDelegateYoutubeTranscript,
        enqueueDesktopTranscriptJob: enqueueDesktopYoutubeTranscriptJob,
        isMobile: isAndroidRuntime() || isIosRuntime(),
        tryFetchMediaCaptionsAndSave,
        prepareVideoTranscript,
        getAllBooks,
        updateBookMeta,
        replaceBookInState: (refreshed) => setBooks((prev) => prev.map((b) => (b.id === refreshed.id ? refreshed : b))),
        showToast,
        translate,
      });
    },
    [setBooks, showToast],
  );

  const setBookDownload = useCallback((bookId: string, percent: number | null | undefined) => {
    const progress = downloadingBooks.current;
    if (percent === undefined) progress.delete(bookId);
    else progress.set(bookId, percent);
    setDownloadProgress(new Map(progress));
  }, []);

  const updateBookPageFiles = useCallback((bookId: string, files: BookPageFiles | null) => {
    if (!files) return;
    const previousMissing = missingBookAssets.current.get(bookId);
    if (files.missing.length) missingBookAssets.current.set(bookId, files.missing.length);
    else missingBookAssets.current.delete(bookId);
    if (previousMissing !== undefined && files.missing.length < previousMissing) {
      setBookAssetRevisions(previous => {
        const revisions = new Map(previous);
        revisions.set(bookId, (revisions.get(bookId) ?? 0) + 1);
        return revisions;
      });
    }
  }, []);

  // The shelf stays usable. The cover shows how many bytes of this book have
  // arrived, and leaving the page does not cancel the download.
  const downloadBookFiles = useCallback((book: BookMeta, requiredForReading = true) => {
    if (downloadingBooks.current.has(book.id)) return;
    const unavailable = requiredForReading
      ? translate('这本书的文件还没下载到这台设备')
      : translate('部分书内图片或媒体文件尚未下载。');
    if (book.isPrivate) {
      showToast(unavailable);
      return;
    }
    downloadingBooks.current.set(book.id, null);
    if (!requiredForReading) showToast(translate('正在下载这本书…'));
    void (async () => {
      let shown = false;
      const show = (percent: number | null) => {
        shown = true;
        setBookDownload(book.id, percent);
      };
      try {
        if (book.localComicArchive) {
          show(null);
          await syncLibraryRef.current?.();
          if (await comicArchiveIsPresent(book.id) === false) {
            showToast(translate('这本书的文件还没下载到这台设备'));
          }
        } else {
          show(null);
          const { listen } = await import('@tauri-apps/api/event');
          const unlisten = await listen<{ bookId: string; received: number; total: number }>(
            'book-page-download',
            (event) => {
              const { bookId, received, total } = event.payload;
              if (bookId !== book.id || total <= 0) return;
              show(Math.min(100, Math.round((received / total) * 100)));
            },
          );
          try {
            const found = await invoke<boolean>('download_book_page_pack', { bookId: book.id });
            const { bookPageFiles } = await import('./lib/native/bookAssets');
            const files = await bookPageFiles(book.id);
            updateBookPageFiles(book.id, files);
            if (files ? files.missing.length > 0 : !found) {
              showToast(unavailable);
            }
          } finally {
            unlisten();
          }
        }
      } catch (error) {
        console.warn('Could not download the book files', error);
        showToast(unavailable);
      } finally {
        downloadingBooks.current.delete(book.id);
        if (shown) setBookDownload(book.id, undefined);
      }
    })();
  }, [setBookDownload, showToast, updateBookPageFiles]);

  const openBookRef = useRef<((book: BookMeta, destination?: ReaderDestination, options?: { skipVideoPrecheck?: boolean }) => Promise<boolean>) | null>(null);
  const activeReaderRef = useRef<ActiveReader | null>(null);
  activeReaderRef.current = activeReader;

  // Download a cloud-synced video file (MediaArchive) in resumable 4 MB Range
  // chunks with live percentage progress on the bookshelf card.
  const downloadBookMedia = useCallback((book: BookMeta, destination?: ReaderDestination) => {
    if (downloadingBooks.current.has(book.id)) {
      const pct = downloadingBooks.current.get(book.id);
      showToast(pct != null
        ? translate('正在下载视频（{percent}%）…', { percent: pct })
        : translate('正在下载视频…'));
      return;
    }
    if (book.isPrivate) {
      showToast(translate('这本书的文件还没下载到这台设备'));
      return;
    }
    downloadingBooks.current.set(book.id, 0);
    setBookDownload(book.id, 0);
    showToast(translate('正在下载视频，支持断点续传…'));
    void (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen<{ bookId: string; received: number; total: number }>(
        'book-media-download',
        (event) => {
          const { bookId, received, total } = event.payload;
          if (bookId !== book.id || total <= 0) return;
          setBookDownload(book.id, Math.min(100, Math.round((received / total) * 100)));
        },
      );
      try {
        const found = await invoke<boolean>('download_book_media', { bookId: book.id });
        if (!found) {
          showToast(translate('视频文件尚未同步到云端，请先在桌面端完成同步。'));
          return;
        }
        let readyBook = book;
        if (!book.downloadedVideo) {
          readyBook = { ...book, downloadedVideo: true };
          void updateBookMeta(book.id, { downloadedVideo: true }).then((updated) => {
            if (updated) setBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
          });
        }
        if (!activeReaderRef.current) {
          void openBookRef.current?.(readyBook, destination);
        } else {
          showToast(translate('视频已下载完成，点击即可播放。'));
        }
      } catch (error) {
        console.warn('Could not download synced video media', error);
        const code = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
        if (code === 'cloudNotConnected' || code === 'cloudExpired') {
          showToast(translate('请先在设置中连接云同步后再下载视频。'));
        } else {
          showToast(translate('视频下载中断，已保留进度，再次点击即可续传。'));
        }
      } finally {
        unlisten();
        downloadingBooks.current.delete(book.id);
        setBookDownload(book.id, undefined);
      }
    })();
  }, [setBookDownload, showToast]);

  const openBook = useCallback(async (
    book: BookMeta,
    destination?: ReaderDestination,
    options?: { skipVideoPrecheck?: boolean },
  ) => {
    if (book.isPrivate && !canReadPrivate) {
      showToast(translate("未能解锁私密书架，请重试。"));
      return false;
    }
    cancelOpenBook();
    if (activeReader?.bookId === book.id) {
      setReaderParked(false);
      setActiveReader({ bookId: book.id, View: activeReader.View, initialData: activeReader.initialData, ...destination });
      return true;
    }
    if (book.format === 'video') releaseDesktopVideoForBook(book.id);

    const attempt = { bookId: book.id };
    readerOpenAttempt.current = attempt;
    // A comic whose ZIP is not on this device opens as a blank page with a
    // retry button. Download it first, and stay on the shelf if it does not arrive.
    if (isTauriApp() && book.localComicArchive) {
      const present = await comicArchiveIsPresent(book.id);
      if (readerOpenAttempt.current !== attempt) return false;
      if (present === false) {
        downloadBookFiles(book);
        return false;
      }
    }
    // Avoid flashing "读取中…" for fast (<120ms) single-chapter opens.
    const loadingTimer = window.setTimeout(() => {
      if (readerOpenAttempt.current === attempt) setOpeningBook(true);
    }, 120);
    try {
      const preOpen = await runVideoPreOpenCheck(book, {
        skipVideoPrecheck: options?.skipVideoPrecheck,
        isTauri: isTauriApp(),
        isMobile: isAndroidRuntime() || isIosRuntime(),
        isStale: () => readerOpenAttempt.current !== attempt,
        hasLocalMediaCopy,
        updateBookMeta,
        replaceBookInState: (updated) => setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b))),
        isMediaPlaybackRestricted: async (pluginId, sourceUrl) => {
          if (import.meta.env.MODE === 'app-store') return false;
          const { tryCheckPluginMediaRestricted } = await import('./lib/native/pluginMediaImport');
          return tryCheckPluginMediaRestricted(pluginId, sourceUrl);
        },
        downloadBookMedia: (target) => downloadBookMedia(target, destination),
        hasMissingVideoSubtitles: async (bookId) => {
          const { hasMissingVideoSubtitles } = await import('./lib/media/prepareVideoTranscript');
          return hasMissingVideoSubtitles(bookId);
        },
        prepareSubtitles: prepareVideoSubtitlesBeforeReading,
        getAllBooks,
        onShowOpening: () => setOpeningBook(true),
        onOpeningStatus: setOpeningStatus,
        showToast,
        translate,
      });
      if (preOpen.action === 'abort') return false;
      if (preOpen.action === 'modal') {
        setPendingYoutubeOpen({
          book: preOpen.book,
          destination,
          needsDownload: preOpen.needsDownload,
        });
        return false;
      }
      book = preOpen.book;

      const totalEstimate = Math.max(book.totalChapters, book.toc.length);
      const targetIndex = Math.min(
        Math.max(0, destination?.chapterIndex ?? book.progress.chapterIndex ?? 0),
        Math.max(0, totalEstimate - 1),
      );
      const cachedFull = getCachedAllChaptersForBook(book.id);
      const useFastSingleChapter = !cachedFull && totalEstimate > 1 && !startsWithOriginalPdf(book, destination);
      const [{ ReaderView: View }, pdfOriginal, loadedChapters, annotations, bookmarks, chat, comicPageBlocks, pageFiles] = await Promise.all([
        loadReaderView(),
        prepareOriginalPdf(book, destination),
        cachedFull
          ? Promise.resolve({ chapters: cachedFull, loadedIndices: undefined as number[] | undefined, fullyLoaded: true })
          : useFastSingleChapter
            ? getBookChapter(book.id, targetIndex).then(async (single) => {
                if (!single) {
                  const full = await getAllChaptersForBook(book.id);
                  return { chapters: full, loadedIndices: undefined, fullyLoaded: true };
                }
                const count = Math.max(totalEstimate, targetIndex + 1);
                const chapters: ChapterData[] = Array.from({ length: count }, (_, idx) => {
                  if (idx === targetIndex) return single;
                  const tocItem = book.toc[idx];
                  return {
                    id: `${book.id}:${idx}`,
                    bookId: book.id,
                    index: idx,
                    title: tocItem?.title ?? `第 ${idx + 1} 章`,
                    level: tocItem?.level ?? 0,
                    charCount: tocItem?.charCount ?? 0,
                    blocks: [],
                  };
                });
                return { chapters, loadedIndices: [targetIndex], fullyLoaded: count <= 1 };
              })
            : getAllChaptersForBook(book.id).then((full) => ({
                chapters: full, loadedIndices: undefined, fullyLoaded: true,
              })),
        getAnnotationsForBook(book.id),
        getBookmarksForBook(book.id),
        getAiChat(book.id),
        COMIC_FORMATS.has(book.format) ? undefined : getComicPageBlocks(book),
        isTauriApp() && !book.localComicArchive
          ? import('./lib/native/bookAssets').then(({ bookPageFiles }) => bookPageFiles(book.id))
          : null,
      ]);
      if (readerOpenAttempt.current !== attempt) return false;
      let chapterResult = loadedChapters;
      // A synced book can arrive as a file with an empty chapter table. Parse
      // the file this device already has before giving up on the text.
      if (!chapterResult.chapters.length) {
        setOpeningBook(true);
        setOpeningStatus(translate("正在解析这本书…"));
        const { parseStoredOriginal } = await import('./lib/storage/parseStoredOriginal');
        const parsed = await parseStoredOriginal(book, (message) => {
          if (readerOpenAttempt.current === attempt) setOpeningStatus(message);
        }).catch((error) => {
          console.warn('Could not parse the stored original', error);
          return undefined;
        });
        if (readerOpenAttempt.current !== attempt) return false;
        if (parsed?.chapters.length) {
          chapterResult = { chapters: parsed.chapters, loadedIndices: undefined, fullyLoaded: true };
          if (parsed.book) {
            const parsedBook = parsed.book;
            setBooks((prev) => prev.map((item) => (item.id === parsedBook.id ? parsedBook : item)));
          }
        }
      }
      if (!chapterResult.chapters.length) {
        showToast(translate("无法加载书籍正文。"));
        return false;
      }
      // Restore missing embedded images for illustrated text books as well as
      // scans. Ordinary ebooks remain readable while their assets download.
      updateBookPageFiles(book.id, pageFiles);
      if (pageFiles?.missing.length) {
        downloadBookFiles(book, Boolean(comicPageBlocks));
        if (comicPageBlocks) return false;
      }
      setReaderParked(false);
      setActiveReader({
        bookId: book.id,
        View,
        initialData: {
          chapters: chapterResult.chapters,
          comicPageBlocks,
          loadedChapterIndices: chapterResult.loadedIndices,
          chaptersFullyLoaded: chapterResult.fullyLoaded,
          annotations,
          bookmarks,
          chat,
          pdfOriginal,
        },
        ...destination,
      });
      return true;
    } catch (error) {
      if (readerOpenAttempt.current === attempt) {
        console.error('Could not load the book for reading', error);
        showToast(translate("无法加载书籍正文。"));
      }
      return false;
    } finally {
      window.clearTimeout(loadingTimer);
      if (readerOpenAttempt.current === attempt) {
        setOpeningStatus(null);
        cancelOpenBook();
      }
    }
  }, [activeReader, canReadPrivate, cancelOpenBook, downloadBookFiles, downloadBookMedia, prepareVideoSubtitlesBeforeReading, showToast, updateBookPageFiles]);
  openBookRef.current = openBook;

  const openAgentDrawer = useCallback(
    (opts?: { prompt?: string; quote?: string; imageDataUrl?: string; bookId?: string; autoSend?: boolean }) => {
      if (!builtinPluginsRef.current.ai) return false;
      const source = opts?.bookId ? booksRef.current.find((book) => book.id === opts.bookId) : undefined;
      if (source?.isPrivate) {
        showToast(translate("私密书籍无法使用 AI 问书。"));
        return false;
      }
      if (opts?.bookId && !source) {
        showToast(translate("未找到书籍"));
        return false;
      }
      if (opts && (opts.prompt || opts.quote || opts.imageDataUrl || opts.bookId)) {
        agentLaunchSeqRef.current += 1;
        setAgentLaunchPayload({
          seq: agentLaunchSeqRef.current,
          ...opts,
        });
      }
      setAgentDrawerOpen(true);
      return true;
    },
    [showToast]
  );

  function openAnnotation(book: BookMeta, annotation: Annotation) {
    openBook(book, {
      chapterIndex: annotation.chapterIndex,
      blockIndex: annotation.blockIndex,
      textOffset: annotation.startOffset,
      translationLanguage: annotation.translationLanguage,
    });
  }

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [conversionSupport, setConversionSupport] = useState<BookConversionSupport>();
  const importSupport = inTauri ? conversionSupport : NO_DESKTOP_BOOK_CONVERSION;
  useEffect(() => {
    if (!inTauri) return;
    let active = true;
    const refresh = () => {
      void readBookConversionSupport().then((support) => {
        if (active) setConversionSupport((current) => (
          current?.desktop === support.desktop &&
          current.calibre === support.calibre &&
          current.word === support.word ? current : support
        ));
      }).catch(() => {});
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [inTauri]);

  const reportSettingsError = useCallback((error: unknown, operation: 'load' | 'save') => {
    console.error(`Could not ${operation} settings`, error);
    if (operation === 'save') showToast(translate("设置保存失败，请重试。"));
  }, [showToast]);
  const [settings, handleUpdateSettings] = usePersistedSettings(
    DEFAULT_READER_SETTINGS, getReaderSettings, saveReaderSettings, reportSettingsError,
  );
  const [savedAiSettings, handleUpdateAiSettings] = usePersistedSettings(
    DEFAULT_AI_SETTINGS, getAiSettings, saveAiSettings, reportSettingsError,
  );
  const aiSettings = useMemo(() => savedAiSettings.embeddingEnabled
    ? { ...savedAiSettings, embeddingEnabled: false }
    : savedAiSettings, [savedAiSettings]);
  const [ttsSettings, handleUpdateTtsSettings] = usePersistedSettings(
    DEFAULT_TTS_SETTINGS, getTtsSettings, saveTtsSettings, reportSettingsError,
  );

  useEffect(() => {
    if (!toast) return;
    const duration = longToast ? Math.min(10_000, 4_200 + Math.max(0, toast.length - 40) * 50) : 2_800;
    const id = window.setTimeout(() => setToast(null), duration);
    return () => window.clearTimeout(id);
  }, [longToast, toast]);

  const paperStage = useRef<HTMLDivElement>(null);
  const workspaceStage = useRef<HTMLDivElement>(null);
  const readerOpen = Boolean(activeReader && !readerParked);
  const isSettingsStage = activeTab === 'profile' && profileSection === 'settings';
  const pageOwnsTopInset = nativeIosBack;
  const externalPlugins = useInstalledExternalPlugins();
  const sourceEntries = useMemo(
    () => (
      import.meta.env.MODE === 'app-store'
        ? {
            navBookPlugins: [],
            externalYoutubePlugin: null,
            extraShelfPlugins: [],
            commandPlugins: [],
          }
        : resolveShelfSourceEntries(externalPlugins)
    ),
    [externalPlugins],
  );
  const [navBookRecords, setNavBookRecords] = useState<ReadonlyMap<string, InstalledPluginInfo>>(() => new Map());
  const [bookPluginQueries, setBookPluginQueries] = useState<Record<string, { query: string; tick: number }>>({});
  const [activeExternalPlugin, setActiveExternalPlugin] = useState<{
    kind: 'media';
    record: InstalledPluginInfo;
    initialQuery?: string;
  } | null>(null);
  useEffect(() => {
    let alive = true;
    const ids = sourceEntries.navBookPlugins.map((plugin) => plugin.id);
    if (ids.length === 0) {
      setNavBookRecords((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    void Promise.all(ids.map((id) => resolveInstalledExternalPluginRecord(id))).then((resolved) => {
      if (!alive) return;
      const next = new Map<string, InstalledPluginInfo>();
      for (const record of resolved) {
        if (record) next.set(record.manifest.id, record);
      }
      setNavBookRecords(next);
    });
    return () => {
      alive = false;
    };
  }, [sourceEntries.navBookPlugins]);
  useEffect(() => {
    const installedIds = new Set(externalPlugins.map((plugin) => plugin.id));
    setActiveExternalPlugin((current) => (
      current && !installedIds.has(current.record.manifest.id) ? null : current
    ));
    if (
      activeFeaturePlugins.hydrated
      && isPluginPageTab(activeTabRef.current)
      && !sourceEntries.navBookPlugins.some((p) => p.id === pluginIdFromTab(activeTabRef.current as `plugin:${string}`))
    ) {
      setActiveTab('shelf');
    }
  }, [activeFeaturePlugins.hydrated, externalPlugins, setActiveTab, sourceEntries.navBookPlugins]);
  const handleOpenExternalPlugin = useCallback(async (plugin: ExternalPluginSummary, initialQuery?: string) => {
    if (plugin.hasBookSearch) {
      if (initialQuery?.trim()) {
        setBookPluginQueries((prev) => ({
          ...prev,
          [plugin.id]: { query: initialQuery.trim(), tick: (prev[plugin.id]?.tick ?? 0) + 1 },
        }));
      }
      setActiveTab(pluginTabId(plugin.id));
      return;
    }
    const record = await resolveInstalledExternalPluginRecord(plugin.id);
    if (!record) return;
    setActiveExternalPlugin({
      kind: 'media',
      record,
      initialQuery,
    });
  }, [setActiveTab]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = settings.appAppearance;
    const accent = resolveAccent(settings.accent, settings.appAppearance);
    if (accent) {
      root.style.setProperty('--plip-accent', accent.accent);
      root.style.setProperty('--plip-accent-hover', accent.hover);
      root.style.setProperty('--plip-accent-soft', accent.soft);
    } else {
      root.style.removeProperty('--plip-accent');
      root.style.removeProperty('--plip-accent-hover');
      root.style.removeProperty('--plip-accent-soft');
    }
    const page = paperStage.current;
    const workspace = workspaceStage.current;
    const rawColor = page
      ? getComputedStyle(page).getPropertyValue('--plip-paper').trim()
      : workspace
        ? getComputedStyle(workspace).backgroundColor.trim()
        : getComputedStyle(root).getPropertyValue('--plip-surface').trim();

    let rgb: [number, number, number] | null = null;
    const hex = rawColor.replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
    const hexMatch = /^#?([0-9a-f]{6})$/i.exec(hex);
    if (hexMatch) {
      const num = parseInt(hexMatch[1], 16);
      rgb = [(num >> 16) & 255, (num >> 8) & 255, num & 255];
    } else {
      const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(rawColor);
      if (rgbMatch) {
        rgb = [
          Math.round(Number(rgbMatch[1])),
          Math.round(Number(rgbMatch[2])),
          Math.round(Number(rgbMatch[3])),
        ];
      } else {
        const srgbMatch = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(rawColor);
        if (srgbMatch) {
          rgb = [
            Math.round(Number(srgbMatch[1]) * 255),
            Math.round(Number(srgbMatch[2]) * 255),
            Math.round(Number(srgbMatch[3]) * 255),
          ];
        }
      }
    }

    const toHex = (value: number) => Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0');
    const barColor = rgb ? `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}` : rawColor;
    const darkBars = page
      ? settings.theme === 'dark'
      : settings.appAppearance === 'dark';

    let metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])');
    if (!metaTheme) {
      document.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.remove());
      metaTheme = document.createElement('meta');
      metaTheme.name = 'theme-color';
      document.head.appendChild(metaTheme);
    }
    metaTheme.content = barColor;

    // Sync native iOS / macOS / Android system bars (status bar text contrast, backdrop, home indicator)
    if (isTauriApp()) {
      import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) =>
          getCurrentWindow().setTheme(settings.appAppearance)
        )
        .catch(() => {});

      if (rgb) {
        const [r, g, b] = rgb;
        const androidBars = (window as Window & {
          __plipAndroidBars?: { syncSystemBars: (r: number, g: number, b: number, isDark: boolean) => void };
        }).__plipAndroidBars;
        androidBars?.syncSystemBars(r, g, b, darkBars);

        import('@tauri-apps/api/core')
          .then(({ invoke }) =>
            invoke('sync_ios_system_bars', { r, g, b, isDark: darkBars })
          )
          .catch(() => {});
      }
    }
  }, [settings.accent, settings.appAppearance, settings.theme, readerOpen, isSettingsStage]);

  const pendingBookUpdate = useRef(Promise.resolve());
  const annotationReadVersion = useRef(0);
  const refreshAnnotations = useCallback(async () => {
    const version = ++annotationReadVersion.current;
    const annotations = await getAllAnnotations();
    if (annotationReadVersion.current === version) setAllAnnotations(annotations);
  }, []);

  const returnToBookshelf = useCallback(() => {
    cancelOpenBook();
    const held = desktopReadingVideoBook();
    if (held && activeReaderRef.current?.bookId === held) {
      armReadingPageHold();
      setReaderParked(true);
      void refreshAnnotations().catch(error => console.error('Could not reload annotations', error));
      return;
    }
    setReaderParked(false);
    setActiveReader(null);
    void refreshAnnotations().catch(error => console.error('Could not reload annotations', error));
  }, [cancelOpenBook, refreshAnnotations]);
  leaveReaderRef.current = returnToBookshelf;
  useEffect(() => {
    setDesktopReaderParked(readerParked);
    return () => setDesktopReaderParked(false);
  }, [readerParked]);

  const [settingsSubpage, setSettingsSubpage] = useState<string | null>(null);
  const closeSettingsSubpageRef = useRef<(() => void) | null>(null);
  const [openCollectionId, setOpenCollectionId] = useState<string | null>(null);
  const closeCollectionRef = useRef<(() => void) | null>(null);
  const activeSettingsSubpage = activeTab === 'profile' && Boolean(settingsSubpage);
  const profileSubpage = READING_STATS_ENABLED && activeTab === 'profile' && profileSection === 'settings';
  const backRoute = activeReader && !readerParked ? `reader:${activeReader.bookId}`
    : activeSettingsSubpage ? `profile-settings:${settingsSubpage}`
      : profileSubpage ? 'profile-settings'
        : activeTab === 'shelf' && openCollectionId ? `collection:${openCollectionId}` : '';
  // Dismiss native iOS/Android launch overlay seamlessly after first hydrated frame.
  useEffect(() => {
    if (libraryStatus === 'loading') return;
    const frame = requestAnimationFrame(() => notifyMobileAppReady());
    return () => cancelAnimationFrame(frame);
  }, [libraryStatus]);

  // iOS status bar tap → smoothly scroll active list/page to top.
  useEffect(() => {
    const onStatusBarTap = () => {
      if (scrollActiveViewToTop()) triggerHaptic('selection');
    };
    window.addEventListener('plip:status-bar-tap', onStatusBarTap);
    return () => window.removeEventListener('plip:status-bar-tap', onStatusBarTap);
  }, []);

  // Book-open Cover Hero reveal when launching a non-video book from shelf card on mobile.
  useLayoutEffect(() => {
    if (!activeReader || readerParked) {
      setHeroOrigin(null);
      return;
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const origin = consumeBookHeroOrigin(activeReader.bookId);
    if (!origin) return;
    setHeroOrigin(origin);
  }, [activeReader?.bookId, readerParked]);

  useLayoutEffect(() => {
    const el = heroOverlayRef.current;
    if (!heroOrigin || !el) return;
    const { rect } = heroOrigin;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const sx = Math.max(0.05, rect.width / Math.max(1, vw));
    const sy = Math.max(0.05, rect.height / Math.max(1, vh));
    const anim = el.animate(
      [
        {
          transform: `translate3d(${rect.left}px, ${rect.top}px, 0) scale(${sx}, ${sy})`,
          borderRadius: '4px',
          opacity: 0.96,
        },
        {
          transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
          borderRadius: '0px',
          opacity: 0,
        },
      ],
      { duration: 260, easing: 'cubic-bezier(0.22, 0.72, 0.28, 1)', fill: 'forwards' },
    );
    let cancelled = false;
    void anim.finished.then(() => { if (!cancelled) setHeroOrigin(null); }, () => { if (!cancelled) setHeroOrigin(null); });
    return () => {
      cancelled = true;
      anim.cancel();
    };
  }, [heroOrigin]);

  useIosBackGesture(backRoute, () => readerViewRef.current?.isLeavingReader() ?? true, () => {
    if (activeReader && !readerParked) {
      if (readerViewRef.current) readerViewRef.current.goBack();
      else returnToBookshelf();
    } else if (activeSettingsSubpage) {
      closeSettingsSubpageRef.current?.();
    } else if (profileSubpage) {
      setActiveTab('profile', 'stats');
    } else if (openCollectionId) {
      closeCollectionRef.current?.();
    }
  }, () => Boolean(importReport || commandPaletteOpen || mindMapTarget || agentDrawerOpen || activeTab !== 'shelf'));

  const handleAndroidBack = useEffectEvent(() => {
    const topDrawer = Array.from(document.querySelectorAll<HTMLElement>('[data-app-drawer]')).at(-1);
    if (topDrawer) {
      topDrawer.dispatchEvent(new Event(DISMISS_DRAWER_EVENT));
      return true;
    }
    if (importReport) {
      setImportReport(null);
      return true;
    }
    if (commandPaletteOpen) {
      setCommandPaletteOpen(false);
      return true;
    }
    if (mindMapTarget) {
      setMindMapTarget(null);
      return true;
    }
    if (agentDrawerOpen) {
      setAgentDrawerOpen(false);
      return true;
    }
    if (activeReader && !readerParked) {
      if (readerViewRef.current) readerViewRef.current.goBack();
      else returnToBookshelf();
      return true;
    }
    if (activeSettingsSubpage) {
      closeSettingsSubpageRef.current?.();
      return true;
    }
    if (profileSubpage) {
      setActiveTab('profile', 'stats');
      return true;
    }
    if (activeTab === 'shelf' && openCollectionId) {
      closeCollectionRef.current?.();
      return true;
    }
    if (activeTab !== 'shelf') {
      setActiveTab('shelf');
      return true;
    }
    return false;
  });

  useEffect(() => {
    if (!nativeAndroid) return;
    const win = window as Window & { __plipHandleAndroidBack?: () => boolean };
    win.__plipHandleAndroidBack = () => handleAndroidBack();
    return () => {
      delete win.__plipHandleAndroidBack;
    };
  }, [nativeAndroid]);

  const refreshLibrary = useCallback(async () => {
    const bookLoad = pendingBookUpdate.current.then(async () => {
      const [loadedBooks, loadedCollections] = await Promise.all([
        getAllBooks(),
        getAllCollections(),
      ]);
      // Phone and Mac used to mint different ids for the same channel, so a
      // video imported on one never showed in the other's collection.
      const shared = planSharedVideoCollections(loadedCollections, loadedBooks);
      let shelfBooks = loadedBooks;
      let shelfCollections = loadedCollections;
      if (shared.save.length || shared.removeIds.length || shared.bookCollections.length) {
        const removed = new Set(shared.removeIds);
        const saved = new Map(shared.save.map((collection) => [collection.id, collection]));
        const membership = new Map(shared.bookCollections.map((patch) => [patch.bookId, patch.collectionIds]));
        shelfCollections = [
          ...shared.save,
          ...loadedCollections.filter((collection) => !removed.has(collection.id) && !saved.has(collection.id)),
        ];
        shelfBooks = loadedBooks.map((book) => {
          const collectionIds = membership.get(book.id);
          return collectionIds ? { ...book, collectionIds } : book;
        });
        for (const collection of shared.save) await saveCollection(collection);
        for (const patch of shared.bookCollections) {
          await updateBookMeta(patch.bookId, { collectionIds: patch.collectionIds });
        }
        for (const id of shared.removeIds) await deleteCollection(id);
      }
      collectionsRef.current = shelfCollections;
      setBooks(shelfBooks);
      setCollections(shelfCollections);
      setLibraryRevision(revision => revision + 1);
      setLibraryStatus('ready');
    });
    pendingBookUpdate.current = bookLoad.catch(() => {});
    await Promise.all([bookLoad, refreshAnnotations()]);
  }, [refreshAnnotations]);

  const openWebPageUrl = useCallback(async (rawUrl: string, force = false, options?: WebParseOptions) => {
    try {
      const currentBook = activeReader && !isEphemeralBookId(activeReader.bookId)
        ? booksRef.current.find((b) => b.id === activeReader.bookId)
        : undefined;

      // Persisted bookshelf web book: re-parse in place instead of replacing with an ephemeral book!
      if (currentBook && currentBook.sourceUrl) {
        const { reparseWebPageForExistingBook } = await import('./lib/web/webPageExtractor');
        const reparsed = await reparseWebPageForExistingBook(currentBook, rawUrl, {
          ...options,
          force,
        });
        if (options?.selectionOnly && !reparsed.extracted.hasSelection) {
          showToast(translate('当前页面没有选中文本，请在原网页中先划选内容'));
          return;
        }
        const saved = await replaceBookChapters(currentBook.id, reparsed.chapters);
        await updateBookMeta(currentBook.id, reparsed.metaPatch);
        await refreshLibrary();
        setBookAssetRevisions((prev) => {
          const next = new Map(prev);
          next.set(currentBook.id, (prev.get(currentBook.id) ?? 0) + 1);
          return next;
        });
        setActiveReader((prev) => {
          if (!prev || prev.bookId !== currentBook.id) return prev;
          return {
            ...prev,
            chapterIndex: 0,
            blockIndex: 0,
            initialData: {
              ...prev.initialData,
              chapters: saved.chapters,
              loadedChapterIndices: saved.chapters.map((_, idx) => idx),
              chaptersFullyLoaded: true,
            },
          };
        });
        showToast(translate('已更新网页内容《{title}》', { title: reparsed.metaPatch.title }));
        return;
      }

      const [{ ReaderView: View }, { book, chapters, extracted }] = await Promise.all([
        loadReaderView(),
        import('./lib/web/webPageExtractor').then(({ fetchWebPageAsReaderBook }) =>
          fetchWebPageAsReaderBook(rawUrl, undefined, force, options),
        ),
      ]);
      if (options?.selectionOnly && !extracted.hasSelection) {
        showToast(translate('当前页面没有选中文本，请在原网页中先划选内容'));
        return;
      }
      setEphemeralBook(book);
      setReaderParked(false);
      setActiveReader({
        bookId: book.id,
        View,
        initialData: {
          chapters,
          chaptersFullyLoaded: true,
          annotations: [],
          bookmarks: [],
          chat: [],
        },
      });
    } catch (error) {
      console.error('Could not fetch webpage for reading', error);
      showToast(translate('读取网页失败，请检查链接或稍后重试'));
    }
  }, [activeReader, refreshLibrary, showToast]);

  const handleSaveSourceAsNewBook = useCallback(async (rawUrl: string, options?: WebParseOptions) => {
    try {
      const { importWebPageAsBook } = await import('./lib/web/webPageExtractor');
      const parsed = await importWebPageAsBook(rawUrl, undefined, options);
      await saveBookWithChapters(parsed.meta, parsed.chapters);
      plipHostEvents.emit('book:imported', {
        bookId: parsed.meta.id,
        title: parsed.meta.title,
        format: parsed.meta.format,
        isPrivate: Boolean(parsed.meta.isPrivate),
      });
      await refreshLibrary();
      showToast(translate('已导入网页《{title}》', { title: parsed.meta.title }));
    } catch (error) {
      console.error('Could not save webpage to bookshelf', error);
      showToast(translate('读取网页失败，请检查链接或稍后重试'));
    }
  }, [refreshLibrary, showToast]);

  const handleAppendSourceChapter = useCallback(async (rawUrl: string, options?: WebParseOptions) => {
    if (!activeReader || isEphemeralBookId(activeReader.bookId)) return;
    const currentBook = booksRef.current.find((b) => b.id === activeReader.bookId);
    if (!currentBook) return;
    try {
      const [existingChapters, { appendWebPageAsNextChapter }] = await Promise.all([
        getAllChaptersForBook(currentBook.id),
        import('./lib/web/webPageExtractor'),
      ]);
      const appended = await appendWebPageAsNextChapter(currentBook, existingChapters, rawUrl, options);
      const saved = await replaceBookChapters(currentBook.id, appended.chapters);
      await refreshLibrary();
      setBookAssetRevisions((prev) => {
        const next = new Map(prev);
        next.set(currentBook.id, (prev.get(currentBook.id) ?? 0) + 1);
        return next;
      });
      setActiveReader((prev) => {
        if (!prev || prev.bookId !== currentBook.id) return prev;
        return {
          ...prev,
          chapterIndex: appended.addedChapterIndex,
          blockIndex: 0,
          initialData: {
            ...prev.initialData,
            chapters: saved.chapters,
            loadedChapterIndices: saved.chapters.map((_, idx) => idx),
            chaptersFullyLoaded: true,
          },
        };
      });
      showToast(translate('已追加新章节《{title}》', { title: appended.addedTitle }));
    } catch (error) {
      console.error('Could not append webpage chapter', error);
      showToast(translate('读取网页失败，请检查链接或稍后重试'));
    }
  }, [activeReader, refreshLibrary, showToast]);

  const updatePendingImport = useCallback((id: string, patch: Partial<PendingBookImport>) => {
    setPendingImports(previous => previous.map(entry => entry.id === id ? { ...entry, ...patch } : entry));
  }, []);

  const removePendingImports = useCallback((ids: readonly string[]) => {
    const removed = new Set(ids);
    setPendingImports(previous => previous.filter(entry => !removed.has(entry.id)));
  }, []);

  // A video that carries no captions at all has to be downloaded and
  // recognised on the device. That takes a while, so it runs on the shelf
  // with a progress bar instead of waiting inside the reader.
  const prepareTranscript = useCallback(async (importId: string, videoId: string, bookId: string, bookTitle = '') => {
    // Phones delegate the recogniser to the desktop by definition: the
    // phone build ships no downloader and no ASR model.
    if (shouldDelegateYoutubeTranscript()) {
      if (!videoId) {
        updatePendingImport(importId, {
          working: false,
          progress: null,
          status: translate('该视频暂无字幕，请在桌面端生成或导入字幕后阅读'),
        });
        return;
      }
      try {
        await enqueueDesktopYoutubeTranscriptJob({ bookId, bookTitle, videoId });
        updatePendingImport(importId, {
          working: false,
          progress: null,
          status: translate('已交给桌面端，同步后将自动生成字幕'),
        });
      } catch {
        updatePendingImport(importId, {
          working: false,
          progress: null,
          status: translate('当前平台不支持下载 YouTube 视频，请改用字幕导入。'),
        });
      }
      return;
    }
    const { prepareVideoTranscript } = await import('./lib/media/prepareVideoTranscript');
    try {
      updatePendingImport(importId, { working: true, progress: 0, status: translate('正在准备字幕…') });
      const result = await prepareVideoTranscript({
        bookId,
        videoId: videoId || undefined,
        onProgress: (status, percent) => {
          updatePendingImport(importId, {
            status,
            ...(percent === null ? { progress: null } : { progress: Math.round(percent) }),
          });
        },
      });
      if (result.cueCount) {
        updatePendingImport(importId, { working: false, progress: 100, status: translate('字幕已生成') });
        await refreshLibrary();
      } else {
        updatePendingImport(importId, { working: false, progress: null, status: translate('这个视频没有字幕') });
      }
    } catch (error) {
      console.warn('The local transcription did not finish', error);
      // The mobile build cannot recognise speech at all: the reason it
      // gives says so, and that is more use to the reader than the
      // generic failure message of the desktop build.
      const reason = error instanceof Error ? error.message : '';
      updatePendingImport(importId, {
        working: false,
        progress: null,
        status: (isAndroidRuntime() || isIosRuntime()) && reason
          ? localizeNativeError(reason)
          : translate('字幕生成失败，可在阅读页重试'),
      });
    }
  }, [refreshLibrary, updatePendingImport]);

  const parsePendingFile = useCallback(async (id: string, file: File) => {
    updatePendingImport(id, { progress: null, status: translate("正在导入…") });
    // Let the shelf paint the cover before invoking a parser that may do synchronous work.
    await new Promise<void>(resolve => window.setTimeout(resolve, 0));
    const { parseBookFile } = await import('./lib/parsers');
    return parseBookFile(file, (status, fraction) => {
      updatePendingImport(id, {
        status,
        ...(fraction !== undefined && Number.isFinite(fraction)
          ? { progress: Math.round(Math.max(0, Math.min(1, fraction)) * BOOK_PARSED_PROGRESS) }
          : {}),
      });
    });
  }, [updatePendingImport]);

  const savePendingBook = useCallback(async (id: string, parsed: ParsedBookResult, file?: File, inboxId?: string) => {
    const { meta, chapters } = parsed;
    const status = translate("正在保存…");
    updatePendingImport(id, { cover: meta, bookId: meta.id, progress: BOOK_PARSED_PROGRESS, status });
    // Publish the shelf entry after all chapters and any original file are saved.
    await saveBookWithChapters(meta, chapters, file, fraction => {
      const progress = Math.min(99, Math.round(BOOK_PARSED_PROGRESS + (100 - BOOK_PARSED_PROGRESS) * fraction));
      updatePendingImport(id, { progress });
    }, inboxId);
    const publish = pendingBookUpdate.current.then(() => {
      setBooks(previous => [meta, ...previous.filter(book => book.id !== meta.id)]);
      setLibraryRevision(revision => revision + 1);
      setLibraryStatus('ready');
      updatePendingImport(id, { saved: true, progress: 100 });
    });
    pendingBookUpdate.current = publish.catch(() => {});
    await publish;
    plipHostEvents.emit('book:imported', {
      bookId: meta.id,
      title: meta.title,
      format: meta.format,
      isPrivate: Boolean(meta.isPrivate),
    });
  }, [updatePendingImport]);

  const handleCloudLibraryChanged = useCallback(async () => {
    await refreshLibrary();
    // A normal library sync can also install previously missing images.
    // Refresh just the books that were waiting for those files.
    if (missingBookAssets.current.size) {
      const { bookPageFiles } = await import('./lib/native/bookAssets');
      await Promise.all([...missingBookAssets.current.keys()].map(async bookId => {
        updateBookPageFiles(bookId, await bookPageFiles(bookId));
      }));
    }
    window.dispatchEvent(new Event('plip:library-synced'));
  }, [refreshLibrary, updateBookPageFiles]);

  const loadLibrary = useCallback(() => {
    setLibraryStatus('loading');
    void refreshLibrary().catch(() => {
      setLibraryStatus((status) => status === 'ready' ? status : 'error');
    });
  }, [refreshLibrary]);

  useEffect(loadLibrary, [loadLibrary]);

  const handleUpdateBook = useCallback((bookId: string, update: BookMetaUpdate) => {
    if (isEphemeralBookId(bookId)) {
      setEphemeralBook((prev) => {
        if (!prev || prev.id !== bookId) return prev;
        return {
          ...prev,
          ...update,
          progress: update.progress
            ? {
                ...prev.progress,
                ...update.progress,
                pageIndex:
                  update.progress.pageIndex === null
                    ? undefined
                    : (update.progress.pageIndex ?? prev.progress.pageIndex),
              }
            : prev.progress,
          coverDataUrl:
            update.coverDataUrl === null
              ? undefined
              : (update.coverDataUrl ?? prev.coverDataUrl),
        };
      });
      return;
    }
    pendingBookUpdate.current = pendingBookUpdate.current.then(async () => {
      const updated = await updateBookMeta(bookId, update);
      if (updated) setBooks(prev => prev.map(book => book.id === bookId ? updated : book));
    }).catch(error => console.error('Could not update the book', error));
  }, []);

  const handleDeleteCollection = useCallback((collectionId: string) => {
    updateCollections(previous => previous.filter(collection => collection.id !== collectionId));
    setBooks(previous => previous.map(book => (
      (book.collectionIds ?? []).includes(collectionId)
        ? { ...book, collectionIds: (book.collectionIds ?? []).filter(id => id !== collectionId) }
        : book
    )));
    void deleteCollection(collectionId).catch(error => console.error('Could not delete the collection', error));
  }, [updateCollections]);

  const handleToggleBookInCollection = useCallback((bookId: string, collectionId: string, member: boolean) => {
    const currentIds = booksRef.current.find(book => book.id === bookId)?.collectionIds ?? [];
    const targetIds = member
      ? Array.from(new Set([...currentIds, collectionId]))
      : currentIds.filter(id => id !== collectionId);
    setBooks(previous => previous.map(book => {
      if (book.id !== bookId) return book;
      const ids = book.collectionIds ?? [];
      const nextIds = member
        ? Array.from(new Set([...ids, collectionId]))
        : ids.filter(id => id !== collectionId);
      return { ...book, collectionIds: nextIds };
    }));
    void updateBookMeta(bookId, {
      collectionIds: targetIds,
    }).catch(error => console.error('Could not update the collection membership', error));
  }, []);

  const handleAudioBookProgress = useCallback(
    (targetBook: BookMeta, chapterIdx: number, blockIdx: number) => {
      if (activeReader?.bookId === targetBook.id) return;
      const total = Math.max(1, targetBook.totalChars);
      let before = 0;
      for (let i = 0; i < chapterIdx && i < targetBook.toc.length; i++) {
        before += targetBook.toc[i].charCount;
      }
      const percent = Math.min(100, Math.max(0, (before / total) * 100));
      handleUpdateBook(targetBook.id, {
        lastReadAt: Date.now(),
        minimumProgressPercent: percent,
        progress: {
          chapterIndex: chapterIdx,
          blockIndex: blockIdx,
        },
      });
    },
    [activeReader?.bookId, handleUpdateBook]
  );

  useEffect(() => {
    let active = true;
    void migrateLegacyDailyStats()
      .then(() => getDailyStats(readingStatsKey))
      .then(days => {
        if (active) setReadingStats({ key: readingStatsKey, days });
      })
      .catch((error) => console.error('Could not load reading statistics', error));
    return () => { active = false; };
  }, [readingStatsKey]);

  const recordReadingTime = useCallback((seconds: number) => {
    void addTodayReadingSeconds(readingStatsKey, seconds).then(days => {
      setReadingStats(current => current?.key === readingStatsKey ? { key: readingStatsKey, days } : current);
    }).catch((error) => console.error('Could not update reading statistics', error));
  }, [readingStatsKey]);

  const recordListeningTime = useCallback((bookId: string, seconds: number) => {
    recordReadingTime(seconds);
    handleUpdateBook(bookId, { readingSecondsDelta: seconds });
  }, [handleUpdateBook, recordReadingTime]);

  const audiobook = useAudiobook({
    ttsSettings,
    onUpdateTtsSettings: handleUpdateTtsSettings,
    onUpdateBookProgress: handleAudioBookProgress,
    onListeningActivity: recordListeningTime,
    onToast: showToast,
  });
  const listeningBookId = audiobook.book?.id;
  const { openBookForListening, stop: stopListening } = audiobook;
  // The library is synced on its own when the app starts and when it comes
  // back to the front. That waits until the app is idle, so a book that is
  // being read is never rewritten underneath the reader.
  const canAutoSync = Boolean(
    !activeReader && !openingBook && !importing && !pendingImports.length &&
    audiobook.status !== 'playing' && audiobook.status !== 'loading'
  );
  const cloudSync = useCloudLibrarySync(
    handleCloudLibraryChanged,
    canAutoSync,
  );
  syncLibraryRef.current = () => cloudSync.sync(true, false);
  useDesktopComputeWorker({
    books,
    cloudConnected: Boolean(cloudSync.connected),
    onRefreshLibrary: refreshLibrary,
    onSyncNow: () => cloudSync.sync(true, false),
    onToast: showToast,
  });
  // Jobs dispatched from this device announce their outcome through the
  // shared toast, whether the desktop answers via the live bus or a later
  // cloud sync.
  useDesktopTaskAnnouncer({
    cloudConnected: Boolean(cloudSync.connected),
    onToast: showToast,
  });
  const macUpdate = useMacUpdate(() =>
    !activeReader && !openingBook && !importBusy.current && !nativePickerPending.current &&
    !pendingImports.length && !importReport && !cloudSync.pending && !isOfflineModelDownloading() &&
    activeTab !== 'agent' && !agentDrawerOpen && !isDraggingFile &&
    audiobook.status !== 'playing' && audiobook.status !== 'loading'
  );
  const androidUpdate = useAndroidUpdate(showToast);
  const pwa = usePwa();

  useEffect(() => {
    if (pwa.isStandalone) {
      document.documentElement.dataset.pwaStandalone = '';
    } else {
      delete document.documentElement.dataset.pwaStandalone;
    }
    return () => {
      delete document.documentElement.dataset.pwaStandalone;
    };
  }, [pwa.isStandalone]);

  function lockPrivateShelf() {
    const attempting = privateAuthAttempt.current !== null;
    privateAuthAttempt.current = null;
    setPrivateAuthPending(false);
    setPrivateShelfOpen(false);
    if (!nativeApple || (!privateUnlocked && !attempting)) return;
    cancelOpenBook(books.filter(book => book.isPrivate).map(book => book.id));
    setPrivateUnlocked(false);
    setPrivateLockRevision((revision) => revision + 1);
    setMindMapTarget((target) => target?.book.isPrivate ? null : target);
    const closingPrivateReader = Boolean(
      activeReaderRef.current && books.find((book) => book.id === activeReaderRef.current?.bookId)?.isPrivate
    );
    if (closingPrivateReader) setReaderParked(false);
    setActiveReader((reader) => books.find((book) => book.id === reader?.bookId)?.isPrivate ? null : reader);
    if (detachedVideo()?.privateBook) stopDetachedVideo();
    if (audiobook.book?.isPrivate) audiobook.stop();
    void invoke('ios_lock_private_shelf').catch(() => {});
  }

  const relockPrivateShelf = useEffectEvent(() => flushSync(lockPrivateShelf));
  useEffect(() => {
    if (!nativeApple) return;
    const onLock = () => relockPrivateShelf();
    window.addEventListener('plip:lock-private-shelf', onLock);
    return () => window.removeEventListener('plip:lock-private-shelf', onLock);
  }, [nativeApple]);

  const leavePrivateShelf = useEffectEvent(() => lockPrivateShelf());
  useLayoutEffect(() => {
    if (activeTab !== 'shelf') leavePrivateShelf();
  }, [activeTab]);

  async function togglePrivateShelf() {
    if (privateShelfOpen) {
      lockPrivateShelf();
      return;
    }
    if (!nativeApple) {
      setPrivateShelfOpen(true);
      return;
    }
    if (privateAuthAttempt.current) return;
    const attempt = Symbol();
    privateAuthAttempt.current = attempt;
    setPrivateAuthPending(true);
    const result = await invoke<string>('ios_unlock_private_shelf', {
      reason: translate("验证身份以打开私密书架。"),
    }).catch(() => 'failed');
    if (privateAuthAttempt.current !== attempt) return;
    privateAuthAttempt.current = null;
    setPrivateAuthPending(false);
    if (result === 'unlocked') {
      setPrivateUnlocked(true);
      setPrivateShelfOpen(true);
    } else if (result === 'unavailable') {
      showToast(translate("请先在系统设置中启用设备密码，再解锁私密书架。"));
    } else if (result !== 'cancelled') {
      showToast(translate("未能解锁私密书架，请重试。"));
    }
  }

  async function startAgentListening(book: BookMeta, chapterIndex?: number) {
    if (!(await openBook(book, { chapterIndex: chapterIndex ?? book.progress.chapterIndex }))) {
      return { error: translate("无法加载书籍正文。") };
    }
    return audiobook.openBookForListening(book, { chapterIndex, autoPlay: true });
  }

  /** Read same-stem subtitle files (.srt/.vtt/.ass) staged alongside media imports. */
  const readPairedSubtitles = async (
    mediaName: string,
    sources: (File | NativeBookSource)[],
  ): Promise<{ name: string; content: string }[]> => {
    const { subtitleMatchesMedia, subtitleFormatOf } = await import('./lib/parsers/subtitleParser');
    const results: { name: string; content: string }[] = [];
    for (const candidate of sources) {
      if (!subtitleFormatOf(candidate.name) || !subtitleMatchesMedia(mediaName, candidate.name)) continue;
      const content = candidate instanceof File
        ? await candidate.text()
        : await (await candidate.read()).text();
      results.push({ name: candidate.name, content });
    }
    return results;
  };

  const handleImportFiles = useCallback(
    async (sources: (File | NativeBookSource)[]) => {
      if (!sources.length) return;
      if (importBusy.current) {
        showToast(translate('请等待当前导入完成。'));
        return;
      }

      importBusy.current = true;
      setImporting(true);
      const entries = sources.map(source => pendingBookImport(source.name));
      setPendingImports(previous => [...entries, ...previous]);
      let imported = 0;
      let bookToOpen: BookMeta | undefined;
      const failures: ImportFailure[] = [];

      try {
        const support = importSupport ?? await readBookConversionSupport().catch(() => undefined);
        for (const [index, source] of sources.entries()) {
          const name = source.name;
          const { id } = entries[index];
          updatePendingImport(id, { progress: null, status: translate("正在导入…") });
          try {
            const issue = bookImportProblem(name, support);
            if (issue) throw new Error(issue);
            const nativeSource = source instanceof File ? undefined : source;
            let archive: ParsedBookResult | undefined;
            const importKind = bookFileType(name)?.format;
            if (nativeSource && importKind === 'cbz') {
              updatePendingImport(id, { status: translate('正在导入漫画…') });
              archive = await importNativeComic(nativeSource);
            } else if (importKind === 'video' || importKind === 'audio') {
              updatePendingImport(id, { status: translate('正在导入文件…') });
              const bookId = createBookId(name, source instanceof File ? source.size : 0);
              const stored = await importNativeMedia(nativeSource ?? { name }, bookId);
              const file = source instanceof File ? source : await source.read();
              const { mediaBook, probeMediaMetadata } = await import('./lib/parsers/mediaParser');
              const probe = stored
                ? { duration: 0, hasVideo: stored.hasVideo }
                : await probeMediaMetadata(file);
              const subtitles = await readPairedSubtitles(file.name, sources);
              const parsed: ParsedBookResult = await mediaBook(file, subtitles, probe, bookId);
              if (nativeSource) {
                try {
                  await savePendingBook(id, parsed, undefined, nativeSource.importInboxId);
                } catch (error) {
                  await discardMediaArchive(parsed.meta.id).catch(() => {});
                  throw error;
                }
              } else {
                await storeWebMediaFile(parsed.meta.id, file);
                await savePendingBook(id, parsed, undefined);
              }
              if (nativeSource?.openAfterImport) bookToOpen ??= parsed.meta;
              imported++;
              continue;
            }
            let parsed: ParsedBookResult;
            if (archive) {
              parsed = archive;
              try {
                await savePendingBook(id, archive, undefined, nativeSource?.importInboxId);
              } catch (error) {
                await discardComicArchive(archive.meta.id).catch(() => {});
                throw error;
              }
            } else {
              const file = source instanceof File ? source : await source.read();
              parsed = await parsePendingFile(id, file);
              await savePendingBook(id, parsed, file, nativeSource?.importInboxId);
            }
            if (nativeSource?.openAfterImport) bookToOpen ??= parsed.meta;
            imported++;
          } catch (err) {
            failures.push({ name, reason: localizeNativeError(err) });
            removePendingImports([id]);
          }
        }
        if (imported) await refreshLibrary();
        if (bookToOpen) await openBook(bookToOpen);
      } catch (error) {
        showToast(localizeNativeError(error));
      } finally {
        if (failures.length) setImportReport({ imported, failures });
        importBusy.current = false;
        setImporting(false);
        removePendingImports(entries.map(entry => entry.id));
      }
    },
    [importSupport, openBook, parsePendingFile, refreshLibrary, removePendingImports, savePendingBook, showToast, updatePendingImport]
  );

  const drainDocumentImport = useEffectEvent(async () => {
    const drain = documentImportDrain.current;
    if (drain.active) {
      drain.requested = true;
      return;
    }
    if (importBusy.current || nativePickerPending.current || importReport) return;
    drain.active = true;
    try {
      const files = await readDocumentImportInbox();
      // A file picker can finish while the inbox is being read.
      if (importBusy.current || nativePickerPending.current || !files.length) return;
      const pending = files.filter(file => !file.imported && !drain.processed.has(file.id));
      if (pending.length) {
        await handleImportFiles(pending);
        pending.forEach(file => drain.processed.add(file.id));
      }
      await finishDocumentImportInbox(files.map(file => file.id));
      files.forEach(file => drain.processed.delete(file.id));
    } catch (error) {
      showToast(localizeNativeError(error));
    } finally {
      drain.active = false;
      if (drain.requested) {
        drain.requested = false;
        setDocumentImportRevision(revision => revision + 1);
      }
    }
  });

  useEffect(() => {
    if (nativeDocumentImport && !importing && !importReport) void drainDocumentImport();
  }, [nativeDocumentImport, importing, importReport, documentImportRevision]);

  useEffect(() => {
    if (!nativeDocumentImport) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const reloadInbox = () => setDocumentImportRevision(revision => revision + 1);
    const reloadWhenVisible = () => {
      if (document.visibilityState === 'visible') reloadInbox();
    };
    const handleNativeEvent = (event: Event) => {
      if (disposed) return;
      const failed = Boolean((event as CustomEvent<{ failed?: boolean }>).detail?.failed);
      if (failed) showToast(translate("无法读取所选文件。"));
      else reloadInbox();
    };
    void subscribeDocumentImportInbox(failed => {
      if (disposed) return;
      if (failed) showToast(translate("无法读取所选文件。"));
      else reloadInbox();
    }).then(cleanup => {
      if (disposed) cleanup();
      else {
        unlisten = cleanup;
        reloadInbox();
      }
    }).catch(() => { /* The inbox is also checked on launch and when returning to the app. */ });
    window.addEventListener('plip:document-import', handleNativeEvent);
    window.addEventListener('focus', reloadInbox);
    window.addEventListener('pageshow', reloadInbox);
    document.addEventListener('visibilitychange', reloadWhenVisible);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('plip:document-import', handleNativeEvent);
      window.removeEventListener('focus', reloadInbox);
      window.removeEventListener('pageshow', reloadInbox);
      document.removeEventListener('visibilitychange', reloadWhenVisible);
    };
  }, [nativeDocumentImport, showToast]);

  // Forward Android `onTrimMemory` notifications to Rust and proactively shed idle native caches
  // shortly after a mobile app moves to the background (before iOS Jetsam / Android LMK triggers).
  useEffect(() => {
    if (!inTauri) return;
    let backgroundReleaseTimer: number | null = null;
    const cancelBackgroundRelease = () => {
      if (backgroundReleaseTimer != null) {
        window.clearTimeout(backgroundReleaseTimer);
        backgroundReleaseTimer = null;
      }
    };
    const onMemoryPressure = () => {
      cancelBackgroundRelease();
      void invoke('release_memory_under_pressure').catch(() => {});
    };
    const onVisibilityChange = () => {
      if (!isIosRuntime() && !isAndroidRuntime()) return;
      if (document.visibilityState === 'hidden') {
        cancelBackgroundRelease();
        backgroundReleaseTimer = window.setTimeout(() => {
          backgroundReleaseTimer = null;
          if (document.visibilityState === 'hidden') {
            void invoke('release_memory_under_pressure').catch(() => {});
          }
        }, 2500);
      } else {
        cancelBackgroundRelease();
      }
    };
    window.addEventListener('plip:memory-pressure', onMemoryPressure);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelBackgroundRelease();
      window.removeEventListener('plip:memory-pressure', onMemoryPressure);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [inTauri]);

  const shelfMediaSourceHost = useMemo<ShelfMediaSourceHost>(
    () => createYoutubeMediaSourceHost({
      getCollections: () => collectionsRef.current,
      updateCollections,
      saveCollection,
      createPendingImport: (name) => pendingBookImport(name, undefined, undefined),
      addPendingImport: (entry) => setPendingImports((previous) => [entry, ...previous]),
      updatePendingImport,
      removePendingImports,
      savePendingBook,
      prepareTranscript,
      refreshLibrary,
      translate,
      pluginBridge: import.meta.env.MODE === 'app-store'
        ? undefined
        : {
            refreshCollection: async (collection) => {
              const { tryRefreshPluginCollection } = await import('./lib/native/pluginMediaImport');
              return tryRefreshPluginCollection(collection);
            },
            importCollectionItem: async (collection, itemId, itemUrl, options) => {
              const { tryImportPluginCollectionItem } = await import('./lib/native/pluginMediaImport');
              return tryImportPluginCollectionItem(collection, itemId, itemUrl, options);
            },
          },
    }),
    [
      prepareTranscript,
      refreshLibrary,
      removePendingImports,
      savePendingBook,
      updateCollections,
      updatePendingImport,
    ],
  );

  const handleImportWebUrl = useCallback(
    async (rawUrl: string, openAfterImport = false): Promise<BookMeta | undefined> => {
      const trimmed = rawUrl.trim();
      const entry = pendingBookImport(trimmed);
      setPendingImports(previous => [entry, ...previous]);
      updatePendingImport(entry.id, { progress: null, status: translate('正在读取网页内容…') });
      try {
        if (isTauriApp() && import.meta.env.MODE !== 'app-store') {
          const { tryImportPluginMediaUrl } = await import('./lib/native/pluginMediaImport');
          const outcome = await tryImportPluginMediaUrl(trimmed, {
            onStatus: (status) => updatePendingImport(entry.id, { status }),
          });
          if (outcome.matched) {
            if (outcome.kind === 'book') {
              await savePendingBook(entry.id, outcome.parsed);
              if (
                outcome.cuesCount === 0
                && (outcome.parsed.meta.youtubeVideoId || outcome.parsed.meta.mediaPluginId)
              ) {
                await prepareTranscript(
                  entry.id,
                  outcome.parsed.meta.youtubeVideoId ?? '',
                  outcome.parsed.meta.id,
                  outcome.parsed.meta.title,
                );
              }
              await refreshLibrary();
              showToast(translate('已导入媒体《{title}》', { title: outcome.parsed.meta.title }));
              if (openAfterImport) {
                await openBook(outcome.parsed.meta);
              }
              return outcome.parsed.meta;
            }

            const mappedItems = outcome.collection.items.map((item) => ({
              videoId: item.externalId,
              title: item.title,
              thumbnail: item.thumbnail,
              durationSeconds: item.durationSeconds,
              url: item.url,
            }));
            if (outcome.pluginId === YOUTUBE_SOURCE_PLUGIN_ID) {
              const kind = outcome.collection.kind === 'channel' ? 'channel' as const : 'playlist' as const;
              const collection = upsertYoutubePluginCollection(collectionsRef.current, {
                externalId: outcome.collection.externalId,
                kind,
                title: outcome.collection.title,
                author: outcome.collection.author,
                cover: outcome.coverDataUrl ?? outcome.collection.coverUrl,
                sourceUrl: outcome.sourceUrl,
                items: mappedItems,
              });
              const existed = collectionsRef.current.some((item) => item.id === collection.id);
              updateCollections((previous) =>
                existed
                  ? previous.map((item) => (item.id === collection.id ? collection : item))
                  : [collection, ...previous],
              );
              try {
                await saveCollection(collection);
              } catch (error) {
                if (!existed) {
                  updateCollections((previous) => previous.filter((item) => item.id !== collection.id));
                }
                throw error;
              }
            } else {
              const { canonicalPluginCollectionId } = await import('./core/plugins/mediaBookBuilder');
              const now = Date.now();
              const canonicalId = canonicalPluginCollectionId(outcome.pluginId, outcome.collection.externalId);
              const existing = collectionsRef.current.find((item) => item.id === canonicalId);
              const collection: CollectionMeta = {
                ...(existing ?? { addedAt: now }),
                id: canonicalId,
                title: outcome.collection.title || existing?.title || outcome.collection.externalId,
                source: 'plugin',
                sourcePluginId: outcome.pluginId,
                sourceUrl: outcome.sourceUrl,
                author: outcome.collection.author || existing?.author || undefined,
                cover: outcome.coverDataUrl ?? outcome.collection.coverUrl ?? existing?.cover ?? undefined,
                itemCount: outcome.collection.items.length,
                pendingItems: collectionPendingItems(mappedItems),
                updatedAt: now,
              };
              updateCollections(previous =>
                existing
                  ? previous.map((item) => (item.id === canonicalId ? collection : item))
                  : [collection, ...previous],
              );
              try {
                await saveCollection(collection);
              } catch (error) {
                if (!existing) {
                  updateCollections(previous => previous.filter((item) => item.id !== collection.id));
                }
                throw error;
              }
            }
            showToast(translate('已导入合集《{title}》', { title: outcome.collection.title }));
            return undefined;
          }
        }

        if (isTauriApp() && isYoutubeUrl(trimmed)) {
          throw new Error(
            import.meta.env.MODE === 'app-store'
              ? translate('暂不支持直接导入该链接，请改用本地视频或字幕文件。')
              : translate('缺少对应插件，请先在设置中安装对应的媒体源插件。'),
          );
        }

        const { importWebPageAsBook } = await import('./lib/web/webPageExtractor');
        const parsed = await importWebPageAsBook(trimmed);
        await savePendingBook(entry.id, parsed);
        await refreshLibrary();
        showToast(translate('已导入网页《{title}》', { title: parsed.meta.title }));
        if (openAfterImport) {
          await openBook(parsed.meta);
        }
        return parsed.meta;
      } finally {
        removePendingImports([entry.id]);
      }
    },
    [
      openBook,
      prepareTranscript,
      refreshLibrary,
      removePendingImports,
      savePendingBook,
      showToast,
      updateCollections,
      updatePendingImport,
    ],
  );

  const handleOpenMindMapFromShelf = useCallback(
    async (book: BookMeta) => {
      const chs = await getAllChaptersForBook(book.id);
      if (chs.length === 0) {
        showToast(translate("该书暂无章节可生成思维导图"));
        return;
      }
      setMindMapTarget({ book, chapters: chs });
    },
    [showToast]
  );

  const handleTriggerImport = useCallback(async () => {
    if (importReport || nativePickerPending.current) return;
    if (importBusy.current) {
      showToast(translate('请等待当前导入完成。'));
      return;
    }
    // Android's WebView file chooser turns content URIs into File objects.
    if (inTauri && !/\bAndroid\b/i.test(navigator.userAgent)) {
      nativePickerPending.current = true;
      try {
        const sources = await pickNativeBookSources(undefined, true, nativeIosBack);
        if (importBusy.current) return;
        await handleImportFiles(sources);
        const staged = sources.flatMap(source => source.importInboxId ? [source.importInboxId] : []);
        if (staged.length) {
          const processed = documentImportDrain.current.processed;
          staged.forEach(id => processed.add(id));
          await finishDocumentImportInbox(staged);
          staged.forEach(id => processed.delete(id));
        }
      } catch (error) {
        showToast(localizeNativeError(error));
      } finally {
        nativePickerPending.current = false;
        if (nativeApple) setDocumentImportRevision(revision => revision + 1);
      }
      return;
    }
    fileInputRef.current?.click();
  }, [handleImportFiles, importReport, inTauri, nativeApple, nativeIosBack, showToast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        handleTriggerImport();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+' || e.key === '-')) {
        e.preventDefault();
        const step = e.key === '-' ? -1 : 1;
        const { fontSize } = handleUpdateSettings(current => ({
          fontSize: Math.max(12, Math.min(36, current.fontSize + step)),
        }));
        showToast(translate("字号：{fontSize}px", { fontSize }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleTriggerImport, handleUpdateSettings, showToast]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let active = true;
    subscribeNativeDragDrop(
      (paths) => {
        if (active) void handleImportFiles(nativeBookSources(paths));
      },
      (hovering) => { if (active) setIsDraggingFile(hovering); }
    ).then((fn) => {
      if (active) unlisten = fn;
      else fn?.();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [handleImportFiles]);

  useEffect(() => {
    if (inTauri || libraryStatus !== 'ready' || importing) return;
    return subscribePwaLaunchFiles((files) => {
      if (files.length > 0) {
        void handleImportFiles(files);
      }
    });
  }, [handleImportFiles, importing, inTauri, libraryStatus]);

  const dropLocalBooks = useCallback(
    async (ids: string[]) => {
      if (!ids.length) return;
      cancelOpenBook(ids);
      try {
        for (const id of ids) {
          if (listeningBookId === id) stopListening();
          wholeBookTranslationManager.cancelBook(id);
          await clearDesktopComputeJobsForBook(id);
          await deleteBook(id);
        }
      } finally {
        if (activeReader && ids.includes(activeReader.bookId)) {
          setReaderParked(false);
          setActiveReader(null);
        }
        await refreshLibrary();
      }
    },
    [activeReader, listeningBookId, stopListening, cancelOpenBook, refreshLibrary]
  );

  const handleDeleteBooks = useCallback(
    async (ids: string[]) => {
      await dropLocalBooks(ids);
      showToast(translate("已从书架移除 {length} 本书", { length: ids.length }));
      const shared = ids.filter((id) => !books.some((book) => book.id === id && book.isPrivate));
      const privateDeleted = ids.filter((id) => books.some((book) => book.id === id && book.isPrivate));
      if (shared.length > 0) {
        plipHostEvents.emit('book:deleted', { bookIds: shared, isPrivate: false });
      }
      if (privateDeleted.length > 0) {
        plipHostEvents.emit('book:deleted', { bookIds: privateDeleted, isPrivate: true });
      }
      // The ids travel on their own. The per-book sidecar sync still runs, but the
      // other device does not have to wait for it to take the book off the shelf.
      window.dispatchEvent(new CustomEvent('plip:request-cloud-sync', {
        detail: { removedBookIds: shared },
      }));
    },
    [books, dropLocalBooks, showToast]
  );

  useEffect(() => {
    const onPeerRemoved = (ev: Event) => {
      const ids = ((ev as CustomEvent<{ bookIds?: string[] }>).detail?.bookIds ?? [])
        .filter((id) => !books.some((book) => book.id === id && book.isPrivate));
      void dropLocalBooks(ids).catch(() => {});
    };
    window.addEventListener('plip:peer-books-removed', onPeerRemoved);
    return () => window.removeEventListener('plip:peer-books-removed', onPeerRemoved);
  }, [books, dropLocalBooks]);

  const handleImportCloudBook = useCallback(async (
    source: File | NativeBookSource,
    meta?: { title?: string; author?: string; coverDataUrl?: string },
  ) => {
    if (importBusy.current) throw new Error(translate('请等待当前导入完成。'));
    importBusy.current = true;
    setImporting(true);
    const entry = pendingBookImport(source.name, meta?.title, meta?.author);
    setPendingImports(previous => [entry, ...previous]);
    try {
      const nativeSource = source instanceof File ? undefined : source;
      const importKind = bookFileType(source.name)?.format;
      let archive: ParsedBookResult | undefined;
      if (nativeSource && importKind === 'cbz') {
        updatePendingImport(entry.id, { status: translate('正在导入漫画…') });
        archive = await importNativeComic(nativeSource);
      }
      let parsed: ParsedBookResult;
      let originalFile: File | undefined;
      if (archive) {
        parsed = archive;
      } else {
        originalFile = source instanceof File ? source : await source.read();
        parsed = await parsePendingFile(entry.id, originalFile);
      }
      const rawStem = source.name.replace(/\.[^.]+$/, '').trim();
      const guessedTitle = parseTitleAndAuthorFromFilename(source.name).title.trim();
      const parsedTitle = parsed.meta.title?.trim() ?? '';
      if (meta?.title?.trim() && (!parsedTitle || parsedTitle === rawStem || parsedTitle === guessedTitle)) {
        parsed.meta.title = meta.title.trim();
      }
      if (meta?.author && !parsed.meta.author) parsed.meta.author = meta.author;
      if (meta?.coverDataUrl && !parsed.meta.coverDataUrl) parsed.meta.coverDataUrl = meta.coverDataUrl;
      if (archive) {
        try {
          await savePendingBook(entry.id, parsed);
        } catch (error) {
          await discardComicArchive(parsed.meta.id).catch(() => {});
          throw error;
        }
      } else {
        await savePendingBook(entry.id, parsed, originalFile);
      }
    } finally {
      importBusy.current = false;
      setImporting(false);
      removePendingImports([entry.id]);
    }
  }, [parsePendingFile, removePendingImports, savePendingBook, updatePendingImport]);

  const noteExportTargets = useMemo(() => {
    if (import.meta.env.MODE === 'app-store') return [];
    return externalPlugins
      .filter((plugin) => !plugin.isFeature && plugin.hasExportTarget)
      .map((plugin) => ({
        id: plugin.id,
        name: resolvePluginDisplayName(plugin, locale),
      }));
  }, [externalPlugins, locale]);

  const handleExportBookNotesToPlugin = useCallback(
    async (pluginId: string, book: BookMeta) => {
      if (import.meta.env.MODE === 'app-store') return;
      if (book.isPrivate) {
        showToast(translate('私密书籍不支持导出到外部插件。'));
        return;
      }
      const targetName =
        noteExportTargets.find((target) => target.id === pluginId)?.name ?? pluginId;
      showToast(translate('正在导出到 {name}…', { name: targetName }));
      try {
        const [{ getNativePluginRuntime }, annos, bms] = await Promise.all([
          import('./lib/native/pluginHost'),
          getAnnotationsForBook(book.id),
          getBookmarksForBook(book.id),
        ]);
        const markdown = formatNotesAsMarkdown(book, annos, bms);
        const result = await getNativePluginRuntime().exportNotes(pluginId, {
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
        if (result.ok) {
          showToast(result.message || translate('已导出到「{name}」', { name: targetName }));
        } else if (result.errorCode === 'auth_required') {
          showToast(translate('「{name}」需要先在插件设置中完成配置或登录。', { name: targetName }));
        } else {
          showToast(result.message || translate('导出到「{name}」失败', { name: targetName }));
        }
      } catch {
        showToast(translate('导出到「{name}」失败', { name: targetName }));
      }
    },
    [noteExportTargets, showToast],
  );

  const handleExportBookNotes = useCallback(
    async (book: BookMeta) => {
      const [annos, bms] = await Promise.all([
        getAnnotationsForBook(book.id),
        getBookmarksForBook(book.id),
      ]);
      const md = formatNotesAsMarkdown(book, annos, bms);
      const fileName = translate("{title}-读书笔记.md", { title: book.title });
      if (isNativeMobileApp()) {
        const shared = await mobileNativeShare({
          title: book.title,
          text: md,
          fileName,
        });
        if (shared) {
          triggerHaptic('success');
          return;
        }
      }
      const result = await saveNativeTextFile(fileName, md, ['md']);
      if (result === 'cancelled') return;
      if (result === 'unavailable') {
        downloadTextFile(fileName, md, 'text/markdown;charset=utf-8');
      }
      showToast(translate("已导出《{title}》笔记 ({length} 条)", { title: book.title, length: annos.length }));
    },
    [showToast]
  );

  const isDark = settings.appAppearance === 'dark';

  const activeBookForReader = activeReader
    ? accessibleBooks.find((b) => b.id === activeReader.bookId) ??
      (ephemeralBook?.id === activeReader.bookId ? ephemeralBook : null)
    : null;
  const activeReaderBookId = activeBookForReader?.id;
  const activeReaderBookRef = useRef(activeBookForReader);
  activeReaderBookRef.current = activeBookForReader;
  useEffect(() => {
    const opened = activeReaderBookRef.current;
    if (!activeReaderBookId || !opened) return;
    plipHostEvents.emit('book:opened', {
      bookId: opened.id,
      title: opened.title,
      format: opened.format,
      isPrivate: Boolean(opened.isPrivate),
    });
    return () => {
      plipHostEvents.emit('book:closed', {
        bookId: opened.id,
        isPrivate: Boolean(opened.isPrivate),
      });
    };
  }, [activeReaderBookId]);
  const globalCommandContext = useMemo(
    () => ({
      scope: 'global' as const,
      isPrivate: Boolean(activeBookForReader?.isPrivate),
      activeBook: activeBookForReader,
      navigateToTab: (tab: string) => {
        if (isAppTab(tab)) setActiveTab(tab);
      },
      toast: showToast,
    }),
    [activeBookForReader, setActiveTab, showToast],
  );
  const pluginGlobalCommands = useHostCommands(globalCommandContext, builtinPluginsState.isPluginEnabled);
  // The reader renders from a book that keeps its identity while it is open.
  // Saving progress replaces the book object in the library, and handing the
  // reader a new object re-renders the whole reader on every scroll pause and
  // page turn. The reader follows the live position through the progress
  // store instead, so the object it renders from only changes when the book
  // itself does.
  const readerBook = useMemo(() => activeBookForReader, [
    activeBookForReader?.id,
    activeBookForReader?.title,
    activeBookForReader?.author,
    activeBookForReader?.format,
    activeBookForReader?.toc?.length,
    activeBookForReader?.totalChars,
    activeBookForReader?.totalChapters,
    activeBookForReader?.sourceUrl,
    activeBookForReader?.group,
    activeBookForReader?.isPrivate,
    activeBookForReader?.youtubeVideoId,
    activeBookForReader?.mediaStreamUrl,
    activeBookForReader?.mediaEmbedUrl,
    activeBookForReader?.mediaDownloadRequired,
    activeBookForReader?.mediaPluginId,
    activeBookForReader?.downloadedVideo,
    activeBookForReader?.youtubeRestricted,
    activeBookForReader?.language,
    activeBookForReader?.readingSeconds,
    activeBookForReader?.finished,
  ]);
  const ReaderView = activeReader?.View;
  const workspaceBehindReader = Boolean(activeBookForReader) && !readerParked;
  useEffect(() => {
    if (!readerParked || !readerBook) {
      hideReadingPageBar();
      return;
    }
    showReadingPageBar({
      bookId: readerBook.id,
      title: readerBook.title,
      author: readerBook.author || '',
      subtitle: '',
      privateBook: Boolean(readerBook.isPrivate),
    });
    // Progress ticks replace the book object. The bar only needs the name.
    // The epoch is here so a hot reload re-runs this: the player module is
    // replaced without the shelf hearing it, and the bar would stay missing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readerParked, readerBook?.id, readerBook?.title, readerBook?.author, readerBook?.isPrivate, VIDEO_BAR_EPOCH]);
  const embeddedAgentOpen = activeTab === 'agent' && Boolean(agentPageHost);
  const keepEmbeddedAgent = workspaceBehindReader && embeddedAgentOpen && !agentDrawerOpen;
  // A playing video keeps the reader mounted after its page is hidden. The
  // workspace is in front then, so the AI tab is the page, not the drawer.
  const agentPageOpen = !workspaceBehindReader && embeddedAgentOpen;
  const agentOpen = builtinPlugins.ai && (activeBookForReader
    ? agentDrawerOpen || keepEmbeddedAgent || agentPageOpen
    : embeddedAgentOpen);
  useEffect(() => {
    if (agentOpen) setAgentWasOpened(true);
  }, [agentOpen]);
  useEffect(() => {
    if (externalFeatureMode && !activeFeaturePlugins.hydrated) return;
    if (!builtinPlugins.ai) {
      setAgentDrawerOpen(false);
      if (activeTabRef.current === 'agent') setActiveTab('shelf');
    }
    if (!builtinPlugins.notes && activeTabRef.current === 'notes') {
      setActiveTab('shelf');
    }
  }, [activeFeaturePlugins.hydrated, builtinPlugins.ai, builtinPlugins.notes, externalFeatureMode, setActiveTab]);

  const closeAgent = () => {
    if (workspaceBehindReader) {
      setAgentDrawerOpen(false);
      return;
    }
    setAgentDrawerOpen(false);
    setActiveTab('shelf');
  };

  const openAiSettings = useCallback((panel: AiSettingsPanel = 'chat') => {
    if (workspaceBehindReader) returnToBookshelf();
    setAgentDrawerOpen(false);
    setActiveTab('profile', 'settings', panel);
  }, [workspaceBehindReader, returnToBookshelf, setActiveTab]);

  const renderAgentFallback = (failed: boolean) => {
    if (!agentOpen) return null;
    if (activeBookForReader && !keepEmbeddedAgent && !agentPageOpen) {
      return (
        <Drawer label={translate("AI")} onClose={closeAgent}>
          <DrawerHeader title={translate("AI")} onClose={closeAgent} />
          <DeferredViewStatus failed={failed} />
        </Drawer>
      );
    }
    return agentPageHost
      ? createPortal(agentTabFallback(failed, closeAgent), agentPageHost)
      : null;
  };

  // Host-owned counters shown on whichever tab a plugin contributes for that data.
  const navBadges: Partial<Record<AppTab, number>> = {
    shelf: books.length || undefined,
    notes: accessibleAnnotations.length || undefined,
  };
  // Host-side presentation of plugin targets: in-reader drawers the host owns, else the tab.
  const readerDrawerOpeners: Partial<Record<AppTab, () => void>> = {
    agent: () => setAgentDrawerOpen(true),
  };
  const openBuiltinPluginTarget = (target: BuiltinPluginTarget) => {
    if (!isAppTab(target.tab)) return;
    const openDrawer = target.preferReaderDrawer ? readerDrawerOpeners[target.tab] : undefined;
    if (openDrawer && activeBookForReader && !readerParked) {
      openDrawer();
      return;
    }
    returnToBookshelf();
    setActiveTab(target.tab);
  };
  const registeredPageTabIds = new Set(registeredWorkspacePages.map((page) => page.tabId));
  const navSlots = splitWorkspaceNav<AppTab, ComponentType<PluginGlyphProps>>([
    { id: 'shelf', label: translate("书架"), icon: BookOpen, order: 10, priority: 'primary', badge: navBadges.shelf },
    ...sourceEntries.navBookPlugins.map((plugin, index) => ({
      id: pluginTabId(plugin.id),
      label: resolvePluginNavLabel(plugin, locale),
      icon: Search,
      order: 20 + index,
      priority: 'secondary' as const,
    })),
    ...registeredWorkspacePages.flatMap((page) => (
      isAppTab(page.tabId)
        ? [{
            id: page.tabId,
            label: typeof page.label === 'function' ? page.label() : page.label,
            icon: page.icon,
            order: page.order,
            priority: page.priority,
            badge: navBadges[page.tabId],
          }]
        : []
    )),
    ...collectBuiltinNavItems(BUILTIN_PLUGINS, builtinPlugins).flatMap((item) => (
      isAppTab(item.id) && !registeredPageTabIds.has(item.id)
        ? [{ id: item.id, label: translate(item.label), icon: item.icon, order: item.order, priority: item.priority, badge: navBadges[item.id] }]
        : []
    )),
    { id: 'profile', label: translate("我的"), icon: User, order: 50, priority: 'primary' },
  ], { maxPrimary: 4 });
  const navItems = navSlots.all;
  // Constrained phone tab bars render primary items; secondary and excess items overflow to the drawer.
  const mobileNavItems = navSlots.primary;
  const drawerNavItems = navSlots.overflow;
  useEffect(() => {
    if (drawerNavItems.length === 0) setMobileDialOpen(false);
  }, [drawerNavItems.length]);
  // Overflow tabs live in the drawer, so no bottom tab is highlighted when one is active.
  const mobileActiveTab: AppTab = activeTab;
  // -1 means "no bottom tab owns this section", so the sliding highlight is
  // hidden instead of falling back to the first tab.
  const mobileTabIndex = mobileNavItems.findIndex((item) => item.id === mobileActiveTab);
  const mobileTabStyle = {
    '--plip-tab-count': mobileNavItems.length,
    '--plip-tab-index': mobileTabIndex,
    '--plip-tab-highlight-hidden': mobileTabIndex < 0 ? '1' : '0',
    gridTemplateColumns: `repeat(${mobileNavItems.length}, minmax(0, 1fr))`,
  } as CSSProperties;
  // The Duo rail lists every section, so the highlight follows the section
  // that is actually open.
  const duoRailIndex = navItems.findIndex((item) => item.id === activeTab);
  const duoRailStyle = {
    '--plip-tab-count': navItems.length,
    '--plip-tab-index': duoRailIndex < 0 ? 0 : duoRailIndex,
    '--plip-tab-highlight-hidden': duoRailIndex < 0 ? '1' : '0',
  } as CSSProperties;

  const activePageContext = useMemo<ActivePageContext>(() => {
    if (activeBookForReader && !keepEmbeddedAgent && !agentPageOpen) {
      if (activeBookForReader.isPrivate) {
        return { area: 'reader', label: translate("私密书架"), book: null };
      }
      const chIdx = activeReader?.chapterIndex ?? activeBookForReader.progress.chapterIndex;
      const chTitle = activeBookForReader.toc[chIdx]?.title;
      return {
        area: 'reader',
        label: chTitle
          ? translate("阅读：《{title}》· {chTitle}", { title: activeBookForReader.title, chTitle })
          : translate("阅读：《{title}》", { title: activeBookForReader.title }),
        book: activeBookForReader,
        chapterIndex: chIdx,
        chapterTitle: chTitle,
      };
    }
    const firstPublicBook = books.find((book) => !book.isPrivate) ?? null;
    if (activeTab === 'notes') {
      return {
        area: 'notes',
        label: translate("笔记与想法（{length} 条）", { length: publicAnnotations.length }),
        book: firstPublicBook,
      };
    }
    if (activeTab === 'profile') {
      return {
        area: 'profile',
        label: translate("我的"),
        book: firstPublicBook,
      };
    }
    return {
      area: 'shelf',
      label: translate("书架（共 {length} 本书）", { length: books.filter((b) => !b.isPrivate).length }),
      book: firstPublicBook,
    };
  }, [
    locale,
    activeBookForReader,
    activeReader?.chapterIndex,
    keepEmbeddedAgent,
    agentPageOpen,
    activeTab,
    publicAnnotations.length,
    books,
  ]);

  const handleCycleMiniRate = useCallback(() => {
    const steps = [0.75, DEFAULT_TTS_SETTINGS.rate, 1.0, 1.25, 1.5, 2.0, 2.5].filter(rate => rate <= maxAudiobookRate);
    const idx = steps.findIndex((r) => Math.abs(r - audiobook.rate) < 0.08);
    const next = steps[(idx + 1) % steps.length];
    audiobook.setRate(next);
    showToast(translate("听书倍速：{value1}x", { value1: next.toFixed(next % 1 === 0 ? 1 : 2) }));
  }, [audiobook.rate, audiobook.setRate, showToast]);

  const handleCycleMiniSleep = useCallback(() => {
    const order: SleepTimerOption[] = [0, -1, 10, 20, 30, 60];
    const idx = order.indexOf(audiobook.sleepTimer);
    const next = order[(idx + 1) % order.length];
    audiobook.setSleepTimer(next);
    showToast(
      next === 0
        ? translate("已关闭定时停止")
        : next === -1
        ? translate("定时关闭：播完当前章节")
        : translate("定时关闭：{next} 分钟后柔声停止", { next })
    );
  }, [audiobook.sleepTimer, audiobook.setSleepTimer, showToast]);

  const bindBottomChrome = useCallback((footer: HTMLDivElement | null) => {
    const stage = footer?.parentElement;
    if (!footer || !stage) return;

    const measure = () => {
      stage.style.setProperty('--plip-bottom-chrome-height', `${footer.offsetHeight}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(footer, { box: 'border-box' });
    return () => {
      observer.disconnect();
      stage.style.removeProperty('--plip-bottom-chrome-height');
    };
  }, []);

  const [videoPlayback, setVideoPlayback] = useState<DetachedVideoSession | null>(null);
  useEffect(() => {
    if ((audiobook.status === 'playing' || audiobook.status === 'loading') && detachedVideo()) {
      stopDetachedVideo();
    }
  }, [audiobook.status]);
  useEffect(() => subscribeDetachedVideo((session) => {
    if (!session && readerParkedRef.current && takeParkedReaderClose()) {
      setReaderParked(false);
      setActiveReader(null);
    }
    setVideoPlayback((current) => {
      if (session === current) return current;
      if (!session || !current) return session;
      // The bar reads the playhead itself. Updating it here would redraw the
      // whole app once a second.
      if (
        session.session === current.session
        && session.bookId === current.bookId
        && session.privateBook === current.privateBook
      ) return current;
      return session;
    });
  }), [VIDEO_BAR_EPOCH]);

  const showMiniPlayer = Boolean(audiobook.book && (canReadPrivate || !audiobook.book.isPrivate));
  const showTabMiniPlayer = showMiniPlayer && activeTab !== 'agent';
  const showVideoBar = Boolean(
    videoPlayback
    && activeTab !== 'agent'
    && (readerParked || videoPlayback.bookId !== activeReader?.bookId)
    && (canReadPrivate || !videoPlayback.privateBook)
    && !showTabMiniPlayer,
  );

  // Warm the ReaderView chunk during idle time so opening a book from the shelf feels instantaneous.
  const shouldWarmReader = libraryStatus === 'ready' && activeTab === 'shelf' && accessibleBooks.length > 0;
  useEffect(() => {
    if (!shouldWarmReader) return;
    const warm = () => { void loadReaderView().catch(() => {}); };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(warm, { timeout: 1500 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 900);
    return () => window.clearTimeout(timer);
  }, [shouldWarmReader]);

  const goToNarration = useCallback(() => {
    if (!audiobook.book) return;
    openBook(audiobook.book, {
      chapterIndex: audiobook.chapterIndex,
      blockIndex: audiobook.currentSentence?.blockIndex,
    });
  }, [audiobook.book, audiobook.chapterIndex, audiobook.currentSentence?.blockIndex, openBook]);

  const openDetachedVideo = useCallback((bookId: string) => {
    const book = accessibleBooks.find((item) => item.id === bookId)
      ?? (ephemeralBook?.id === bookId ? ephemeralBook : null);
    if (book) void openBook(book);
  }, [accessibleBooks, ephemeralBook, openBook]);

  useEffect(() => {
    setDetachedVideoOpener(openDetachedVideo);
    return () => setDetachedVideoOpener(null);
  }, [openDetachedVideo]);

  const activeVoiceName = useMemo(() => {
    const effectiveLang = audiobook.effectiveLanguage;
    const sentenceText = audiobook.currentSentence?.text;
    const useLocal =
      ttsSettings.engine === 'local_zipvoice' &&
      audiobook.localTtsStatus.supported &&
      supportsLocalZipVoice(effectiveLang, sentenceText);
    if (useLocal) {
      const localId = resolveLocalPlaybackVoice(ttsSettings, effectiveLang, sentenceText);
      return `${translate("本机")} · ${localizeLabel(getLocalVoiceById(localId, ttsSettings.customLocalVoices).name)}`;
    }
    const edgeId = sentenceText
      ? resolveSentenceVoice(ttsSettings.edgeVoice, sentenceText, effectiveLang)
      : narrationVoice(ttsSettings.edgeVoice, effectiveLang);
    return localizeLabel(getEdgeVoiceById(edgeId).name);
  }, [
    locale,
    audiobook.effectiveLanguage,
    audiobook.currentSentence?.text,
    audiobook.localTtsStatus.supported,
    ttsSettings,
  ]);

  const readerFloatingPlayer = useMemo(() => (
    showMiniPlayer && audiobook.book ? (
      <Suspense fallback={null}>
        <MiniPlayerBar
          book={audiobook.book}
          chapterIndex={audiobook.chapterIndex}
          chapterTitle={audiobook.currentChapter?.title ?? ''}
          currentSentence={audiobook.currentSentence}
          voiceName={activeVoiceName}
          ttsSettings={ttsSettings}
          localTtsSupported={audiobook.localTtsStatus.supported}
          localTtsReady={audiobook.localTtsStatus.ready}
          narrationLanguage={audiobook.translationLanguage}
          activeLanguage={audiobook.effectiveLanguage}
          sleepTimer={audiobook.sleepTimer}
          sleepRemainingSec={audiobook.sleepRemainingSec}
          status={audiobook.status}
          rate={audiobook.rate}
          inReader
          inReaderToolbar
          onExpand={goToNarration}
          onTogglePlay={audiobook.togglePlay}
          onSkipSeconds={audiobook.skipSeconds}
          onCycleRate={handleCycleMiniRate}
          onCycleSleep={handleCycleMiniSleep}
          onSelectEngine={audiobook.setEngine}
          onSelectEdgeVoice={audiobook.setEdgeVoice}
          onSelectLocalVoice={audiobook.setLocalVoice}
          onSwitchNarrationLanguage={audiobook.switchNarrationLanguage}
          onStop={audiobook.stop}
        />
      </Suspense>
    ) : null
  ), [
    showMiniPlayer,
    audiobook.book,
    audiobook.chapterIndex,
    audiobook.currentChapter?.title,
    audiobook.currentSentence,
    activeVoiceName,
    ttsSettings,
    audiobook.localTtsStatus.supported,
    audiobook.localTtsStatus.ready,
    audiobook.translationLanguage,
    audiobook.effectiveLanguage,
    audiobook.sleepTimer,
    audiobook.sleepRemainingSec,
    audiobook.status,
    audiobook.rate,
    goToNarration,
    audiobook.togglePlay,
    audiobook.skipSeconds,
    handleCycleMiniRate,
    handleCycleMiniSleep,
    audiobook.setEngine,
    audiobook.setEdgeVoice,
    audiobook.setLocalVoice,
    audiobook.switchNarrationLanguage,
    audiobook.stop,
  ]);

  const handleOpenDefaultAiSettings = useCallback(() => openAiSettings(), [openAiSettings]);

  const handleStartReaderListening = useCallback(
    (chIdx: number, blockIdx?: number, translationLanguage?: TranslationLanguage | null, textOffset?: number) => {
      if (!readerBook) return;
      openBookForListening(readerBook, {
        chapterIndex: chIdx,
        blockIndex: blockIdx,
        textOffset,
        translationLanguage: translationLanguage === undefined && listeningBookId === readerBook.id
          ? audiobook.translationLanguage : translationLanguage,
        autoPlay: true,
      });
    },
    [readerBook, audiobook.translationLanguage, listeningBookId, openBookForListening],
  );

  const handleListenBookFromShelf = useCallback(async (book: BookMeta) => {
    if (!(await openBook(book, {
      chapterIndex: book.progress.chapterIndex,
      blockIndex: book.progress.blockIndex,
    }))) return;
    openBookForListening(book, { autoPlay: true });
  }, [openBookForListening, openBook]);

  const handleUpdateBookFromShelf = useCallback((bookId: string, update: BookMetaUpdate) => {
    if (nativeApple && update.isPrivate && listeningBookId === bookId) stopListening();
    handleUpdateBook(bookId, update);
  }, [listeningBookId, stopListening, handleUpdateBook, nativeApple]);

  const handleOpenStatsProfile = useCallback(() => setActiveTab('profile', 'stats'), [setActiveTab]);
  const handleOpenTasksProfile = useCallback(() => setActiveTab('profile', 'settings', 'tasks'), [setActiveTab]);
  const handleConsumeAgentLaunch = useCallback((seq: number) => {
    setAgentLaunchPayload((prev) => (prev?.seq === seq ? null : prev));
  }, []);
  const handleOpenBookFromAgent = useCallback(
    (book: BookMeta, chapterIndex?: number, blockIndex?: number, textOffset?: number) =>
      openBook(book, { chapterIndex, blockIndex, textOffset }),
    [openBook],
  );
  const handleSetAgentAudioEngine = useCallback(
    (engine: 'edge' | 'local') =>
      audiobook.setEngine(engine === 'local' ? 'local_zipvoice' : 'edge'),
    [audiobook.setEngine],
  );

  const handleAskAiAboutNote = useCallback((book: BookMeta, annotation: Annotation) => {
    const opened = openAgentDrawer({
      bookId: book.id,
      quote: annotation.quote,
      prompt: translate("请结合前后文和全书内容，帮我理解这句话的含义与启发。"),
      autoSend: true,
    });
    if (opened) openAnnotation(book, annotation);
  }, [openAgentDrawer, openAnnotation]);

  const handleUpdateAnnotationFromNotes = useCallback(async (updated: Annotation) => {
    await saveAnnotation(updated);
    annotationReadVersion.current++;
    setAllAnnotations((current) => [updated, ...current.filter((item) => item.id !== updated.id)]);
  }, []);

  const handleDeleteAnnotationFromNotes = useCallback(async (id: string) => {
    await deleteAnnotation(id);
    annotationReadVersion.current++;
    setAllAnnotations((current) => current.filter((item) => item.id !== id));
    showToast(translate("已删除该条笔记"));
  }, [showToast]);

  const handleProfileSectionChange = useCallback(
    (section: 'stats' | 'settings') => setActiveTab('profile', section),
    [setActiveTab],
  );

  const showUpdateNotice =
    !macUpdate.dismissed && Boolean(macUpdate.currentVersion)
    && (macUpdate.phase === 'downloading' || macUpdate.phase === 'ready' || macUpdate.phase === 'installing'
      || macUpdate.phase === 'downloadFailed' || macUpdate.phase === 'installFailed' || macUpdate.phase === 'restart')
    && Boolean(activeBookForReader || activeTab !== 'profile' || profileSection !== 'settings');

  const onSettingsIndex = !activeBookForReader && activeTab === 'profile' && profileSection === 'settings';
  const showPwaUpdateNotice =
    !showUpdateNotice && pwa.supported && pwa.updateAvailable && !pwa.updateDismissed && !onSettingsIndex;
  const showPwaInstallNotice =
    !showUpdateNotice && !showPwaUpdateNotice && pwa.supported && pwa.canInstall && !pwa.isStandalone && !pwa.installed
    && !pwa.installDismissed && !activeBookForReader && libraryStatus === 'ready' && !onSettingsIndex;
  const showAnyFloatingNotice = showUpdateNotice || showPwaUpdateNotice || showPwaInstallNotice;

  const appShell = (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden bg-[var(--plip-surface)] sm:bg-[var(--plip-bg)] text-[var(--plip-ink)] select-none"
      onDragOver={(e) => {
        if (!inTauri && e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setIsDraggingFile(true);
        }
      }}
      onDragLeave={(e) => {
        if (!inTauri && e.currentTarget === e.target) setIsDraggingFile(false);
      }}
      onDrop={(e) => {
        if (!inTauri && (isDraggingFile || e.dataTransfer.types.includes('Files'))) {
          e.preventDefault();
          setIsDraggingFile(false);
          const files = Array.from(e.dataTransfer.files);
          if (files.length > 0) handleImportFiles(files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={nativeAndroid ? undefined : SUPPORTED_EXTENSIONS.join(',')}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) handleImportFiles(files);
          e.target.value = '';
        }}
      />
      {isDraggingFile && (
        <div role="status" className="pointer-events-none fixed right-[calc(12px+env(safe-area-inset-right,0px))] left-[calc(12px+env(safe-area-inset-left,0px))] bottom-[max(16px,var(--plip-safe-bottom))] z-[75] flex justify-center sm:left-auto">
          <div className="flex w-full max-w-sm items-center gap-3 rounded-xl border border-dashed border-[var(--plip-accent)] bg-[var(--plip-surface)] px-4 py-3 shadow-xl">
            <Upload className="size-5 shrink-0 text-[var(--plip-accent)]" />
            <div>
              <h3 className="text-sm font-bold">{translate("松开即可导入电子书")}</h3>
              <p className="text-xs text-[var(--plip-ink-soft)]">{translate("电子书、漫画和文档")}</p>
            </div>
          </div>
        </div>
      )}

      {openingBook && (
        <div className="pointer-events-none fixed top-[calc(max(12px,env(safe-area-inset-top,0px))+12px)] right-[calc(12px+env(safe-area-inset-right,0px))] left-[calc(12px+env(safe-area-inset-left,0px))] z-[80] flex justify-center pointer-fine:sm:top-14">
          <p role="status" className="flex max-w-[min(24rem,calc(100vw-2rem))] items-center gap-2 rounded-2xl bg-[var(--plip-popover-bg)] px-4 py-2 text-xs font-medium text-[var(--plip-popover-text)] shadow-xl">
            <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
            <span className="truncate">{openingStatus ?? translate("读取中…")}</span>
          </p>
        </div>
      )}
      {heroOrigin && (
        <div
          ref={heroOverlayRef}
          aria-hidden="true"
          className="plip-book-hero-layer inset-0 origin-top-left"
          style={{ background: heroOrigin.background || 'var(--plip-paper)' }}
        >
          {heroOrigin.coverSrc && (
            <img src={heroOrigin.coverSrc} alt="" className="h-full w-full object-cover" />
          )}
        </div>
      )}
      <ScreenPresence key={privateLockRevision} exitMs={260}>{activeBookForReader && activeReader && ReaderView && (() => {
        const activeCustomTheme = settings.customThemeId
          ? registeredReaderThemes.find((t) => t.id === settings.customThemeId) ?? null
          : null;
        const effectivePaper = activeCustomTheme?.base ?? settings.theme;
        const customPaperStyle = activeCustomTheme
          ? readerThemeTokensToCssVars(activeCustomTheme.tokens)
          : undefined;
        return (
        <div
          key="reader"
          data-ios-back-screen={nativeMobileBack ? '' : undefined}
          data-paper={effectivePaper}
          data-paper-texture={settings.paperTexture !== false ? 'on' : 'off'}
          style={customPaperStyle}
          inert={readerParked || undefined}
          aria-hidden={readerParked || undefined}
          className={`plip-reader-screen absolute inset-0 z-10 flex h-full w-full min-h-0 flex-col overflow-hidden bg-[var(--plip-paper)] select-text${
            (readerBook ?? activeBookForReader)?.format === 'video' ? ' plip-reader-quiet' : ''
          }${readerParked ? ' plip-reader-held' : ''}`}
        >
          <div ref={paperStage} data-paper={effectivePaper} data-paper-texture={settings.paperTexture !== false ? 'on' : 'off'}
            style={customPaperStyle}
            className="plip-page-stage flex min-h-0 flex-1 flex-col overflow-hidden">
            <DeferredView key={activeBookForReader.id} fallback={failed => (
              <DeferredViewStatus failed={failed} onBack={returnToBookshelf} />
            )}>
              <FloatingPlayerContext.Provider value={readerFloatingPlayer}>
              <BookAssetRevisionContext.Provider value={bookAssetRevisions.get(activeBookForReader.id) ?? 0}>
              <ReaderView
                ref={readerViewRef}
                book={readerBook ?? activeBookForReader}
                destination={activeReader}
                initialData={activeReader.initialData}
                parked={readerParked}
                settings={settings}
                onReadingActivity={recordReadingTime}
                aiSettings={aiSettings}
                onOpenAiSettings={handleOpenDefaultAiSettings}
                audioChapterIndex={
                  audiobook.book?.id === activeBookForReader.id ? audiobook.chapterIndex : null
                }
                audioActiveBlockIndex={listeningBookId === activeBookForReader.id ? audiobook.currentSentence?.blockIndex ?? null : null}
                audioSentenceText={listeningBookId === activeBookForReader.id ? audiobook.currentSentence?.text ?? null : null}
                audioSentenceStartOffset={listeningBookId === activeBookForReader.id ? audiobook.currentSentence?.startOffset ?? null : null}
                audioTranslationLanguage={audiobook.book?.id === activeBookForReader.id ? audiobook.translationLanguage : null}
                isAudioPlayingForThisBook={
                  audiobook.book?.id === activeBookForReader.id &&
                  (audiobook.status === 'playing' || audiobook.status === 'loading')
                }
                isAudioPausedForThisBook={
                  audiobook.book?.id === activeBookForReader.id && audiobook.status === 'paused'
                }
                hasMiniPlayer={showMiniPlayer && Boolean(audiobook.book)}
                onBack={returnToBookshelf}
                onStartListening={handleStartReaderListening}
                onSwitchListeningLanguage={audiobook.switchNarrationLanguage}
                onToggleAudioPlay={audiobook.togglePlay}
                onVideoPlaybackStart={audiobook.pause}
                onUpdateBook={handleUpdateBook}
                onUpdateSettings={handleUpdateSettings}
                onOpenAgentDrawer={builtinPlugins.ai ? openAgentDrawer : undefined}
                onOpenSourceUrl={activeBookForReader.sourceUrl ? openWebPageUrl : undefined}
                onSaveSourceAsNewBook={activeBookForReader.sourceUrl ? handleSaveSourceAsNewBook : undefined}
                onAppendSourceChapter={
                  activeBookForReader.sourceUrl && !isEphemeralBookId(activeBookForReader.id)
                    ? handleAppendSourceChapter
                    : undefined
                }
                noteExportTargets={noteExportTargets.length > 0 ? noteExportTargets : undefined}
                onExportNotesToPlugin={noteExportTargets.length > 0 ? handleExportBookNotesToPlugin : undefined}
                onToast={showToast}
              />
              </BookAssetRevisionContext.Provider>
              </FloatingPlayerContext.Provider>
            </DeferredView>
          </div>
        </div>
        );
      })()}</ScreenPresence>
        <div
          ref={workspaceStage}
          key="workspace"
          data-ios-back-reveal={nativeMobileBack && workspaceBehindReader ? '' : undefined}
          inert={workspaceBehindReader}
          className={`flex min-h-0 overflow-hidden ${
            duoWide ? '' : 'plip-safe-x'
          } ${
            isSettingsStage
              ? 'plip-settings-stage'
              : 'bg-[var(--plip-surface)]'
          } ${workspaceBehindReader ? 'plip-ios-back-retained absolute inset-0' : 'relative flex-1'} ${
            !nativeMobileBack ? 'plip-reader-backstage' : ''
          } ${workspaceBehindReader && !nativeMobileBack && (readerBook ?? activeBookForReader)?.format !== 'video' ? 'plip-reader-backstage-parked' : ''}`}
        >
          {/* 3-Tier Adaptive Navigation Rail: desktop only (>=640px); hidden on iOS (iPhone/iPad use floating bottom bar; iPhone Duo uses dedicated right-side rail) */}
          {!foldable.isDuoRightRail && !duoWide && !isIosDevice() && (
          <aside className="plip-workspace-rail plip-safe-top plip-no-scrollbar hidden shrink-0 flex-col overflow-y-auto sm:flex sm:w-[80px] lg:w-[178px]">
            <div data-tauri-drag-region className={macOverlayTitlebar ? 'h-0 pointer-fine:h-7 shrink-0' : 'h-0 shrink-0'} />

            <div
              data-tauri-drag-region
              className="plip-rail-brand flex items-center justify-center gap-2 px-2 pb-5 lg:justify-start lg:px-4"
            >
              {!inTauri && !pwa.isStandalone ? (
                <a
                  href={typeof window !== 'undefined' && window.location.hostname === 'plip.ycheung.cn' ? '/' : 'https://plip.ycheung.cn/'}
                  title="Plip"
                  aria-label="Plip"
                  className="flex items-center gap-2 rounded-lg transition-opacity hover:opacity-80 cursor-pointer"
                >
                  <PlipLogo size={32} className="shrink-0 drop-shadow-xs" />
                  <span className="hidden truncate text-[17px] leading-tight font-bold tracking-tight lg:inline">
                    Plip
                  </span>
                </a>
              ) : (
                <>
                  <PlipLogo size={32} className="shrink-0 drop-shadow-xs" />
                  <span className="hidden truncate text-[17px] leading-tight font-bold tracking-tight lg:inline">
                    Plip
                  </span>
                </>
              )}
            </div>

            <nav className="plip-rail-nav flex flex-1 flex-col space-y-1 px-2 lg:px-2.5">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => setActiveTab(item.id)}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className="plip-rail-item relative flex w-full items-center justify-center rounded-lg px-1.5 py-1.5 text-[10px] font-medium lg:justify-between lg:px-3 lg:text-[13px]"
                  >
                    <span className="flex flex-col lg:flex-row items-center gap-0.5 lg:gap-2.5">
                      <Icon className="size-[18px]" />
                      <span>{item.label}</span>
                    </span>
                    {item.badge !== undefined && (
                      <span className="hidden text-[11px] tabular-nums text-[var(--plip-ink-muted)] lg:inline">{item.badge}</span>
                    )}
                  </button>
                );
              })}
            </nav>

            {/* Minimal Single-Action Footer: Appearance Toggle Only */}
            <div className="plip-rail-footer p-2 pb-[max(8px,var(--plip-safe-bottom))] lg:px-2.5 lg:py-3">
              <button
                onClick={() =>
                  handleUpdateSettings({ appAppearance: isDark ? 'light' : 'dark' })
                }
                aria-label={isDark ? translate("切换浅色外观") : translate("切换深色外观")}
                className="flex w-full items-center justify-center lg:justify-start gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface)]/80 hover:text-[var(--plip-ink)] transition cursor-pointer"
              >
                {isDark ? <Sun className="h-3.5 w-3.5 shrink-0" /> : <Moon className="h-3.5 w-3.5 shrink-0" />}
                <span className="hidden lg:inline truncate">
                  {isDark ? translate("浅色外观") : translate("深色外观")}
                </span>
              </button>
            </div>
          </aside>
          )}

          {/* Content Stage */}
          <div className={`${pageOwnsTopInset ? '' : 'plip-safe-top'} relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
            isSettingsStage ? 'plip-settings-stage' : 'bg-[var(--plip-surface)]'
          } ${duoWide ? 'plip-duo-wide-gutter' : ''}`}>
            {/* macOS Narrow-Window Traffic-Light Safe Drag Strip when Sidebar collapses (<640px macOS overlay titlebar only) */}
            {macOverlayTitlebar && (
              <div
                data-tauri-drag-region
                className="sm:hidden pointer-coarse:hidden h-5 shrink-0"
              />
            )}

            <main className="plip-page-stage relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <PageMotionProvider direction={pageDirection} leaving={leavingPage} armed={pageMotionArmed}>
              <KeptPage page="shelf" active={activeTab === 'shelf'} frozen={workspaceBehindReader || activeTab !== 'shelf'}>
                <BookshelfView
                  key={privateLockRevision}
                  showPrivateShelf={privateShelfOpen && canReadPrivate}
                  privateAuthPending={privateAuthPending}
                  onTogglePrivateShelf={togglePrivateShelf}
                  books={books}
                  libraryRevision={libraryRevision}
                  libraryStatus={libraryStatus}
                  onRetryLibrary={loadLibrary}
                  dailyStats={dailyStats}
                  importing={importing}
                  pendingImports={pendingImports}
                  downloadProgress={downloadProgress}
                  onTriggerImport={handleTriggerImport}
                  onImportWebUrl={handleImportWebUrl}
                  onOpenBook={openBook}
                  onOpenMindMap={handleOpenMindMapFromShelf}
                  onListenBook={handleListenBookFromShelf}
                  onDeleteBooks={handleDeleteBooks}
                  onUpdateBook={handleUpdateBookFromShelf}
                  onExportBookNotes={builtinPlugins.notes ? handleExportBookNotes : undefined}
                  onOpenStatsProfile={handleOpenStatsProfile}
                  collections={collections}
                  onDeleteCollection={handleDeleteCollection}
                  onToggleBookInCollection={handleToggleBookInCollection}
                  mediaSourceHost={shelfMediaSourceHost}
                  onToast={showToast}
                  onCollectionOpenChange={setOpenCollectionId}
                  closeCollectionRef={closeCollectionRef}
                  externalPlugins={externalPlugins}
                  onOpenExternalPlugin={externalPlugins.length > 0 ? handleOpenExternalPlugin : undefined}
                  onRefreshShelf={async () => {
                    if (cloudSync.connected) await cloudSync.sync(true);
                    else await refreshLibrary();
                  }}
                />
              </KeptPage>

              {LazyExternalBookSourcePage && sourceEntries.navBookPlugins.map((plugin) => {
                const tabId = pluginTabId(plugin.id);
                const record = navBookRecords.get(plugin.id);
                const pendingQuery = bookPluginQueries[plugin.id];
                return (
                  <KeptPage key={tabId} page={tabId} active={activeTab === tabId} frozen={workspaceBehindReader || activeTab !== tabId}>
                    {record && (
                      <PluginErrorBoundary
                        pluginId={plugin.id}
                        pluginName={plugin.name}
                        variant="page"
                        resetKey={record.manifest.version}
                      >
                        <Suspense fallback={null}>
                          <LazyExternalBookSourcePage
                            plugin={record}
                            books={accessibleBooks}
                            initialQuery={pendingQuery?.query}
                            initialQueryTick={pendingQuery?.tick}
                            importSupport={importSupport}
                            onImportBook={handleImportCloudBook}
                          />
                        </Suspense>
                      </PluginErrorBoundary>
                    )}
                  </KeptPage>
                );
              })}

              {registeredWorkspacePages.map((page) => {
                if (!isAppTab(page.tabId)) return null;
                const pageActive = activeTab === page.tabId;
                const pageLabel = typeof page.label === 'function' ? page.label() : page.label;
                const pageBooks = page.allowPrivate ? accessibleBooks : publicBooks;
                const pageAnnotations = page.allowPrivate ? accessibleAnnotations : publicAnnotations;
                return (
                  <KeptPage
                    key={page.id}
                    page={page.tabId}
                    active={pageActive}
                    frozen={workspaceBehindReader || !pageActive}
                  >
                    <div className={`${pageOwnsTopInset ? 'plip-safe-top' : ''} flex h-full min-h-0 flex-1 flex-col`}>
                      <PluginErrorBoundary
                        pluginId={page.pluginId}
                        pluginName={pageLabel}
                        variant="page"
                        resetKey={`${privateLockRevision}:${page.id}`}
                      >
                        <Suspense fallback={null}>
                          {page.render({
                            tabId: page.tabId,
                            active: pageActive,
                            books: pageBooks,
                            annotations: pageAnnotations,
                            privateLockRevision,
                            openBook: (book) => { void openBook(book); },
                            openBookAtAnnotation: openAnnotation,
                            askAiAboutNote: builtinPlugins.ai ? handleAskAiAboutNote : undefined,
                            updateAnnotation: handleUpdateAnnotationFromNotes,
                            deleteAnnotation: handleDeleteAnnotationFromNotes,
                            exportBookNotes: handleExportBookNotes,
                            exportTargets: noteExportTargets.length > 0 ? noteExportTargets : undefined,
                            exportBookNotesToPlugin: noteExportTargets.length > 0 ? handleExportBookNotesToPlugin : undefined,
                            toast: showToast,
                            navigateToTab: (tab) => { if (isAppTab(tab)) setActiveTab(tab); },
                          })}
                        </Suspense>
                      </PluginErrorBoundary>
                    </div>
                  </KeptPage>
                );
              })}

              {builtinPlugins.ai && (
              <KeptPage page="agent" active={activeTab === 'agent'} frozen={false}>
                <div ref={setAgentPageHost} className={`${pageOwnsTopInset ? 'plip-safe-top' : ''} h-full min-h-0 flex-1`} />
              </KeptPage>
              )}

              <KeptPage page="profile" active={activeTab === 'profile'} frozen={workspaceBehindReader || activeTab !== 'profile'}>
              <DeferredView fallback={profileTabFallback}>
                <ProfileStatsView
                  macUpdate={macUpdate}
                  androidUpdate={androidUpdate}
                  pwa={pwa}
                  onToast={showToast}
                  cloudSync={cloudSync}
                  section={profileSection}
                  requestedAiPanel={aiSettingsPanel}
                  onSectionChange={handleProfileSectionChange}
                  books={accessibleBooks}
                  annotations={accessibleAnnotations}
                  dailyStats={dailyStats}
                  ttsSettings={ttsSettings}
                  aiSettings={aiSettings}
                  edgeStatus={audiobook.edgeStatus}
                  localTtsStatus={audiobook.localTtsStatus}
                  localTtsProgress={audiobook.localTtsProgress}
                  localTtsError={audiobook.localTtsError}
                  onUpdateTtsSettings={handleUpdateTtsSettings}
                  onUpdateAiSettings={handleUpdateAiSettings}
                  onPreviewEdgeVoice={audiobook.previewEdgeVoice}
                  onInstallLocalTts={audiobook.installLocalVoicePack}
                  onRemoveLocalTts={audiobook.removeLocalVoicePack}
                  onImportLocalVoicePrompt={audiobook.importLocalVoicePrompt}
                  onPreviewLocalVoice={audiobook.previewLocalVoice}
                  importSupport={importSupport}
                  onUpdateBuiltinPlugins={handleUpdateBuiltinPlugins}
                  onOpenBook={openBook}
                  accent={settings.accent}
                  appearance={settings.appAppearance}
                  onAccentChange={(accent) => handleUpdateSettings({ accent })}
                  onSettingsSubpageChange={setSettingsSubpage}
                  closeSettingsSubpageRef={closeSettingsSubpageRef}
                />
              </DeferredView>
              </KeptPage>
              </PageMotionProvider>
            </main>

            {/* Blank shelf space sits under the fanned keys. This layer catches
                that tap and closes the dial; the bar and keys stay above it. */}
            {mobileDialOpen && drawerNavItems.length > 0 && !foldable.isDuoRightRail && !duoWide && (
              <div
                className={`absolute inset-0 z-20 ${isIosDevice() ? '' : 'sm:hidden'}`}
                onClick={() => setMobileDialOpen(false)}
              />
            )}

            <div
              ref={bindBottomChrome}
              className={`pointer-events-none absolute inset-x-0 bottom-0 z-50 flex flex-col gap-3 ${(showTabMiniPlayer || showVideoBar) ? 'sm:pb-4' : ''}`}
            >
                {showVideoBar && (
                  <VideoMiniPlayer onOpen={openDetachedVideo} />
                )}
                <Suspense fallback={null}>
                  <MotionPresence key={privateLockRevision}>{showTabMiniPlayer && audiobook.book && (
                    <MiniPlayerBar
                      book={audiobook.book}
                      chapterIndex={audiobook.chapterIndex}
                      chapterTitle={audiobook.currentChapter?.title ?? ''}
                      currentSentence={audiobook.currentSentence}
                      sentenceIndex={audiobook.sentenceIndex}
                      totalSentences={audiobook.sentences.length}
                      voiceName={activeVoiceName}
                      ttsSettings={ttsSettings}
                      localTtsSupported={audiobook.localTtsStatus.supported}
                      localTtsReady={audiobook.localTtsStatus.ready}
                      narrationLanguage={audiobook.translationLanguage}
                      sleepTimer={audiobook.sleepTimer}
                      sleepRemainingSec={audiobook.sleepRemainingSec}
                      status={audiobook.status}
                      rate={audiobook.rate}
                      onExpand={() => {
                        if (!audiobook.book) return;
                        openBook(audiobook.book, {
                          chapterIndex: audiobook.chapterIndex,
                          blockIndex: audiobook.currentSentence?.blockIndex,
                        });
                      }}
                      onTogglePlay={audiobook.togglePlay}
                      onSkipSeconds={audiobook.skipSeconds}
                      onCycleRate={handleCycleMiniRate}
                      onCycleSleep={handleCycleMiniSleep}
                      onSelectEngine={audiobook.setEngine}
                      onSelectEdgeVoice={audiobook.setEdgeVoice}
                      onSelectLocalVoice={audiobook.setLocalVoice}
                      onSwitchNarrationLanguage={audiobook.switchNarrationLanguage}
                      onStop={audiobook.stop}
                    />
                  )}</MotionPresence>
                </Suspense>

                {(!foldable.isDuoRightRail && !duoWide) && (
                <>
                <div className={`relative z-30 flex items-center justify-center gap-2 ${isIosDevice() ? '' : 'sm:hidden'} px-3.5 pb-[max(12px,calc(env(safe-area-inset-bottom,0px)-4px),var(--plip-android-safe-bottom,0px))] sm:pb-[max(16px,var(--plip-safe-bottom))]`}>
                  <nav
                    ref={mobileNavRef}
                    aria-label={translate("主导航")}
                    style={mobileTabStyle}
                    onTouchStart={(event) => {
                      if (event.touches.length !== 1 || mobileNavItems.length < 2) return;
                      mobileNavScrubRef.current = {
                        active: true,
                        moved: false,
                        startX: event.touches[0].clientX,
                        lastIdx: mobileTabIndex,
                      };
                    }}
                    onTouchMove={(event) => {
                      const scrub = mobileNavScrubRef.current;
                      const nav = mobileNavRef.current;
                      if (!scrub.active || !nav || event.touches.length !== 1) return;
                      const touch = event.touches[0];
                      if (!scrub.moved && Math.abs(touch.clientX - scrub.startX) < 10) return;
                      scrub.moved = true;
                      nav.dataset.scrubbing = '';
                      const rect = nav.getBoundingClientRect();
                      const count = mobileNavItems.length;
                      const fraction = Math.max(0, Math.min(count - 1, ((touch.clientX - rect.left) / Math.max(1, rect.width)) * count - 0.5));
                      nav.style.setProperty('--plip-tab-index', fraction.toFixed(3));
                      nav.style.setProperty('--plip-tab-highlight-hidden', '0');
                      const nearest = Math.max(0, Math.min(count - 1, Math.round(fraction)));
                      if (nearest !== scrub.lastIdx) {
                        scrub.lastIdx = nearest;
                        triggerHaptic('selection');
                      }
                    }}
                    onTouchEnd={() => {
                      const scrub = mobileNavScrubRef.current;
                      const nav = mobileNavRef.current;
                      if (!scrub.active) return;
                      const didMove = scrub.moved;
                      scrub.active = false;
                      scrub.moved = false;
                      if (didMove && nav) {
                        delete nav.dataset.scrubbing;
                        nav.style.setProperty('--plip-tab-index', String(scrub.lastIdx >= 0 ? scrub.lastIdx : mobileTabIndex));
                      }
                      if (didMove && scrub.lastIdx >= 0 && scrub.lastIdx < mobileNavItems.length) {
                        const target = mobileNavItems[scrub.lastIdx];
                        if (target && target.id !== activeTab) {
                          setActiveTab(target.id);
                        }
                      }
                    }}
                    onTouchCancel={() => {
                      const scrub = mobileNavScrubRef.current;
                      const nav = mobileNavRef.current;
                      const didMove = scrub.moved;
                      scrub.active = false;
                      scrub.moved = false;
                      if (didMove && nav) {
                        delete nav.dataset.scrubbing;
                        nav.style.setProperty('--plip-tab-index', String(mobileTabIndex));
                      }
                    }}
                    className={`plip-mobile-navigation pointer-events-auto relative z-30 grid w-[236px] max-w-full items-center gap-0.5 rounded-[26px] p-1 backdrop-blur-2xl backdrop-saturate-150`}
                  >
                    <span aria-hidden="true" className="pointer-events-none absolute inset-1 sm:inset-1.5">
                      <span className="plip-tab-highlight" />
                    </span>
                    {mobileNavItems.map((item) => {
                      const Icon = item.icon;
                      const active = mobileActiveTab === item.id;
                      return (
                        <button
                          key={item.id}
                          onClick={() => {
                            if (active) {
                              if (scrollActiveViewToTop()) triggerHaptic('selection');
                            } else {
                              triggerHaptic('selection');
                              setActiveTab(item.id);
                            }
                          }}
                          aria-current={active ? 'page' : undefined}
                          className={`relative flex min-h-11 sm:min-h-14 flex-col items-center justify-center gap-1 sm:gap-1.5 rounded-xl sm:rounded-2xl py-1 sm:py-1.5 text-[10px] sm:text-[12px] leading-none transition-colors cursor-pointer ${
                            active
                              ? 'text-[var(--plip-accent)] font-semibold'
                              : 'text-[var(--plip-ink-soft)] font-medium hover:text-[var(--plip-ink)]'
                          }`}
                        >
                          <Icon className="size-[18px] sm:size-[22px]" aria-hidden="true" />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </nav>
                  {/* Speed dial: the extra sections fan out of one round
                      button, the way a phone dialer spreads its keys. */}
                  {drawerNavItems.length > 0 && (
                  <div className="relative shrink-0">
                    {drawerNavItems.map((item, index) => {
                      const Icon = item.icon;
                      const active = activeTab === item.id;
                      // The keys stack straight up from the trigger: the first
                      // one sits right on top of it, each next one one step
                      // further up.
                      const shift = -index * 52;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-label={item.label}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => { setActiveTab(item.id); setMobileDialOpen(false); }}
                          className={`absolute bottom-[calc(100%+8px)] left-1/2 z-[60] flex size-10 cursor-pointer items-center justify-center transition-opacity duration-200 ${
                            mobileDialOpen ? 'pointer-events-auto scale-100 opacity-100' : 'pointer-events-none scale-40 opacity-0'
                          }`}
                          style={{ transform: `translateX(-50%) translateY(${shift}px)` }}
                        >
                          <span className={`flex size-10 items-center justify-center rounded-full shadow-[0_6px_16px_rgba(15,23,42,0.18)] ${
                            active
                              ? 'bg-[var(--plip-accent)] text-white'
                              : 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)]'
                          }`}>
                            <Icon className="size-[18px]" aria-hidden="true" />
                          </span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      aria-label={translate("主导航")}
                      aria-expanded={mobileDialOpen}
                      onClick={() => setMobileDialOpen((open) => !open)}
                      className="plip-mobile-navigation pointer-events-auto relative z-[101] flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-[26px] text-[var(--plip-ink-soft)] backdrop-blur-2xl backdrop-saturate-150 transition active:bg-[var(--plip-surface-hover)]"
                    >
                      <List className="size-5" />
                    </button>
                  </div>
                  )}
                </div>
                </>
                )}
            </div>
          </div>

          {/* iPhone Duo: one floating navigation rail with every section in it.
              The narrow screen parks it in the status column on the right; the
              wide screen moves it to the left edge. */}
          {(foldable.isDuoRightRail || duoWide) && !workspaceBehindReader && (
            <DuoNavRail
              wide={duoWide}
              items={navItems}
              activeTab={activeTab}
              onSelect={(id) => setActiveTab(id as AppTab)}
              isDark={isDark}
              onToggleAppearance={() =>
                handleUpdateSettings({ appAppearance: isDark ? 'light' : 'dark' })
              }
              highlightStyle={duoRailStyle}
            />
          )}
        </div>
      {/* Bookshelf Mind Map Drawer */}
      <Suspense fallback={null}>
        <MotionPresence key={`mind-map-${privateLockRevision}`}>{mindMapTarget && (canReadPrivate || !mindMapTarget.book.isPrivate) && (
          <BookMindMapDrawer
            book={mindMapTarget.book}
            chapters={mindMapTarget.chapters}
            currentChapterIndex={mindMapTarget.book.progress.chapterIndex}
            onJumpChapter={(chIdx) => {
              const bookId = mindMapTarget.book.id;
              setMindMapTarget(null);
              const book = accessibleBooks.find((item) => item.id === bookId);
              if (book) openBook(book, { chapterIndex: chIdx });
            }}
            onClose={() => setMindMapTarget(null)}
            onToast={showToast}
          />
        )}</MotionPresence>
      </Suspense>

      {/* Global ⌘K Command Palette */}
      <Suspense fallback={null}>
        <MotionPresence key={`palette-${privateLockRevision}`}>{commandPaletteOpen && (
          <CommandPalette
            books={accessibleBooks}
            libraryRevision={libraryRevision}
            quickActions={buildCommandRegistry([
              ...collectBuiltinCommands(BUILTIN_PLUGINS, builtinPlugins).map((command) => ({
                id: command.id,
                label: translate(command.label),
                icon: command.icon,
                order: command.order,
                accent: command.accent,
                iconClassName: command.iconClassName,
                onRun: () => openBuiltinPluginTarget(command.target),
              })),
              ...pluginGlobalCommands.map((command) => ({
                id: `plugin-cmd:${command.id}`,
                label: typeof command.label === 'function' ? command.label() : command.label,
                icon: command.icon,
                order: command.order,
                accent: command.accent,
                iconClassName: command.iconClassName,
                onRun: () => { void command.execute(globalCommandContext); },
              })),
              ...sourceEntries.commandPlugins.map((plugin) => ({
                id: `ext-plugin:${plugin.id}`,
                label: resolvePluginDisplayName(plugin, locale),
                icon: plugin.hasBookSearch ? Search : getPluginNavIcon(plugin.id, plugin.iconDataUrl, Layers),
                order: 20,
                onRun: () => {
                  returnToBookshelf();
                  void handleOpenExternalPlugin(plugin);
                },
              })),
              {
                id: 'import',
                label: translate("导入本地书"),
                icon: Plus,
                order: 30,
                onRun: handleTriggerImport,
              },
              {
                id: 'profile',
                order: 50,
                label: READING_STATS_ENABLED ? translate("阅读统计") : translate("设置"),
                icon: READING_STATS_ENABLED ? BarChart3 : Sliders,
                iconClassName: 'text-emerald-500',
                onRun: () => {
                  returnToBookshelf();
                  setActiveTab('profile');
                },
              },
              {
                id: 'appearance',
                label: isDark ? translate("切至日间") : translate("切至深色"),
                icon: isDark ? Sun : Moon,
                iconClassName: isDark ? 'text-amber-400' : 'text-[var(--plip-accent)]',
                order: 60,
                onRun: () => handleUpdateSettings({ appAppearance: isDark ? 'light' : 'dark' }),
              },
            ])}
            readingTheme={activeBookForReader ? settings.theme : undefined}
            activeEdgeVoice={ttsSettings.edgeVoice}
            onClose={() => setCommandPaletteOpen(false)}
            onOpenBook={openBook}
            onListenBook={async (book) => {
              if (!(await openBook(book, {
                chapterIndex: book.progress.chapterIndex,
                blockIndex: book.progress.blockIndex,
              }))) return;
              audiobook.openBookForListening(book, { autoPlay: true });
            }}
            onChangeTheme={(theme) => handleUpdateSettings({ theme })}
            onSelectVoice={(voiceId) => {
              audiobook.setEdgeVoice(voiceId);
              showToast(translate("已切换 AI 主播：{name}", { name: localizeLabel(getEdgeVoiceById(voiceId).name) }));
            }}
          />
        )}</MotionPresence>
      </Suspense>

      {/* The update notice and the task tray both live in the bottom-right
          corner. The notice is the louder of the two, so the tray steps
          aside while it is on screen. */}
      {showUpdateNotice && (
          <Suspense fallback={null}>
            <MacSoftwareUpdate update={macUpdate} notice />
          </Suspense>
        )}
      {showPwaUpdateNotice && (
        <Suspense fallback={null}>
          <WebAppPwaCard pwa={pwa} notice="update" onToast={showToast} />
        </Suspense>
      )}
      {showPwaInstallNotice && (
        <Suspense fallback={null}>
          <WebAppPwaCard pwa={pwa} notice="install" onToast={showToast} />
        </Suspense>
      )}
      {builtinPlugins.ai && PlipAgentComponent && (agentOpen || agentWasOpened) && (
        <PluginErrorBoundary
          pluginId={AI_FEATURE_PLUGIN_ID}
          pluginName={translate('AI 助手')}
          variant={agentPageOpen ? 'page' : 'drawer'}
          resetKey={`${agentOpen ? 'open' : 'closed'}:${activeFeaturePlugins.aiInstalled ? 'ext' : 'builtin'}`}
          onClose={agentPageOpen ? () => setActiveTab('shelf') : closeAgent}
        >
          <DeferredView fallback={renderAgentFallback}>
            <PlipAgentComponent
              open={agentOpen}
              embeddedHost={activeBookForReader && !keepEmbeddedAgent && !agentPageOpen ? null : agentPageHost}
              onClose={closeAgent}
              pageContext={activePageContext}
              launchPayload={agentLaunchPayload}
              onConsumeLaunch={handleConsumeAgentLaunch}
              books={publicBooks}
              annotations={publicAnnotations}
              dailyStats={dailyStats}
              readerSettings={settings}
              aiSettings={aiSettings}
              onOpenAiSettings={openAiSettings}
              onUpdateReaderSettings={handleUpdateSettings}
              onOpenBook={handleOpenBookFromAgent}
              onStartListening={startAgentListening}
              onToggleAudioPlay={audiobook.togglePlay}
              onSetAudioRate={audiobook.setRate}
              onSetEdgeVoice={audiobook.setEdgeVoice}
              onSetAudioEngine={handleSetAgentAudioEngine}
              onSetLocalVoice={audiobook.setLocalVoice}
              onSetSleepTimer={audiobook.setSleepTimer}
              onAnnotationsMutated={refreshAnnotations}
              onToast={showToast}
            />
          </DeferredView>
        </PluginErrorBoundary>
      )}

      {pendingYoutubeOpen && (
        <Suspense fallback={null}>
          <YoutubePreOpenModal
            book={pendingYoutubeOpen.book}
            needsDownload={pendingYoutubeOpen.needsDownload}
            onClose={() => setPendingYoutubeOpen(null)}
            onDownloaded={(bookId) => handleUpdateBook(bookId, { downloadedVideo: true })}
            onSubtitlesReady={async (bookId) => {
              const refreshed = (await getAllBooks().catch(() => null))?.find((b) => b.id === bookId) ?? null;
              if (refreshed) {
                setBooks((prev) => prev.map((b) => (b.id === bookId ? refreshed : b)));
              }
              return refreshed;
            }}
            onEnterReader={(targetBook) => {
              const dest = pendingYoutubeOpen.destination;
              setPendingYoutubeOpen(null);
              void openBook(targetBook, dest, { skipVideoPrecheck: true });
            }}
          />
        </Suspense>
      )}
      <MotionPresence>{activeExternalPlugin && activeExternalPlugin.kind === 'media' && LazyExternalMediaSourceDrawer && (
        <PluginErrorBoundary
          pluginId={activeExternalPlugin.record.manifest.id}
          pluginName={activeExternalPlugin.record.manifest.name}
          variant="drawer"
          resetKey={activeExternalPlugin.record.manifest.version}
          onClose={() => setActiveExternalPlugin(null)}
        >
          <Suspense fallback={null}>
            <LazyExternalMediaSourceDrawer
              key={activeExternalPlugin.record.manifest.id}
              plugin={activeExternalPlugin.record}
              onClose={() => setActiveExternalPlugin(null)}
            onSaveMediaBook={async (parsed, cuesCount) => {
              const entry = pendingBookImport(parsed.meta.title);
              setPendingImports((previous) => [entry, ...previous]);
              try {
                await savePendingBook(entry.id, parsed);
                if (
                  cuesCount === 0
                  && (parsed.meta.youtubeVideoId || parsed.meta.mediaPluginId)
                ) {
                  await prepareTranscript(
                    entry.id,
                    parsed.meta.youtubeVideoId ?? '',
                    parsed.meta.id,
                    parsed.meta.title,
                  );
                }
                await refreshLibrary();
                showToast(translate('已导入媒体《{title}》', { title: parsed.meta.title }));
              } finally {
                removePendingImports([entry.id]);
              }
            }}
            onSaveMediaCollection={async ({ pluginId, sourceUrl, collection, coverDataUrl, selectedItemIds }) => {
              const mappedItems = collection.items.map((item) => ({
                videoId: item.externalId,
                title: item.title,
                thumbnail: item.thumbnail,
                durationSeconds: item.durationSeconds,
                url: item.url,
              }));
              let savedId: string;
              if (pluginId === YOUTUBE_SOURCE_PLUGIN_ID) {
                const kind = collection.kind === 'channel' ? 'channel' as const : 'playlist' as const;
                const col = upsertYoutubePluginCollection(collectionsRef.current, {
                  externalId: collection.externalId,
                  kind,
                  title: collection.title,
                  author: collection.author,
                  cover: coverDataUrl ?? collection.coverUrl,
                  sourceUrl,
                  items: mappedItems,
                });
                const existed = collectionsRef.current.some((item) => item.id === col.id);
                updateCollections((previous) =>
                  existed
                    ? previous.map((item) => (item.id === col.id ? col : item))
                    : [col, ...previous],
                );
                try {
                  await saveCollection(col);
                } catch (error) {
                  if (!existed) {
                    updateCollections((previous) => previous.filter((item) => item.id !== col.id));
                  }
                  throw error;
                }
                savedId = col.id;
              } else {
                const { canonicalPluginCollectionId } = await import('./core/plugins/mediaBookBuilder');
                const now = Date.now();
                const canonicalId = canonicalPluginCollectionId(pluginId, collection.externalId);
                const existing = collectionsRef.current.find((item) => item.id === canonicalId);
                const col: CollectionMeta = {
                  ...(existing ?? { addedAt: now }),
                  id: canonicalId,
                  title: collection.title || existing?.title || collection.externalId,
                  source: 'plugin',
                  sourcePluginId: pluginId,
                  sourceUrl,
                  author: collection.author || existing?.author || undefined,
                  cover: coverDataUrl ?? collection.coverUrl ?? existing?.cover ?? undefined,
                  itemCount: collection.items.length,
                  pendingItems: collectionPendingItems(mappedItems),
                  updatedAt: now,
                };
                updateCollections((previous) =>
                  existing
                    ? previous.map((item) => (item.id === canonicalId ? col : item))
                    : [col, ...previous],
                );
                try {
                  await saveCollection(col);
                } catch (error) {
                  if (!existing) {
                    updateCollections((previous) => previous.filter((item) => item.id !== canonicalId));
                  }
                  throw error;
                }
                savedId = col.id;
              }
              if (selectedItemIds.length > 0) {
                await shelfMediaSourceHost.importCollectionItems(selectedItemIds, savedId);
                showToast(translate('已导入 {count} 个视频', { count: selectedItemIds.length }));
              } else {
                showToast(translate('已导入合集《{title}》', { title: collection.title }));
              }
            }}
            onImportMediaUrl={handleImportWebUrl}
            onToast={showToast}
          />
          </Suspense>
        </PluginErrorBoundary>
      )}</MotionPresence>
      <MotionPresence>{importReport && (
        <Drawer label={translate('导入结果')} descriptionId="book-import-summary" onClose={() => setImportReport(null)}>
          <DrawerHeader title={translate('导入结果')} onClose={() => setImportReport(null)} />
          <p id="book-import-summary" className="px-4 py-3 text-sm text-[var(--plip-ink-soft)] sm:px-5">
            {translate('已导入 {imported}，失败 {failed}', { imported: importReport.imported, failed: importReport.failures.length })}
          </p>
          <ul className="min-h-0 space-y-2 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-5">
            {importReport.failures.map(({ name, reason }, index) => (
              <li key={index} className="rounded-xl p-3 text-sm [overflow-wrap:anywhere]">
                <p className="font-medium">{name}</p>
                <p className="mt-1 text-[var(--plip-ink-soft)]">{reason}</p>
              </li>
            ))}
          </ul>
        </Drawer>
      )}</MotionPresence>
      {/* The desktop tray surfaces shared compute jobs from any device —
          phones dispatch, desktops answer, and the corner pill keeps the
          conversation visible without opening the profile. */}
      {canRunDesktopComputeJobs() && !activeReader && (
        <DesktopTasksTray
          cloudConnected={Boolean(cloudSync.connected)}
          onOpenProfile={handleOpenTasksProfile}
          offsetForNotice={showAnyFloatingNotice}
        />
      )}
      <div role="status" className="sr-only">{toast}</div>
      <PopoverPresence>{toast ? (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed top-[calc(max(12px,env(safe-area-inset-top,0px))+10px)] right-[calc(12px+env(safe-area-inset-right,0px))] left-[calc(12px+env(safe-area-inset-left,0px))] z-[80] flex justify-center pointer-fine:sm:top-14"
        >
          <div dir="auto" tabIndex={-1}
            className={`w-fit max-w-[min(100%,32rem)] max-h-[min(60dvh,24rem)] overflow-y-auto overscroll-contain rounded-2xl bg-[var(--plip-popover-bg)] px-4 py-2 text-start text-[13px] leading-5 font-medium whitespace-pre-wrap text-[var(--plip-popover-text)] shadow-xl [overflow-wrap:anywhere] ${longToast ? 'pointer-events-auto select-text' : ''}`}>
            {toast}
          </div>
        </div>
      ) : null}</PopoverPresence>
    </div>
  );
  return (
    <BuiltinPluginsContext.Provider value={builtinPluginsState}>{appShell}</BuiltinPluginsContext.Provider>
  );
}

export default App;
