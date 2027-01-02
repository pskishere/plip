import { getSubpageExitMs, MotionPresence, ScreenPresence } from './components/common/MotionPresence';
import { PluginErrorBoundary } from './components/common/PluginErrorBoundary';
import { invoke } from '@tauri-apps/api/core';
import { useMacUpdate } from './hooks/useMacUpdate';
import { useAndroidUpdate } from './hooks/useAndroidUpdate';
import { useReleaseUpdateNotice } from './hooks/useReleaseUpdateNotice';
import { isOfflineModelDownloading } from './hooks/useOfflineModelDownload';
import { localModelCoordinator } from './lib/native/localModelResourceGuard';
import { isIosDevice, observeIosKeyboard } from './lib/iosKeyboard';
import { isHandheldDevice } from './lib/mobilePerf';
import { observeFoldableViewport, useFoldableViewport } from './lib/foldable';
import { localizeLabel, syncDocumentLanguage, useLocale, translate } from './lib/i18n';
import {
  armReadingPageHold,
  cancelVideoPlaybackHold,
  desktopReadingVideoBook,
  detachedVideo,
  hideReadingPageBar,
  setDesktopReaderParked,
  showReadingPageBar,
  stopDetachedVideo,
  subscribeDetachedVideo,
  takeParkedReaderClose,
  type DetachedVideoSession,
} from './lib/media/videoBackground';
import { READING_STATS_ENABLED } from './lib/distribution';
import { buildCommandRegistry, splitWorkspaceNav } from './core/plugins/workspaceNav';
import {
  lazy,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import {
  BarChart3,
  BookOpen,
  Layers,
  Moon,
  Plus,
  Search,
  Settings2,
  Sun,
  User,
} from './components/icons/IconfontIcons';
import {
  DEFAULT_AI_SETTINGS,
  resolveDefaultReaderSettings,
  DEFAULT_TTS_SETTINGS,
  type Annotation,
  type BookMeta,
  type BookMetaUpdate,
  type CollectionMeta,
  type DailyReadingStats,
  type ReaderSettings,
} from './types/book';
import {
  deleteAnnotation,
  deleteBook,
  deleteCollection,
  getAiSettings,
  getAllAnnotations,
  getAllBooks,
  getAllCollections,
  getBook,
  getDailyStats,
  addTodayReadingSeconds,
  LOCAL_READING_STATS_KEY,
  migrateLegacyDailyStats,
  getReaderSettings,
  getTtsSettings,
  saveAiSettings,
  saveAnnotation,
  saveCollection,
  saveReaderSettings,
  saveTtsSettings,
  updateBookMeta,
} from './lib/storage/db';
import {
  hasMacOverlayTitlebar,
  hasWindowsCustomTitlebar,
  isTauriApp,
  syncNativeLanguage,
} from './lib/native/tauriBridge';
import {
  NO_DESKTOP_BOOK_CONVERSION,
  readBookConversionSupport,
  type BookConversionSupport,
} from './lib/native/bookConversion';
import { SUPPORTED_EXTENSIONS } from './lib/parsers/bookFormats';
import {
  getEdgeVoiceById,
  narrationVoice,
  resolveSentenceVoice,
  supportsLocalZipVoice,
} from './lib/audio/edgeVoices';
import { getLocalVoiceById, resolveLocalPlaybackVoice } from './lib/audio/localVoices';
import type { TranslationLanguage } from './lib/ai/bookTranslation';
import { useCloudLibrarySync } from './hooks/useCloudLibrarySync';
import { useDesktopTaskAnnouncer } from './hooks/useDesktopTaskAnnouncer';
import { canRunDesktopComputeJobs, clearDesktopComputeJobsForBook } from './lib/media/desktopComputeJobs';
import { useAudiobook, type SleepTimerOption } from './hooks/useAudiobook';
import { maxAudiobookRate } from './lib/audio/iosAudiobook';
import { planSharedVideoCollections } from './lib/collections/collectionSource';
import { usePrivateShelf } from './hooks/usePrivateShelf';
import { usePluginMediaCollectionUpsert } from './hooks/usePluginMediaCollectionUpsert';
import { syncBooksReadingSeconds } from './lib/readingSecondsStore';
import { DeferredView, DeferredViewStatus } from './components/common/DeferredView';
import { deferredTab } from './components/common/deferredTab';
import { KeptPage, PageMotionProvider, type PageMotionDirection } from './components/common/KeptPage';
import { Drawer, DrawerHeader } from './components/common/Drawer';
import { DuoNavRail } from './components/shell/DuoNavRail';
import { BookshelfView } from './components/bookshelf/BookshelfView';
import { FloatingPlayerContext } from './components/audiobook/FloatingPlayerContext';
import { BookAssetRevisionContext } from './components/reader/BookAssetRevisionContext';
import { DISMISS_DRAWER_EVENT, useIosBackGesture } from './hooks/useIosBackGesture';
import { useWorkspaceTabSwipe, type WorkspaceTabSwipePeek } from './hooks/useWorkspaceTabSwipe';
import { isMotionReduced } from './lib/eink';
import { usePersistedSettings, type SettingsChange } from './hooks/usePersistedSettings';
import { usePwa } from './hooks/usePwa';
import { ReaderMotionScreen } from './components/reader/ReaderMotionScreen';
import type { ReaderViewHandle } from './components/reader/ReaderView';
import { VideoMiniPlayer } from './components/reader/VideoMiniPlayer';
import { getReaderExitMs, type BookLaunchOrigin } from './lib/reader/readerExpandMotion';
import { isEphemeralBookId } from './lib/books/ephemeralBook';
import { resolvePluginDisplayName, resolvePluginNavLabel } from './core/plugins/sourceProtocol';
import { resolveShelfSourceEntries } from './core/plugins/sourceEntries';
import {
  getInstalledExternalPluginIdsSync,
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
  useHostOverlays,
  useReaderThemes,
  useWorkspacePages,
  type HostAgentLaunchPayload,
  type HostAgentOverlayBridge,
  type HostAgentPageContext,
  type HostOverlayContext,
} from './core/plugins/hostSlots';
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
} from './appRoutes';
import {
  useReaderPrefetch,
  useReaderWarmup,
  type ActiveReader,
} from './app/readerPrefetch';
import { useBookOpenFlow } from './app/useBookOpenFlow';
import { useBookImportPipeline } from './app/useBookImportPipeline';
import { useWebPageReader } from './app/useWebPageReader';
import { useNoteExport } from './app/useNoteExport';
import { useAppThemeSync } from './app/useAppThemeSync';
import { useAppSystemEffects } from './app/useAppSystemEffects';
import {
  AppDesktopRail,
  AppImportReportModal,
  AppMobileNav,
  AppStatusBanners,
  AppToastOverlay,
  FrozenOverlay,
} from './app/AppNavigationChrome';
import { WindowsTitleBar } from './app/WindowsTitleBar';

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
const MiniPlayerBar = lazy(() =>
  import('./components/audiobook/MiniPlayerBar').then((m) => ({ default: m.MiniPlayerBar })),
);
const MacSoftwareUpdate = lazy(() =>
  import('./components/profile/MacSoftwareUpdate').then((m) => ({ default: m.MacSoftwareUpdate })),
);
const AndroidSoftwareUpdate = lazy(() =>
  import('./components/profile/AndroidSoftwareUpdate').then((m) => ({ default: m.AndroidSoftwareUpdate })),
);
const AppVersionCard = lazy(() =>
  import('./components/profile/AppVersionCard').then((m) => ({ default: m.AppVersionCard })),
);
const WebAppPwaCard = lazy(() =>
  import('./components/profile/WebAppPwaCard').then((m) => ({ default: m.WebAppPwaCard })),
);
const YoutubePreOpenModal = lazy(() =>
  import('./components/bookshelf/YoutubePreOpenModal').then((m) => ({ default: m.YoutubePreOpenModal })),
);
const DesktopTasksTray = lazy(() =>
  import('./components/profile/DesktopTasksTray').then((m) => ({ default: m.DesktopTasksTray })),
);
const LazyDesktopComputeWorkerMount = lazy(() =>
  import('./app/DesktopComputeWorkerMount').then((m) => ({ default: m.DesktopComputeWorkerMount })),
);

const /** Changing this re-attaches the shelf bar after the player module is reloaded. */
VIDEO_BAR_EPOCH = 1;
/** Matches the page-switch animation in motion.css. */
const PAGE_SWITCH_MS = 270;

const EMPTY_DAILY_STATS: DailyReadingStats[] = [];

const [ProfileStatsView, profileTabFallback] = deferredTab(() =>
  import('./components/profile/ProfileStatsView').then((module) => ({ default: module.ProfileStatsView })),
);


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
  const [swipePeek, setSwipePeek] = useState<WorkspaceTabSwipePeek<AppTab> | null>(null);
  const [warmTabsReady, setWarmTabsReady] = useState(false);
  const pageStageRef = useRef<HTMLElement>(null);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const pageMotionTimerRef = useRef<number | null>(null);
  /** Phone speed-dial: the extra sections fan out from one round button. */
  const [mobileDialOpen, setMobileDialOpen] = useState(false);
  const mobileDialRef = useRef<HTMLDivElement>(null);
  const mobileDialTriggerRef = useRef<HTMLButtonElement>(null);
  const closeMobileDial = useCallback((restoreFocus = false) => {
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement
      && mobileDialRef.current?.contains(activeEl)
      && activeEl !== mobileDialTriggerRef.current
    ) {
      if (restoreFocus) mobileDialTriggerRef.current?.focus({ preventScroll: true });
      else activeEl.blur();
    }
    setMobileDialOpen(false);
  }, []);
  const [profileSection, setProfileSection] = useState(readProfileSection);
  const profileSectionRef = useRef(profileSection);
  profileSectionRef.current = profileSection;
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
  const winCustomTitlebar = hasWindowsCustomTitlebar();
  const nativeIosBack = inTauri && isIosDevice();
  const nativeAndroid = inTauri && /\bAndroid\b/i.test(navigator.userAgent);
  const nativeMobileBack = nativeIosBack || nativeAndroid;
  const nativeApple = inTauri && (isIosDevice() || navigator.userAgent.includes('Macintosh'));
  const nativeDocumentImport = nativeApple || nativeAndroid;
  const [toast, setToast] = useState<string | null>(null);
  const longToast = Boolean(toast && (toast.length > 32 || toast.includes('\n')));
  const showToast = useCallback((message: NonNullable<typeof toast>) => {
    setToast(message);
  }, []);

  const privateShelfLockCleanupRef = useRef<(() => void) | null>(null);
  const {
    privateShelfOpen,
    privateAuthPending,
    privateLockRevision,
    canReadPrivate,
    publicBooks,
    publicAnnotations,
    accessibleBooks,
    accessibleAnnotations,
    togglePrivateShelf,
  } = usePrivateShelf({
    nativeApple,
    activeTab,
    books,
    allAnnotations,
    onToast: showToast,
    onLockedRef: privateShelfLockCleanupRef,
  });
  const upsertPluginMediaCollection = usePluginMediaCollectionUpsert(collectionsRef, updateCollections);
  useEffect(() => {
    syncBooksReadingSeconds(books);
  }, [books]);
  const [readingStats, setReadingStats] = useState<{ key: string; days: DailyReadingStats[] } | null>(null);
  const readingStatsKey = LOCAL_READING_STATS_KEY;
  const dailyStats = readingStats && readingStats.key === readingStatsKey ? readingStats.days : EMPTY_DAILY_STATS;

  const [activeReader, setActiveReader] = useState<ActiveReader | null>(null);
  const activeReaderRef = useRef<ActiveReader | null>(null);
  activeReaderRef.current = activeReader;
  const readerOpenSeqRef = useRef(0);
  const readerLaunchOriginRef = useRef<BookLaunchOrigin | null>(null);
  const workspaceStage = useRef<HTMLDivElement>(null);
  const pendingBookUpdate = useRef(Promise.resolve());
  // The reading-page video window stays mounted when the page is dismissed.
  const [readerParked, setReaderParked] = useState(false);
  const readerParkedRef = useRef(false);
  readerParkedRef.current = readerParked;
  const leaveReaderRef = useRef<() => void>(() => {});
  const [ephemeralBook, setEphemeralBook] = useState<BookMeta | null>(null);
  const syncLibraryRef = useRef<(() => Promise<void>) | null>(null);
  const readerViewRef = useRef<ReaderViewHandle>(null);

  const {
    prefetchBookForReader,
    invalidateReaderPrefetch,
    consumeBookOpenData,
  } = useReaderPrefetch(canReadPrivate);

  const {
    openingBook,
    openingStatus,
    downloadProgress,
    bookAssetRevisions,
    setBookAssetRevisions,
    missingBookAssets,
    readerOpenAttempt,
    pendingYoutubeOpen,
    setPendingYoutubeOpen,
    cancelOpenBook,
    updateBookPageFiles,
    openBook,
    openAnnotation,
  } = useBookOpenFlow({
    canReadPrivate,
    activeReaderRef,
    readerParkedRef,
    readerOpenSeqRef,
    readerLaunchOriginRef,
    workspaceStage,
    pendingBookUpdate,
    syncLibraryRef,
    setBooks,
    setActiveReader,
    setReaderParked,
    invalidateReaderPrefetch,
    consumeBookOpenData,
    showToast,
  });

  const navOrderRef = useRef<AppTab[]>([]);
  const railNavRef = useRef<HTMLElement>(null);
  const railIndicatorRef = useRef<HTMLSpanElement>(null);
  const railIndicatorReadyRef = useRef(false);

  const beginPageMotion = useCallback((from: AppTab, to: AppTab) => {
    if (from === to || isMotionReduced()) return;
    const navOrder = navOrderRef.current;
    const fromIdx = navOrder.indexOf(from);
    const toIdx = navOrder.indexOf(to);
    const rank = (tab: AppTab): number => {
      if (tab === 'shelf') return 10;
      if (isPluginPageTab(tab)) return 20;
      if (tab === 'agent') return 30;
      if (tab === 'notes') return 40;
      return 50;
    };
    const direction: PageMotionDirection =
      fromIdx >= 0 && toIdx >= 0
        ? (toIdx < fromIdx ? 'back' : 'forward')
        : (rank(to) < rank(from) ? 'back' : 'forward');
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
      if (activeReaderRef.current) leaveReaderRef.current();
    };
    redirectUnavailableRoute();
    window.addEventListener('hashchange', handleNavigation);
    return () => {
      readerOpenAttempt.current = null;
      if (pageMotionTimerRef.current !== null) window.clearTimeout(pageMotionTimerRef.current);
      window.removeEventListener('hashchange', handleNavigation);
    };
  }, [beginPageMotion, cancelOpenBook]);

  const setActiveTab = useCallback((
    tab: AppTab,
    section?: 'stats' | 'settings',
    panel?: AiSettingsPanel,
    options?: { animate?: boolean },
  ) => {
    const resolvedTab: AppTab =
      isPluginPageTab(tab) || isTabEnabledByBuiltinPlugins(tab, builtinPluginsRef.current, BUILTIN_PLUGINS)
        ? tab
        : 'shelf';
    cancelOpenBook();
    if (resolvedTab === 'profile') {
      const next = !READING_STATS_ENABLED
        ? 'settings'
        : (section ?? (activeTabRef.current === 'profile' ? profileSectionRef.current : 'settings'));
      if (activeTabRef.current === 'profile' && !panel) {
        closeSettingsSubpageRef.current?.();
      }
      const hash = next === 'settings' ? '#/profile/settings' + (panel ? '/' + panel : '') : '#/profile';
      if (window.location.hash !== hash) window.history.pushState(null, '', hash);
      profileSectionRef.current = next;
      setProfileSection(next);
      setAiSettingsPanel(panel);
    } else if (readAppTab() !== resolvedTab) {
      window.history.pushState(null, '', tabToHash(resolvedTab));
    }
    if (options?.animate === false) {
      if (pageMotionTimerRef.current !== null) {
        window.clearTimeout(pageMotionTimerRef.current);
        pageMotionTimerRef.current = null;
      }
      setLeavingPage(null);
    } else {
      beginPageMotion(activeTabRef.current, resolvedTab);
    }
    setActiveExternalPlugin(null);
    activeTabRef.current = resolvedTab;
    setActiveTabState(resolvedTab);
  }, [beginPageMotion, cancelOpenBook]);

  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [agentDrawerOpen, setAgentDrawerOpen] = useState(false);
  const [agentPageHost, setAgentPageHost] = useState<HTMLDivElement | null>(null);
  const [agentWasOpened, setAgentWasOpened] = useState(false);
  const [agentLaunchPayload, setAgentLaunchPayload] = useState<HostAgentLaunchPayload | null>(null);
  const agentLaunchSeqRef = useRef(0);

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
  const defaultReaderSettings = useMemo(() => resolveDefaultReaderSettings(isHandheldDevice()), []);
  const [settings, persistReaderSettings] = usePersistedSettings(
    defaultReaderSettings, getReaderSettings, saveReaderSettings, reportSettingsError,
  );
  const handleUpdateSettings = useCallback(
    (update: SettingsChange<ReaderSettings>) => {
      persistReaderSettings((current) => {
        const patch = typeof update === 'function' ? update(current) : update;
        const synced: Partial<ReaderSettings> = { ...patch };
        if (patch.appAppearance) {
          synced.theme = patch.appAppearance;
          if (!Object.hasOwn(patch, 'customThemeId')) synced.customThemeId = undefined;
        } else if (patch.theme === 'light' || patch.theme === 'dark') {
          synced.appAppearance = patch.theme;
        }
        return synced;
      });
    },
    [persistReaderSettings],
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
    const duration = longToast ? Math.min(6_000, 3_200 + Math.max(0, toast.length - 32) * 35) : 2_000;
    const id = window.setTimeout(() => setToast(null), duration);
    return () => window.clearTimeout(id);
  }, [longToast, toast]);

  const paperStage = useRef<HTMLDivElement>(null);
  const readerFlightHost = useRef<HTMLDivElement>(null);
  const readerOpen = Boolean(activeReader && !readerParked);

  useEffect(() => {
    if (!winCustomTitlebar) return;
    const root = document.documentElement;
    if (readerOpen) {
      root.dataset.winReaderOpen = '';
    } else {
      delete root.dataset.winReaderOpen;
    }
    return () => {
      delete root.dataset.winReaderOpen;
    };
  }, [readerOpen, winCustomTitlebar]);

  // Ensure a hot-reload or leaving the reader never leaves an orphaned native child WebView over the bookshelf.
  useEffect(() => {
    if (!inTauri || readerOpen) return;
    void invoke('hide_reader_webview', { destroy: true }).catch(() => {});
  }, [inTauri, readerOpen]);
  const isSettingsStage = activeTab === 'profile' && profileSection === 'settings';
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
      && getInstalledExternalPluginIdsSync() !== undefined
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
  useAppThemeSync({
    settings,
    registeredReaderThemes,
    readerOpen,
    activeReaderBookId: activeReader?.bookId,
    isSettingsStage,
    paperStage,
    workspaceStage,
  });

  const annotationReadVersion = useRef(0);
  const refreshAnnotations = useCallback(async () => {
    invalidateReaderPrefetch();
    const version = ++annotationReadVersion.current;
    const annotations = await getAllAnnotations();
    if (annotationReadVersion.current === version) setAllAnnotations(annotations);
  }, [invalidateReaderPrefetch]);

  const refreshLibrary = useCallback(async () => {
    invalidateReaderPrefetch();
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
        await Promise.all(shared.save.map((collection) => saveCollection(collection)));
        await Promise.all([
          ...shared.bookCollections.map((patch) =>
            updateBookMeta(patch.bookId, { collectionIds: patch.collectionIds }),
          ),
          ...shared.removeIds.map((id) => deleteCollection(id)),
        ]);
      }
      collectionsRef.current = shelfCollections;
      setBooks(shelfBooks);
      setCollections(shelfCollections);
      setLibraryRevision(revision => revision + 1);
      setLibraryStatus('ready');
    });
    pendingBookUpdate.current = bookLoad.catch(() => {});
    await Promise.all([bookLoad, refreshAnnotations()]);
  }, [invalidateReaderPrefetch, refreshAnnotations]);

  const {
    importing,
    setImporting,
    importBusy,
    nativePickerPending,
    importReport,
    setImportReport,
    pendingImports,
    setPendingImports,
    isDraggingFile,
    setIsDraggingFile,
    fileInputRef,
    updatePendingImport,
    removePendingImports,
    prepareTranscript,
    savePendingBook,
    handleImportFiles,
    handleTriggerImport,
    handleImportCloudBook,
    shelfMediaSourceHost,
  } = useBookImportPipeline({
    inTauri,
    nativeApple,
    nativeIosBack,
    nativeDocumentImport,
    libraryStatus,
    importSupport,
    collectionsRef,
    pendingBookUpdate,
    setBooks,
    setLibraryRevision,
    setLibraryStatus,
    updateCollections,
    refreshLibrary,
    openBook,
    showToast,
  });

  const {
    openWebPageUrl,
    handleSaveSourceAsNewBook,
    handleAppendSourceChapter,
    handleImportWebUrl,
    handleImportAgentWebArticle,
    handleOpenWebUrlFromAgent,
  } = useWebPageReader({
    activeReader,
    activeReaderRef,
    booksRef,
    readerParkedRef,
    readerOpenSeqRef,
    readerLaunchOriginRef,
    leaveReaderRef,
    importBusyRef: importBusy,
    setEphemeralBook,
    setReaderParked,
    setActiveReader,
    setBooks,
    setBookAssetRevisions,
    setPendingImports,
    setImporting,
    setAgentDrawerOpen,
    updatePendingImport,
    removePendingImports,
    savePendingBook,
    prepareTranscript,
    upsertPluginMediaCollection,
    refreshLibrary,
    openBook,
    showToast,
  });

  const {
    noteExportTargets,
    handleExportBookNotesToPlugin,
    handleExportBookNotes,
  } = useNoteExport({
    externalPlugins,
    locale,
    showToast,
  });

  const returnToBookshelf = useCallback(() => {
    cancelOpenBook();
    const closedBookId = activeReaderRef.current?.bookId;
    if (closedBookId) invalidateReaderPrefetch(closedBookId);
    const held = desktopReadingVideoBook();
    if (held && activeReaderRef.current?.bookId === held) {
      armReadingPageHold();
      setReaderParked(true);
      void refreshAnnotations().catch(error => console.error('Could not reload annotations', error));
      return;
    }
    cancelVideoPlaybackHold();
    setReaderParked(false);
    setActiveReader(null);
    void refreshAnnotations().catch(error => console.error('Could not reload annotations', error));
  }, [cancelOpenBook, invalidateReaderPrefetch, refreshAnnotations]);
  leaveReaderRef.current = returnToBookshelf;
  useLayoutEffect(() => {
    setDesktopReaderParked(readerParked);
    return () => setDesktopReaderParked(false);
  }, [readerParked]);

  const [settingsSubpage, setSettingsSubpage] = useState<string | null>(null);
  const handleSettingsSubpageChange = useCallback((subpage: string | null) => {
    setSettingsSubpage(subpage);
    if (subpage === null) setAiSettingsPanel(undefined);
  }, []);
  const closeSettingsSubpageRef = useRef<(() => void) | null>(null);
  const [openCollectionId, setOpenCollectionId] = useState<string | null>(null);
  const closeCollectionRef = useRef<(() => void) | null>(null);
  const [openPluginSubpageId, setOpenPluginSubpageId] = useState<string | null>(null);
  const closePluginSubpageRef = useRef<(() => void) | null>(null);
  const handlePluginSubpageChange = useCallback((pluginId: string, open: boolean) => {
    setOpenPluginSubpageId((current) => (open ? pluginId : (current === pluginId ? null : current)));
  }, []);
  const activeSettingsSubpage = activeTab === 'profile' && Boolean(settingsSubpage);
  const activePluginSubpage = Boolean(
    openPluginSubpageId && activeTab === pluginTabId(openPluginSubpageId),
  );
  const profileSubpage = READING_STATS_ENABLED && activeTab === 'profile' && profileSection === 'settings';
  const activeMediaSourceOverlay = Boolean(activeExternalPlugin && activeExternalPlugin.kind === 'media');
  const backRoute = activeReader && !readerParked ? `reader:${activeReader.bookId}`
    : activeMediaSourceOverlay ? `media-source:${activeExternalPlugin?.record.manifest.id}`
      : activePluginSubpage ? `plugin-subpage:${openPluginSubpageId}`
        : activeSettingsSubpage ? `profile-settings:${settingsSubpage}`
          : profileSubpage ? 'profile-settings'
            : activeTab === 'shelf' && openCollectionId ? `collection:${openCollectionId}` : '';

  const androidNonStackBackActive = Boolean(
    mobileDialOpen || importReport || commandPaletteOpen || activeMediaSourceOverlay || agentDrawerOpen || activeTab !== 'shelf',
  );
  useIosBackGesture(backRoute, () => readerViewRef.current?.isLeavingReader() ?? true, () => {
    if (activeReader && !readerParked) {
      if (readerViewRef.current) readerViewRef.current.goBack();
      else returnToBookshelf();
    } else if (activeMediaSourceOverlay) {
      setActiveExternalPlugin(null);
    } else if (activePluginSubpage) {
      closePluginSubpageRef.current?.();
    } else if (activeSettingsSubpage) {
      closeSettingsSubpageRef.current?.();
    } else if (profileSubpage) {
      setActiveTab('profile', 'stats');
    } else if (openCollectionId) {
      closeCollectionRef.current?.();
    }
  }, () => androidNonStackBackActive, () => {
    if (activeReaderRef.current && !readerParkedRef.current) armReadingPageHold();
  }, androidNonStackBackActive);

  const handleAndroidBack = useEffectEvent(() => {
    const topDrawer = Array.from(document.querySelectorAll<HTMLElement>('[data-app-drawer]')).at(-1);
    if (topDrawer) {
      topDrawer.dispatchEvent(new Event(DISMISS_DRAWER_EVENT));
      return true;
    }
    if (mobileDialOpen) {
      closeMobileDial();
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
    if (activeMediaSourceOverlay) {
      setActiveExternalPlugin(null);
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
    if (activePluginSubpage) {
      closePluginSubpageRef.current?.();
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
    invalidateReaderPrefetch();
    setLibraryStatus('loading');
    void refreshLibrary().catch(() => {
      setLibraryStatus((status) => status === 'ready' ? status : 'error');
    });
  }, [invalidateReaderPrefetch, refreshLibrary]);

  useEffect(loadLibrary, [loadLibrary]);

  useEffect(() => {
    const onBookCreated = () => {
      void refreshLibrary();
    };
    window.addEventListener('plip:library-book-created', onBookCreated);
    return () => window.removeEventListener('plip:library-book-created', onBookCreated);
  }, [refreshLibrary]);

  const handleUpdateBook = useCallback((bookId: string, update: BookMetaUpdate) => {
    invalidateReaderPrefetch(bookId);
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
      if (updated) {
        startTransition(() => {
          setBooks(prev => prev.map(book => book.id === bookId ? updated : book));
        });
      }
    }).catch(error => console.error('Could not update the book', error));
  }, [invalidateReaderPrefetch]);

  const handleDeleteCollection = useCallback((collectionId: string) => {
    updateCollections(previous => previous.filter(collection => collection.id !== collectionId));
    setBooks(previous => previous.map(book => (
      (book.collectionIds ?? []).includes(collectionId)
        ? { ...book, collectionIds: (book.collectionIds ?? []).filter(id => id !== collectionId) }
        : book
    )));
    pendingBookUpdate.current = pendingBookUpdate.current.then(async () => {
      await deleteCollection(collectionId);
    }).catch(error => console.error('Could not delete the collection', error));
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
    pendingBookUpdate.current = pendingBookUpdate.current.then(async () => {
      await updateBookMeta(bookId, { collectionIds: targetIds });
    }).catch(error => console.error('Could not update the collection membership', error));
  }, []);

  const handleAudioBookProgress = useCallback(
    (targetBook: BookMeta, chapterIdx: number, blockIdx: number) => {
      if (activeReaderRef.current?.bookId === targetBook.id) return;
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
    [handleUpdateBook]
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
  useEffect(() => {
    localModelCoordinator.setDefaultToast(showToast);
    return () => localModelCoordinator.setDefaultToast(null);
  }, [showToast]);
  const listeningBookId = audiobook.book?.id;
  const { openBookForListening, stop: stopListening } = audiobook;
  // Safe background auto-sync runs both on the bookshelf and while reading:
  // ReaderView preserves the user's live scroll position and shows a Kindle-style
  // prompt if another device advanced further. Only defer during active imports
  // or initial open/load transitions.
  const canAutoSync = Boolean(
    !openingBook && !importing && !pendingImports.length &&
    audiobook.status !== 'loading'
  );
  const cloudSync = useCloudLibrarySync(
    handleCloudLibraryChanged,
    canAutoSync,
  );
  syncLibraryRef.current = async () => {
    await cloudSync.sync(true, false);
  };
  const handleDesktopComputeSyncNow = useCallback(
    (bookId?: string) =>
      cloudSync.sync(false, false, bookId ? { targetBookIds: [bookId] } : undefined),
    [cloudSync.sync],
  );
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
  const fallbackReleaseCheckEnabled =
    macUpdate.resolved && androidUpdate.resolved && !macUpdate.canUpdate && !androidUpdate.info?.canUpdate && !pwa.supported;
  const releaseNotice = useReleaseUpdateNotice(fallbackReleaseCheckEnabled);
  const hasAppUpdate =
    macUpdate.hasUpdate || androidUpdate.hasUpdate || pwa.updateAvailable || releaseNotice.hasUpdate;

  privateShelfLockCleanupRef.current = () => {
    invalidateReaderPrefetch();
    cancelOpenBook(books.filter((book) => book.isPrivate).map((book) => book.id));
    const closingPrivateReader = Boolean(
      activeReaderRef.current && books.find((book) => book.id === activeReaderRef.current?.bookId)?.isPrivate,
    );
    if (closingPrivateReader) setReaderParked(false);
    setActiveReader((reader) => (books.find((book) => book.id === reader?.bookId)?.isPrivate ? null : reader));
    if (detachedVideo()?.privateBook) stopDetachedVideo();
    if (audiobook.book?.isPrivate) audiobook.stop();
  };

  const startAgentListening = useCallback(async (book: BookMeta, chapterIndex?: number) => {
    if (!(await openBook(book, { chapterIndex: chapterIndex ?? book.progress.chapterIndex }))) {
      return { error: translate("无法加载书籍正文。") };
    }
    return audiobook.openBookForListening(book, { chapterIndex, autoPlay: true });
  }, [audiobook.openBookForListening, openBook]);

  const dropLocalBooks = useCallback(
    async (ids: string[]) => {
      if (!ids.length) return;
      const idSet = new Set(ids);
      cancelOpenBook(ids);
      for (const id of ids) invalidateReaderPrefetch(id);
      if (activeReaderRef.current && idSet.has(activeReaderRef.current.bookId)) {
        setReaderParked(false);
        setActiveReader(null);
      }
      setBooks((prev) => prev.filter((book) => !idSet.has(book.id)));
      let firstError: unknown = null;
      try {
        for (const id of ids) {
          if (listeningBookId === id) stopListening();
          void import('./lib/ai/wholeBookTranslationManager')
            .then((m) => m.wholeBookTranslationManager.cancelBook(id))
            .catch(() => {});
          try {
            await deleteBook(id);
          } catch (error) {
            if (!firstError) firstError = error;
          }
          await clearDesktopComputeJobsForBook(id).catch(() => {});
        }
      } finally {
        await refreshLibrary();
      }
      if (firstError) throw firstError;
    },
    [listeningBookId, stopListening, cancelOpenBook, invalidateReaderPrefetch, refreshLibrary]
  );

  const handleDeleteBooks = useCallback(
    async (ids: string[]) => {
      if (!ids.length) return;
      const snapshot = booksRef.current;
      try {
        await dropLocalBooks(ids);
      } catch (error) {
        console.error('Failed to delete books:', error);
        showToast(translate('删除失败，请稍后重试。'));
        return;
      }
      const shared = ids.filter((id) => !snapshot.some((book) => book.id === id && book.isPrivate));
      const privateDeleted = ids.filter((id) => snapshot.some((book) => book.id === id && book.isPrivate));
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
    [dropLocalBooks, showToast]
  );

  useEffect(() => {
    const onPeerRemoved = (ev: Event) => {
      const snapshot = booksRef.current;
      const ids = ((ev as CustomEvent<{ bookIds?: string[] }>).detail?.bookIds ?? [])
        .filter((id) => !snapshot.some((book) => book.id === id && book.isPrivate));
      void dropLocalBooks(ids).catch(() => {});
    };
    window.addEventListener('plip:peer-books-removed', onPeerRemoved);
    return () => window.removeEventListener('plip:peer-books-removed', onPeerRemoved);
  }, [dropLocalBooks]);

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
  const [openOverlayIds, setOpenOverlayIds] = useState<ReadonlySet<string>>(() => new Set());
  const openHostOverlay = useCallback((overlayId: string) => {
    if (!overlayId) return;
    setOpenOverlayIds((prev) => {
      if (prev.has(overlayId)) return prev;
      const next = new Set(prev);
      next.add(overlayId);
      return next;
    });
  }, []);
  const closeHostOverlay = useCallback((overlayId: string) => {
    if (!overlayId) return;
    setOpenOverlayIds((prev) => {
      if (!prev.has(overlayId)) return prev;
      const next = new Set(prev);
      next.delete(overlayId);
      return next;
    });
  }, []);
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
    // `readingSeconds` updates live inside `ReaderTopBar` via `readingSecondsStore`
    // so the 60s timer never forces a full `ReaderView` re-render.
    activeBookForReader?.finished,
  ]);
  const ReaderView = activeReader?.View;
  const workspaceBehindReader = Boolean(activeBookForReader) && !readerParked;
  const readerBookIsPrivate = Boolean(workspaceBehindReader && activeBookForReader?.isPrivate);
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
      coverDataUrl: readerBook.coverDataUrl,
      privateBook: Boolean(readerBook.isPrivate),
    });
    // Progress ticks replace the book object. The bar only needs the name.
    // The epoch is here so a hot reload re-runs this: the player module is
    // replaced without the shelf hearing it, and the bar would stay missing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readerParked, readerBook?.id, readerBook?.title, readerBook?.author, readerBook?.isPrivate, VIDEO_BAR_EPOCH]);
  const embeddedAgentOpen = (activeTab === 'agent' || swipePeek?.tab === 'agent') && Boolean(agentPageHost);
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
    if (readerBookIsPrivate && agentDrawerOpen) {
      setAgentDrawerOpen(false);
    }
  }, [agentDrawerOpen, readerBookIsPrivate]);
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

  const closeAgent = useCallback(() => {
    if (workspaceBehindReader) {
      setAgentDrawerOpen(false);
      return;
    }
    setAgentDrawerOpen(false);
    setActiveTab('shelf');
  }, [workspaceBehindReader, setActiveTab]);

  const openAiSettings = useCallback((panel: AiSettingsPanel = 'chat') => {
    if (workspaceBehindReader) returnToBookshelf();
    setAgentDrawerOpen(false);
    setActiveTab('profile', 'settings', panel);
  }, [workspaceBehindReader, returnToBookshelf, setActiveTab]);

  const renderAgentFallback = useCallback((failed: boolean) => {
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
      ? createPortal(
          <DeferredViewStatus failed={failed} onBack={closeAgent} delayMs={150} />,
          agentPageHost,
        )
      : null;
  }, [activeBookForReader, agentOpen, agentPageHost, agentPageOpen, closeAgent, keepEmbeddedAgent]);

  const shelfCount = books.length || undefined;
  const notesCount = accessibleAnnotations.length || undefined;
  const navSlots = useMemo(() => {
    const navBadges: Partial<Record<AppTab, number>> = {
      shelf: shelfCount,
      notes: notesCount,
    };
    const registeredPageTabIds = new Set(registeredWorkspacePages.map((page) => page.tabId));
    return splitWorkspaceNav<AppTab, ComponentType<PluginGlyphProps>>([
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
      {
        id: 'profile',
        label: translate(READING_STATS_ENABLED ? "我的" : "设置"),
        icon: READING_STATS_ENABLED ? User : Settings2,
        order: 50,
        priority: 'primary',
        dot: hasAppUpdate,
      },
    ], { maxPrimary: 4 });
  }, [
    builtinPlugins,
    hasAppUpdate,
    locale,
    notesCount,
    registeredWorkspacePages,
    shelfCount,
    sourceEntries.navBookPlugins,
  ]);
  const navItems = navSlots.all;
  navOrderRef.current = navItems.map((item) => item.id);
  const railNavKey = navOrderRef.current.join(',');
  // Constrained phone tab bars render primary items; secondary and excess items overflow to the drawer.
  const mobileNavItems = navSlots.primary;
  const drawerNavItems = navSlots.overflow;

  // Pre-warm primary tab shells and the Settings chunk during idle time so the
  // very first horizontal tab-swipe or tap renders immediately with zero hitch.
  useEffect(() => {
    if (libraryStatus !== 'ready' || warmTabsReady) return;
    const warm = () => {
      void import('./components/profile/ProfileStatsView').catch(() => {});
      setWarmTabsReady(true);
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(warm, { timeout: 900 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 650);
    return () => window.clearTimeout(timer);
  }, [libraryStatus, warmTabsReady]);

  const swipeTabs = useMemo<AppTab[]>(() => {
    const primaryIds = mobileNavItems.map((item) => item.id);
    if (primaryIds.includes(activeTab)) return primaryIds;
    return navItems.map((item) => item.id);
  }, [activeTab, mobileNavItems, navItems]);

  const handleSwipeCommitTab = useCallback((tab: AppTab) => {
    setActiveTab(tab, undefined, undefined, { animate: false });
  }, [setActiveTab]);

  const tabSwipeDisabled = Boolean(
    workspaceBehindReader
    || backRoute
    || foldable.isDuoRightRail
    || duoWide
    || commandPaletteOpen
    || agentDrawerOpen
    || mobileDialOpen
    || importReport
    || pendingYoutubeOpen
    || openOverlayIds.size > 0,
  );

  useWorkspaceTabSwipe({
    stageRef: pageStageRef,
    tabs: swipeTabs,
    activeTab,
    disabled: tabSwipeDisabled,
    onPeekTab: setSwipePeek,
    onCommitTab: handleSwipeCommitTab,
  });
  const mobileDialShouldCollapse =
    drawerNavItems.length === 0
    || foldable.isDuoRightRail
    || duoWide
    || workspaceBehindReader
    || commandPaletteOpen
    || agentDrawerOpen
    || Boolean(importReport)
    || Boolean(pendingYoutubeOpen)
    || Boolean(activeExternalPlugin);
  // The Duo rail lists every section, so the highlight follows the section
  // that is actually open.
  const duoRailIndex = navItems.findIndex((item) => item.id === activeTab);
  const duoRailStyle = {
    '--plip-tab-count': navItems.length,
    '--plip-tab-index': duoRailIndex < 0 ? 0 : duoRailIndex,
    '--plip-tab-highlight-hidden': duoRailIndex < 0 ? '1' : '0',
  } as CSSProperties;

  const activePageContext = useMemo<HostAgentPageContext>(() => {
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
        label: translate(READING_STATS_ENABLED ? "我的" : "设置"),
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
  }, [audiobook.rate, audiobook.setRate]);

  const handleCycleMiniSleep = useCallback(() => {
    const order: SleepTimerOption[] = [0, -1, 10, 20, 30, 60];
    const idx = order.indexOf(audiobook.sleepTimer);
    const next = order[(idx + 1) % order.length];
    audiobook.setSleepTimer(next);
  }, [audiobook.sleepTimer, audiobook.setSleepTimer]);

  const [videoPlayback, setVideoPlayback] = useState<DetachedVideoSession | null>(null);
  const audiobookActiveRef = useRef(Boolean(audiobook.book));
  audiobookActiveRef.current = Boolean(audiobook.book);
  const audiobookStopRef = useRef(audiobook.stop);
  audiobookStopRef.current = audiobook.stop;
  useEffect(() => {
    if (audiobook.book && detachedVideo()) {
      stopDetachedVideo();
    }
  }, [audiobook.book]);
  useEffect(() => subscribeDetachedVideo((session) => {
    if (session && audiobookActiveRef.current) {
      audiobookStopRef.current();
    }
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

  // Warm the ReaderView chunk and top recently read books during idle time so opening a book feels instantaneous.
  const shouldWarmReader = libraryStatus === 'ready' && activeTab === 'shelf' && !activeReader && accessibleBooks.length > 0;
  useReaderWarmup({ shouldWarmReader, accessibleBooks, prefetchBookForReader });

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

  const localTtsSupported = !isHandheldDevice() && audiobook.localTtsStatus.supported;
  const localTtsModelVariant = localTtsSupported
    ? (audiobook.localTtsStatus.modelVariant ?? ttsSettings.localModelVariant ?? 'fp32')
    : (ttsSettings.localModelVariant ?? 'fp32');

  const activeVoiceName = useMemo(() => {
    const effectiveLang = audiobook.effectiveLanguage;
    const sentenceText = audiobook.currentSentence?.text;
    const useLocal =
      ttsSettings.engine === 'local_zipvoice' &&
      supportsLocalZipVoice(effectiveLang, sentenceText, localTtsModelVariant);
    if (useLocal) {
      const localId = resolveLocalPlaybackVoice(ttsSettings, effectiveLang, sentenceText, localTtsModelVariant);
      const localLabel = localizeLabel(getLocalVoiceById(localId, ttsSettings.customLocalVoices).name);
      return localTtsSupported ? `${translate("本机")} · ${localLabel}` : localLabel;
    }
    const edgeId = sentenceText
      ? resolveSentenceVoice(ttsSettings.edgeVoice, sentenceText, effectiveLang)
      : narrationVoice(ttsSettings.edgeVoice, effectiveLang);
    return localizeLabel(getEdgeVoiceById(edgeId).name);
  }, [
    locale,
    audiobook.effectiveLanguage,
    audiobook.currentSentence?.text,
    localTtsSupported,
    localTtsModelVariant,
    ttsSettings,
  ]);

  const readerHasFloatingPlayer = Boolean(activeBookForReader && showMiniPlayer && audiobook.book);
  const readerFloatingPlayer = useMemo(() => (
    readerHasFloatingPlayer && audiobook.book ? (
      <Suspense fallback={null}>
        <MiniPlayerBar
          book={audiobook.book}
          chapterIndex={audiobook.chapterIndex}
          chapterTitle={audiobook.currentChapter?.title ?? ''}
          currentSentence={audiobook.currentSentence}
          voiceName={activeVoiceName}
          ttsSettings={ttsSettings}
          localTtsSupported={localTtsSupported}
          localTtsReady={audiobook.localTtsStatus.ready}
          localTtsModelVariant={localTtsModelVariant}
          localTtsQwen3Supported={Boolean(audiobook.localTtsStatus.qwen3Supported)}
          localTtsInstalledVariants={audiobook.localTtsStatus.installedVariants}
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
          onSelectLocalQuality={audiobook.setLocalQuality}
          onSwitchNarrationLanguage={audiobook.switchNarrationLanguage}
          onStop={audiobook.stop}
        />
      </Suspense>
    ) : null
  ), [
    readerHasFloatingPlayer,
    audiobook.book,
    audiobook.chapterIndex,
    audiobook.currentChapter?.title,
    audiobook.currentSentence,
    activeVoiceName,
    ttsSettings,
    localTtsSupported,
    audiobook.localTtsStatus.ready,
    audiobook.localTtsStatus.qwen3Supported,
    audiobook.localTtsStatus.installedVariants,
    localTtsModelVariant,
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
    audiobook.setLocalQuality,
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

  const handleRefreshShelf = useCallback(async () => {
    if (cloudSync.connected) await cloudSync.sync(true);
    else await refreshLibrary();
  }, [cloudSync.connected, cloudSync.sync, refreshLibrary]);

  const handleLibraryRestored = useCallback(() => {
    void refreshLibrary();
  }, [refreshLibrary]);

  const handleAppearanceChange = useCallback(
    (appAppearance: 'light' | 'dark') => handleUpdateSettings({ appAppearance }),
    [handleUpdateSettings],
  );
  const handleAccentChange = useCallback(
    (accent: typeof settings.accent) => handleUpdateSettings({ accent }),
    [handleUpdateSettings],
  );
  const handleShellPaletteChange = useCallback(
    (shellPalette: typeof settings.shellPalette) => handleUpdateSettings({ shellPalette }),
    [handleUpdateSettings],
  );
  const handleShellAuraChange = useCallback(
    (shellAura: typeof settings.shellAura) => handleUpdateSettings({ shellAura }),
    [handleUpdateSettings],
  );
  const handleShellLayoutChange = useCallback(
    (shellLayout: typeof settings.shellLayout) => handleUpdateSettings({ shellLayout }),
    [handleUpdateSettings],
  );

  const handleOpenTasksProfile = useCallback(() => setActiveTab('profile', 'settings', 'tasks'), [setActiveTab]);
  const [hasLocalWholeBookTranslation, setHasLocalWholeBookTranslation] = useState(false);
  useEffect(() => {
    const onChanged = (ev: Event) => {
      const activeCount = (ev as CustomEvent<{ activeCount?: number }>).detail?.activeCount;
      setHasLocalWholeBookTranslation(typeof activeCount === 'number' ? activeCount > 0 : true);
    };
    window.addEventListener('plip:whole-book-translation-changed', onChanged);
    return () => window.removeEventListener('plip:whole-book-translation-changed', onChanged);
  }, []);
  const handleOpenBookById = useCallback((bookId: string) => {
    const target = books.find((item) => item.id === bookId);
    if (target) void openBook(target);
  }, [books, openBook]);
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
  const handleExitAgentPage = useCallback(() => setActiveTab('shelf'), [setActiveTab]);
  const agentEmbeddedHost = activeBookForReader && !keepEmbeddedAgent && !agentPageOpen
    ? null
    : agentPageHost;
  const hostAgentOverlay = useMemo<HostAgentOverlayBridge>(
    () => ({
      open: agentOpen,
      mounted: agentOpen || agentWasOpened,
      pageOpen: agentPageOpen,
      embeddedHost: agentEmbeddedHost,
      onClose: closeAgent,
      onExitPage: handleExitAgentPage,
      renderFallback: renderAgentFallback,
      pageContext: activePageContext,
      launchPayload: agentLaunchPayload,
      onConsumeLaunch: handleConsumeAgentLaunch,
      books: publicBooks,
      annotations: publicAnnotations,
      dailyStats,
      readerSettings: settings,
      aiSettings,
      onOpenAiSettings: openAiSettings,
      onUpdateReaderSettings: handleUpdateSettings,
      onOpenBook: handleOpenBookFromAgent,
      onOpenWebUrl: handleOpenWebUrlFromAgent,
      onStartListening: startAgentListening,
      onToggleAudioPlay: audiobook.togglePlay,
      onSetAudioRate: audiobook.setRate,
      onSetEdgeVoice: audiobook.setEdgeVoice,
      onSetAudioEngine: handleSetAgentAudioEngine,
      onSetLocalVoice: audiobook.setLocalVoice,
      onSetSleepTimer: audiobook.setSleepTimer,
      onImportBook: handleImportCloudBook,
      onImportWebArticle: handleImportAgentWebArticle,
      onAnnotationsMutated: refreshAnnotations,
      onToast: showToast,
    }),
    [
      activePageContext,
      agentEmbeddedHost,
      agentLaunchPayload,
      agentOpen,
      agentPageOpen,
      agentWasOpened,
      aiSettings,
      audiobook.setEdgeVoice,
      audiobook.setLocalVoice,
      audiobook.setRate,
      audiobook.setSleepTimer,
      audiobook.togglePlay,
      closeAgent,
      dailyStats,
      handleConsumeAgentLaunch,
      handleExitAgentPage,
      handleImportAgentWebArticle,
      handleImportCloudBook,
      handleOpenBookFromAgent,
      handleOpenWebUrlFromAgent,
      handleSetAgentAudioEngine,
      handleUpdateSettings,
      openAiSettings,
      publicAnnotations,
      publicBooks,
      refreshAnnotations,
      renderAgentFallback,
      settings,
      showToast,
      startAgentListening,
    ],
  );
  const hostOverlayContext = useMemo<HostOverlayContext>(
    () => ({
      activeTab,
      activeBookId: workspaceBehindReader && !activeBookForReader?.isPrivate
        ? activeBookForReader?.id
        : undefined,
      isPrivate: readerBookIsPrivate,
      isOverlayOpen: (overlayId: string) => openOverlayIds.has(overlayId),
      openOverlay: openHostOverlay,
      closeOverlay: closeHostOverlay,
      toast: showToast,
      agentOverlay: hostAgentOverlay,
    }),
    [
      activeBookForReader?.id,
      activeBookForReader?.isPrivate,
      activeTab,
      closeHostOverlay,
      hostAgentOverlay,
      openHostOverlay,
      openOverlayIds,
      readerBookIsPrivate,
      showToast,
      workspaceBehindReader,
    ],
  );
  const hostOverlays = useHostOverlays(hostOverlayContext, builtinPluginsState.isPluginEnabled);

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
    invalidateReaderPrefetch(updated.bookId);
    annotationReadVersion.current++;
    setAllAnnotations((current) => [updated, ...current.filter((item) => item.id !== updated.id)]);
  }, [invalidateReaderPrefetch]);

  const handleDeleteAnnotationFromNotes = useCallback(async (id: string) => {
    await deleteAnnotation(id);
    invalidateReaderPrefetch();
    annotationReadVersion.current++;
    setAllAnnotations((current) => current.filter((item) => item.id !== id));
  }, [invalidateReaderPrefetch]);

  const handleProfileSectionChange = useCallback(
    (section: 'stats' | 'settings') => setActiveTab('profile', section),
    [setActiveTab],
  );

  const onSettingsIndex = !activeBookForReader && activeTab === 'profile' && profileSection === 'settings';
  const showUpdateNotice =
    !macUpdate.dismissed && Boolean(macUpdate.currentVersion)
    && macUpdate.hasUpdate
    && !onSettingsIndex;
  const showAndroidUpdateNotice =
    !showUpdateNotice && !androidUpdate.dismissed && androidUpdate.hasUpdate && !onSettingsIndex;
  const showPwaUpdateNotice =
    !showUpdateNotice && !showAndroidUpdateNotice && pwa.supported && pwa.updateAvailable && !pwa.updateDismissed && !onSettingsIndex;
  const showReleaseUpdateNotice =
    !showUpdateNotice && !showAndroidUpdateNotice && !showPwaUpdateNotice
    && fallbackReleaseCheckEnabled && releaseNotice.hasUpdate && !releaseNotice.dismissed && !onSettingsIndex;
  const showPwaInstallNotice =
    !showUpdateNotice && !showAndroidUpdateNotice && !showPwaUpdateNotice && !showReleaseUpdateNotice
    && pwa.supported && pwa.canInstall && !pwa.isStandalone && !pwa.installed
    && !pwa.installDismissed && !activeBookForReader && libraryStatus === 'ready' && !onSettingsIndex;
  const showAnyFloatingNotice =
    showUpdateNotice || showAndroidUpdateNotice || showPwaUpdateNotice || showReleaseUpdateNotice || showPwaInstallNotice;

  const handleToggleAppearance = useCallback(() => {
    handleUpdateSettings((current) => ({ appAppearance: current.appAppearance === 'dark' ? 'light' : 'dark' }));
  }, [handleUpdateSettings]);
  const handleToggleMobileDial = useCallback(() => {
    if (mobileDialOpen) closeMobileDial();
    else setMobileDialOpen(true);
  }, [closeMobileDial, mobileDialOpen]);
  const handleOpenBookFromPage = useCallback((book: BookMeta) => {
    void openBook(book);
  }, [openBook]);
  const handleNavigateToPageTab = useCallback((tab: string) => {
    if (isAppTab(tab)) setActiveTab(tab);
  }, [setActiveTab]);
  const openBuiltinPluginTarget = useCallback((target: BuiltinPluginTarget) => {
    if (!isAppTab(target.tab)) return;
    if (
      target.preferReaderDrawer
      && target.tab === 'agent'
      && activeBookForReader
      && !readerParked
      && !activeBookForReader.isPrivate
    ) {
      setAgentDrawerOpen(true);
      return;
    }
    returnToBookshelf();
    setActiveTab(target.tab);
  }, [activeBookForReader, readerParked, returnToBookshelf, setActiveTab]);

  const showDesktopRail = !foldable.isDuoRightRail && !duoWide && !isIosDevice();
  const { bindBottomChrome } = useAppSystemEffects({
    inTauri,
    libraryStatus,
    pwaStandalone: pwa.isStandalone,
    pwaWindowControlsOverlay: pwa.windowControlsOverlay,
    activeTab,
    railNavKey,
    showDesktopRail,
    railNavRef,
    railIndicatorRef,
    railIndicatorReadyRef,
    mobileDialOpen,
    mobileDialShouldCollapse,
    mobileDialRef,
    closeMobileDial,
    invalidateReaderPrefetch,
    handleTriggerImport,
    setCommandPaletteOpen,
    handleUpdateSettings,
  });

  const appShell = (
    <div
      className={`relative flex h-full w-full flex-col overflow-hidden ${
        isSettingsStage
          ? (showDesktopRail ? 'plip-settings-stage sm:bg-[var(--plip-bg)]' : 'plip-settings-stage')
          : 'bg-[var(--plip-surface)] sm:bg-[var(--plip-bg)]'
      } text-[var(--plip-ink)]`}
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
          if (files.length > 0) void handleImportFiles(files);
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
          e.target.value = '';
          if (files.length > 0) void handleImportFiles(files);
        }}
      />
      <AppStatusBanners
        isDraggingFile={isDraggingFile}
        openingBook={openingBook}
        openingStatus={openingStatus}
      />
      {pwa.windowControlsOverlay && (
        <div aria-hidden="true" className="plip-wco-drag-strip" />
      )}
      {winCustomTitlebar && <WindowsTitleBar />}
      <div id="plip-video-portal" className="contents" />
      <div
        ref={readerFlightHost}
        aria-hidden="true"
        className="contents"
      />
      <ScreenPresence key={privateLockRevision} exitMs={getReaderExitMs()}>{activeBookForReader && activeReader && ReaderView && (() => {
        const activeCustomTheme = settings.customThemeId
          ? registeredReaderThemes.find((t) => t.id === settings.customThemeId) ?? null
          : null;
        const effectivePaper = activeCustomTheme?.base ?? settings.appAppearance;
        const readerSettings = settings.theme === effectivePaper
          ? settings
          : { ...settings, theme: effectivePaper };
        const customPaperStyle = activeCustomTheme
          ? readerThemeTokensToCssVars(activeCustomTheme.tokens)
          : undefined;
        const isVideoReader = (readerBook ?? activeBookForReader)?.format === 'video';
        return (
        <ReaderMotionScreen
          key="reader"
          bookId={activeBookForReader.id}
          openSeq={activeReader.openSeq}
          quiet={isVideoReader}
          parked={readerParked}
          launchOriginRef={readerLaunchOriginRef}
          backstageRef={workspaceStage}
          flightHostRef={readerFlightHost}
          data-ios-back-screen={nativeMobileBack ? '' : undefined}
          data-paper={effectivePaper}
          data-paper-texture={settings.paperTexture !== false ? 'on' : 'off'}
          data-dark-paper={effectivePaper === 'dark' && !activeCustomTheme ? (settings.darkPaperBg ?? 'carbon') : undefined}
          style={customPaperStyle}
          inert={readerParked || undefined}
          aria-hidden={readerParked || undefined}
          className={`plip-reader-screen absolute inset-0 z-10 flex h-full w-full min-h-0 flex-col overflow-hidden bg-[var(--plip-paper)]${
            isVideoReader ? ' plip-reader-quiet' : ''
          }${readerParked ? ' plip-reader-held' : ''}`}
        >
          <div
            ref={paperStage}
            data-paper={effectivePaper}
            data-paper-texture={settings.paperTexture !== false ? 'on' : 'off'}
            data-dark-paper={effectivePaper === 'dark' && !activeCustomTheme ? (settings.darkPaperBg ?? 'carbon') : undefined}
            style={customPaperStyle}
            className="plip-page-stage flex min-h-0 flex-1 flex-col overflow-hidden"
          >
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
                settings={readerSettings}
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
                onVideoPlaybackStart={audiobook.stop}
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
        </ReaderMotionScreen>
        );
      })()}</ScreenPresence>
        <div
          ref={workspaceStage}
          key="workspace"
          data-inset-shell={showDesktopRail ? 'true' : undefined}
          data-tauri-drag-region={showDesktopRail ? '' : undefined}
          data-ios-back-reveal={nativeMobileBack && workspaceBehindReader ? '' : undefined}
          inert={workspaceBehindReader}
          className={`plip-workspace-stage plip-reader-backstage flex min-h-0 overflow-hidden ${
            duoWide ? '' : 'plip-safe-x'
          } ${
            isSettingsStage
              ? 'plip-settings-stage'
              : 'bg-[var(--plip-surface)]'
          } ${workspaceBehindReader ? 'plip-ios-back-retained absolute inset-0' : readerParked ? 'relative z-[1] flex-1' : 'relative flex-1'} ${
            workspaceBehindReader && (readerBook ?? activeBookForReader)?.format !== 'video' ? 'plip-reader-backstage-parked' : ''
          }`}
        >
          {winCustomTitlebar && (
            <div
              data-tauri-drag-region
              onContextMenu={(event) => event.preventDefault()}
              className="plip-win-drag-strip"
            />
          )}
          {/* 3-Tier Adaptive Navigation Rail: desktop only (>=640px); hidden on iOS (iPhone/iPad use floating bottom bar; iPhone Duo uses dedicated right-side rail) */}
          {showDesktopRail && (
            <AppDesktopRail
              inTauri={inTauri}
              isPwaStandalone={pwa.isStandalone}
              macOverlayTitlebar={macOverlayTitlebar}
              navItems={navItems}
              activeTab={activeTab}
              isDark={isDark}
              railNavRef={railNavRef}
              railIndicatorRef={railIndicatorRef}
              onSelectTab={setActiveTab}
              onToggleAppearance={handleToggleAppearance}
            />
          )}

          {/* Content Stage */}
          <div className={`${showDesktopRail ? 'plip-workspace-canvas' : ''} plip-workspace-content relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
            isSettingsStage ? 'plip-settings-stage' : 'bg-[var(--plip-surface)]'
          } ${duoWide ? 'plip-duo-wide-gutter' : ''}`}>
            {/* macOS Narrow-Window Traffic-Light Overlay Drag Strip (<640px macOS overlay titlebar only):
                floats over the top 28px safe inset so `<main>` and all pushed subpages stay full-bleed to y=0. */}
            {macOverlayTitlebar && (
              <div
                data-tauri-drag-region
                className="plip-mac-drag-strip absolute inset-x-0 top-0 z-20 sm:hidden pointer-coarse:hidden h-7"
              />
            )}

            <main ref={pageStageRef} className="plip-page-stage relative z-[1] flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <PageMotionProvider direction={pageDirection} leaving={leavingPage} armed={pageMotionArmed}>
              <KeptPage page="shelf" active={activeTab === 'shelf'} peeking={swipePeek?.tab === 'shelf' ? (swipePeek.dir > 0 ? 'next' : 'prev') : false} frozen={workspaceBehindReader || activeTab !== 'shelf'}>
                <BookshelfView
                  key={privateLockRevision}
                  showPrivateShelf={privateShelfOpen && canReadPrivate}
                  privateAuthPending={privateAuthPending}
                  onTogglePrivateShelf={togglePrivateShelf}
                  books={books}
                  libraryRevision={libraryRevision}
                  libraryStatus={libraryStatus}
                  onRetryLibrary={loadLibrary}
                  importing={importing}
                  pendingImports={pendingImports}
                  downloadProgress={downloadProgress}
                  onTriggerImport={handleTriggerImport}
                  onImportSources={handleImportFiles}
                  onImportWebUrl={handleImportWebUrl}
                  onOpenBook={openBook}
                  onPrefetchBook={prefetchBookForReader}
                  onListenBook={handleListenBookFromShelf}
                  onDeleteBooks={handleDeleteBooks}
                  onUpdateBook={handleUpdateBookFromShelf}
                  onExportBookNotes={builtinPlugins.notes ? handleExportBookNotes : undefined}
                  collections={collections}
                  onDeleteCollection={handleDeleteCollection}
                  onToggleBookInCollection={handleToggleBookInCollection}
                  mediaSourceHost={shelfMediaSourceHost}
                  onCollectionOpenChange={setOpenCollectionId}
                  closeCollectionRef={closeCollectionRef}
                  externalPlugins={externalPlugins}
                  onOpenExternalPlugin={externalPlugins.length > 0 ? handleOpenExternalPlugin : undefined}
                  onRefreshShelf={handleRefreshShelf}
                  onToast={showToast}
                />
              </KeptPage>

              {LazyExternalBookSourcePage && sourceEntries.navBookPlugins.map((plugin) => {
                const tabId = pluginTabId(plugin.id);
                const record = navBookRecords.get(plugin.id);
                const pendingQuery = bookPluginQueries[plugin.id];
                return (
                  <KeptPage key={tabId} page={tabId} active={activeTab === tabId} peeking={swipePeek?.tab === tabId ? (swipePeek.dir > 0 ? 'next' : 'prev') : false} frozen={workspaceBehindReader || activeTab !== tabId}>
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
                            onSubpageChange={handlePluginSubpageChange}
                            closeSubpageRef={closePluginSubpageRef}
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
                    peeking={swipePeek?.tab === page.tabId ? (swipePeek.dir > 0 ? 'next' : 'prev') : false}
                    premount={warmTabsReady && !isPluginPageTab(page.tabId)}
                    frozen={workspaceBehindReader || !pageActive}
                  >
                    <div className="plip-safe-top flex h-full min-h-0 flex-1 flex-col">
                      <PluginErrorBoundary
                        pluginId={page.pluginId}
                        pluginName={pageLabel}
                        variant="page"
                        resetKey={`${privateLockRevision}:${page.id}:${activeFeaturePlugins.plugins[page.pluginId]?.revision ?? 0}`}
                      >
                        <Suspense fallback={null}>
                          {page.render({
                            tabId: page.tabId,
                            active: pageActive,
                            books: pageBooks,
                            annotations: pageAnnotations,
                            privateLockRevision,
                            openBook: handleOpenBookFromPage,
                            openBookAtAnnotation: openAnnotation,
                            askAiAboutNote: builtinPlugins.ai ? handleAskAiAboutNote : undefined,
                            updateAnnotation: handleUpdateAnnotationFromNotes,
                            deleteAnnotation: handleDeleteAnnotationFromNotes,
                            exportBookNotes: handleExportBookNotes,
                            exportTargets: noteExportTargets.length > 0 ? noteExportTargets : undefined,
                            exportBookNotesToPlugin: noteExportTargets.length > 0 ? handleExportBookNotesToPlugin : undefined,
                            toast: showToast,
                            navigateToTab: handleNavigateToPageTab,
                          })}
                        </Suspense>
                      </PluginErrorBoundary>
                    </div>
                  </KeptPage>
                );
              })}

              {builtinPlugins.ai && (
              <KeptPage page="agent" active={activeTab === 'agent'} peeking={swipePeek?.tab === 'agent' ? (swipePeek.dir > 0 ? 'next' : 'prev') : false} premount={warmTabsReady} frozen={false}>
                <div ref={setAgentPageHost} className="plip-safe-top h-full min-h-0 flex-1" />
              </KeptPage>
              )}

              <KeptPage page="profile" active={activeTab === 'profile'} peeking={swipePeek?.tab === 'profile' ? (swipePeek.dir > 0 ? 'next' : 'prev') : false} premount={warmTabsReady} frozen={workspaceBehindReader || activeTab !== 'profile'}>
              <DeferredView resetKey={activeTab} fallback={profileTabFallback}>
                <ProfileStatsView
                  macUpdate={macUpdate}
                  androidUpdate={androidUpdate}
                  releaseNotice={releaseNotice}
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
                  onLibraryRestored={handleLibraryRestored}
                  accent={settings.accent}
                  appearance={settings.appAppearance}
                  onAppearanceChange={handleAppearanceChange}
                  onAccentChange={handleAccentChange}
                  shellPalette={settings.shellPalette}
                  shellAura={settings.shellAura}
                  shellLayout={settings.shellLayout}
                  onShellPaletteChange={handleShellPaletteChange}
                  onShellAuraChange={handleShellAuraChange}
                  onShellLayoutChange={handleShellLayoutChange}
                  onSettingsSubpageChange={handleSettingsSubpageChange}
                  closeSettingsSubpageRef={closeSettingsSubpageRef}
                />
              </DeferredView>
              </KeptPage>
              </PageMotionProvider>

              {/* Native Workspace Subpage: External Media Source */}
              <MotionPresence exitMs={getSubpageExitMs()}>{activeExternalPlugin && activeExternalPlugin.kind === 'media' && LazyExternalMediaSourceDrawer && (
                <PluginErrorBoundary
                  pluginId={activeExternalPlugin.record.manifest.id}
                  pluginName={activeExternalPlugin.record.manifest.name}
                  variant="page"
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
                        } finally {
                          removePendingImports([entry.id]);
                        }
                      }}
                      onSaveMediaCollection={async ({ pluginId, sourceUrl, collection, coverDataUrl, selectedItemIds }) => {
                        const savedId = await upsertPluginMediaCollection({
                          pluginId,
                          sourceUrl,
                          coverDataUrl,
                          collection,
                        });
                        if (selectedItemIds.length > 0) {
                          await shelfMediaSourceHost.importCollectionItems(selectedItemIds, savedId);
                        }
                      }}
                      onImportMediaUrl={handleImportWebUrl}
                    />
                  </Suspense>
                </PluginErrorBoundary>
              )}</MotionPresence>
            </main>

            <div
              ref={bindBottomChrome}
              className={`pointer-events-none absolute inset-x-0 bottom-0 z-50 flex flex-col gap-3 ${
                (showTabMiniPlayer || showVideoBar)
                  ? (foldable.isDuoRightRail || duoWide)
                    ? 'pb-[max(12px,calc(env(safe-area-inset-bottom,0px)-4px),var(--plip-android-safe-bottom,0px))] sm:pb-4'
                    : isIosDevice()
                      ? ''
                      : 'sm:pb-4'
                  : ''
              }`}
            >
                <MotionPresence>{showVideoBar && (
                  <VideoMiniPlayer onOpen={openDetachedVideo} />
                )}</MotionPresence>
                <Suspense fallback={null}>
                  <MotionPresence key={privateLockRevision}>{showTabMiniPlayer && audiobook.book && (
                    <MiniPlayerBar
                      book={audiobook.book}
                      chapterIndex={audiobook.chapterIndex}
                      chapterTitle={audiobook.currentChapter?.title ?? ''}
                      currentSentence={audiobook.currentSentence}
                      voiceName={activeVoiceName}
                      ttsSettings={ttsSettings}
                      localTtsSupported={localTtsSupported}
                      localTtsReady={audiobook.localTtsStatus.ready}
                      localTtsModelVariant={localTtsModelVariant}
                      localTtsQwen3Supported={Boolean(audiobook.localTtsStatus.qwen3Supported)}
                      localTtsInstalledVariants={audiobook.localTtsStatus.installedVariants}
                      narrationLanguage={audiobook.translationLanguage}
                      activeLanguage={audiobook.effectiveLanguage}
                      sleepTimer={audiobook.sleepTimer}
                      sleepRemainingSec={audiobook.sleepRemainingSec}
                      status={audiobook.status}
                      rate={audiobook.rate}
                      onExpand={goToNarration}
                      onTogglePlay={audiobook.togglePlay}
                      onSkipSeconds={audiobook.skipSeconds}
                      onCycleRate={handleCycleMiniRate}
                      onCycleSleep={handleCycleMiniSleep}
                      onSelectEngine={audiobook.setEngine}
                      onSelectEdgeVoice={audiobook.setEdgeVoice}
                      onSelectLocalVoice={audiobook.setLocalVoice}
                      onSelectLocalQuality={audiobook.setLocalQuality}
                      onSwitchNarrationLanguage={audiobook.switchNarrationLanguage}
                      onStop={audiobook.stop}
                    />
                  )}</MotionPresence>
                </Suspense>

                {(!foldable.isDuoRightRail && !duoWide) && (
                  <AppMobileNav
                    activeTab={activeTab}
                    mobileNavItems={mobileNavItems}
                    drawerNavItems={drawerNavItems}
                    mobileDialOpen={mobileDialOpen}
                    mobileDialRef={mobileDialRef}
                    mobileDialTriggerRef={mobileDialTriggerRef}
                    onSelectTab={setActiveTab}
                    onToggleMobileDial={handleToggleMobileDial}
                    onCloseMobileDial={closeMobileDial}
                  />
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
                icon: READING_STATS_ENABLED ? BarChart3 : Settings2,
                iconClassName: 'text-[var(--plip-success)]',
                onRun: () => {
                  returnToBookshelf();
                  setActiveTab('profile');
                },
              },
              {
                id: 'appearance',
                label: isDark ? translate("切至日间") : translate("切至深色"),
                icon: isDark ? Sun : Moon,
                iconClassName: isDark ? 'text-[var(--plip-warning)]' : 'text-[var(--plip-accent)]',
                order: 60,
                onRun: () => handleUpdateSettings({ appAppearance: isDark ? 'light' : 'dark' }),
              },
            ])}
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
            onSelectVoice={(voiceId) => {
              audiobook.setEdgeVoice(voiceId);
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
      {showAndroidUpdateNotice && (
        <Suspense fallback={null}>
          <AndroidSoftwareUpdate update={androidUpdate} notice />
        </Suspense>
      )}
      {showPwaUpdateNotice && (
        <Suspense fallback={null}>
          <WebAppPwaCard pwa={pwa} notice="update" />
        </Suspense>
      )}
      {showReleaseUpdateNotice && (
        <Suspense fallback={null}>
          <AppVersionCard update={releaseNotice} notice />
        </Suspense>
      )}
      {showPwaInstallNotice && (
        <Suspense fallback={null}>
          <WebAppPwaCard pwa={pwa} notice="install" />
        </Suspense>
      )}
      {hostOverlays.map((overlay) => {
        const overlayPluginName = typeof overlay.pluginName === 'function'
          ? overlay.pluginName()
          : (overlay.pluginName ?? overlay.pluginId);
        const overlayVariant = typeof overlay.variant === 'function'
          ? overlay.variant(hostOverlayContext)
          : (overlay.variant ?? 'drawer');
        const overlayStateKey = overlay.getResetKey
          ? String(overlay.getResetKey(hostOverlayContext))
          : (openOverlayIds.has(overlay.id) ? 'open' : 'closed');
        const modeKey = activeFeaturePlugins.isInstalled(overlay.pluginId) ? 'ext' : 'builtin';
        const pluginRevision = activeFeaturePlugins.plugins[overlay.pluginId]?.revision ?? 0;
        const resetKey = `${privateLockRevision}:${overlayStateKey}:${overlay.id}:${modeKey}:${pluginRevision}`;
        const overlayActive = overlay.id === 'ai.agent-drawer'
          ? Boolean(hostOverlayContext.agentOverlay?.open)
          : (openOverlayIds.has(overlay.id) || Boolean(overlay.getResetKey));
        return (
          <PluginErrorBoundary
            key={overlay.id}
            pluginId={overlay.pluginId}
            pluginName={overlayPluginName}
            variant={overlayVariant}
            resetKey={resetKey}
            onClose={() => (overlay.onClose ? overlay.onClose(hostOverlayContext) : closeHostOverlay(overlay.id))}
          >
            {overlay.renderFallback ? (
              <DeferredView
                resetKey={resetKey}
                fallback={(failed) => overlay.renderFallback!(hostOverlayContext, failed)}
              >
                <FrozenOverlay active={overlayActive} overlay={overlay} context={hostOverlayContext} />
              </DeferredView>
            ) : (
              <Suspense fallback={null}>
                <FrozenOverlay active={overlayActive} overlay={overlay} context={hostOverlayContext} />
              </Suspense>
            )}
          </PluginErrorBoundary>
        );
      })}

      <Suspense fallback={null}>
        <MotionPresence>{pendingYoutubeOpen && (
          <YoutubePreOpenModal
            book={pendingYoutubeOpen.book}
            needsDownload={pendingYoutubeOpen.needsDownload}
            onClose={() => setPendingYoutubeOpen(null)}
            onDownloaded={(bookId) => handleUpdateBook(bookId, { downloadedVideo: true })}
            onSubtitlesReady={async (bookId) => {
              const refreshed = (await getBook(bookId).catch(() => undefined)) ?? null;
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
        )}</MotionPresence>
      </Suspense>
      <AppImportReportModal importReport={importReport} onClose={() => setImportReport(null)} />
      {canRunDesktopComputeJobs() && Boolean(cloudSync.connected) && (
        <Suspense fallback={null}>
          <LazyDesktopComputeWorkerMount
            books={books}
            cloudConnected={Boolean(cloudSync.connected)}
            onRefreshLibrary={refreshLibrary}
            onSyncNow={handleDesktopComputeSyncNow}
            syncJobs={cloudSync.syncJobs}
            onToast={showToast}
          />
        </Suspense>
      )}
      {/* The desktop tray surfaces shared compute jobs from any device as well
          as local whole-book translations running in the background. */}
      {((canRunDesktopComputeJobs() && Boolean(cloudSync.connected) && !readerOpen) || hasLocalWholeBookTranslation) && (
        <Suspense fallback={null}>
          <DesktopTasksTray
            cloudConnected={Boolean(cloudSync.connected)}
            inReader={readerOpen}
            activeReaderBookId={readerOpen ? activeBookForReader?.id : undefined}
            onOpenProfile={handleOpenTasksProfile}
            onOpenBook={handleOpenBookById}
            offsetForNotice={showAnyFloatingNotice}
          />
        </Suspense>
      )}
      <AppToastOverlay toast={toast} />
    </div>
  );
  return (
    <BuiltinPluginsContext.Provider value={builtinPluginsState}>{appShell}</BuiltinPluginsContext.Provider>
  );
}

export default App;
