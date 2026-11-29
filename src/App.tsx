import { MotionPresence, PopoverPresence, ScreenPresence } from './components/common/MotionPresence';
import { invoke } from '@tauri-apps/api/core';
import { useMacUpdate } from './hooks/useMacUpdate';
import { isIosDevice, observeIosKeyboard } from './lib/iosKeyboard';
import { MacSoftwareUpdate } from './components/profile/MacSoftwareUpdate';
import { localizeNativeError } from './lib/native/localizedErrors';
import { localizeLabel, syncDocumentLanguage, useLocale, translate } from './lib/i18n';
import { ZLIBRARY_ENABLED } from './lib/distribution';
import { lazy, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  BookOpen,
  Bot,
  CheckCircle2,
  Highlighter,
  Moon,
  Search,
  Sparkles,
  Sun,
  Upload,
  User,
} from './components/icons/IconfontIcons';
import {
  DEFAULT_AI_SETTINGS,
  DEFAULT_READER_SETTINGS,
  DEFAULT_TTS_SETTINGS,
  type Annotation,
  type BookMeta,
  type BookMetaUpdate,
  type ChapterData,
  type DailyReadingStats,
  type ReaderDestination,
} from './types/book';
import {
  deleteAnnotation,
  deleteBook,
  formatNotesAsMarkdown,
  getAiSettings,
  getAllAnnotations,
  getAllBooks,
  getAllChaptersForBook,
  getAnnotationsForBook,
  getBookmarksForBook,
  getDailyStats,
  addTodayReadingSeconds,
  getReaderSettings,
  getTtsSettings,
  saveAiSettings,
  saveAnnotation,
  saveBookWithChapters,
  saveReaderSettings,
  saveTtsSettings,
  updateBookMeta,
} from './lib/storage/db';
import {
  finishIosImportInbox,
  isTauriApp,
  nativeBookSources,
  pickNativeBookSources,
  readIosImportInbox,
  saveNativeTextFile,
  subscribeIosImportInbox,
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
import {
  createBookFromPastedArticle,
  SUPPORTED_EXTENSIONS,
  parseBookFile,
} from './lib/parsers';
import { getEdgeVoiceById } from './lib/audio/edgeVoices';
import { translationLanguages } from './lib/ai/bookTranslation';
import { downloadTextFile } from './lib/utils';
import { useAudiobook, type SleepTimerOption } from './hooks/useAudiobook';
import { maxAudiobookRate } from './lib/audio/iosAudiobook';
import { CommandPalette } from './components/common/CommandPalette';
import { DeferredView, DeferredViewStatus } from './components/common/DeferredView';
import { Drawer, DrawerHeader } from './components/common/Drawer';
import { PlipLogo } from './components/common/PlipLogo';
import { BookshelfView } from './components/bookshelf/BookshelfView';
import { editionFilename, editionId } from './lib/native/zlibAccount';
import { readZlibCover, type ZlibBook } from './lib/native/zlibSearch';
import { ZlibSearchView } from './components/bookshelf/ZlibSearchView';
import { MiniPlayerBar } from './components/audiobook/MiniPlayerBar';
import type { ActivePageContext, AgentLaunchPayload } from './components/agent/PlipAgentDrawer';
import { DEFAULT_NOTES_FILTERS, NotesCenterView } from './components/notes/NotesCenterView';
import { AgentSettingsFields } from './components/profile/AgentSettingsFields';
import { ProfileStatsView } from './components/profile/ProfileStatsView';
import { useAppleAccount } from './hooks/useAppleAccount';
import { useIosBackGesture } from './hooks/useIosBackGesture';
import { usePersistedSettings } from './hooks/usePersistedSettings';
import { BookMindMapDrawer } from './components/reader/BookMindMapDrawer';
import type { ReaderViewHandle } from './components/reader/ReaderView';

const ReaderView = lazy(() => import('./components/reader/ReaderView').then(module => ({ default: module.ReaderView })));
const PlipAgentDrawer = lazy(() => import('./components/agent/PlipAgentDrawer').then(module => ({ default: module.PlipAgentDrawer })));

type AppTab = 'shelf' | 'search' | 'agent' | 'notes' | 'profile';
type ImportFailure = { name: string; reason: string };

const ZLIB_LOGIN_HASH = '#/search/login';

function isZLibraryRoute(hash: string) {
  return hash === '#/search' || hash === '#/shelf/search' || hash === ZLIB_LOGIN_HASH;
}

function readAppTab(): AppTab {
  const path = window.location.hash.slice(2);
  if (ZLIBRARY_ENABLED && isZLibraryRoute(window.location.hash)) return 'search';
  if (path === 'agent') return 'agent';
  if (path === 'notes') return 'notes';
  if (path === 'profile' || path.startsWith('profile/')) return 'profile';
  return 'shelf';
}

function readProfileSection(): 'stats' | 'settings' {
  return window.location.hash.slice(2).startsWith('profile/') ? 'settings' : 'stats';
}

export function App() {
  useEffect(observeIosKeyboard, []);
  const locale = useLocale();
  useEffect(() => {
    syncDocumentLanguage();
    syncNativeLanguage(locale);
  }, [locale]);
  const [activeTab, setActiveTabState] = useState<AppTab>(readAppTab);
  const [profileSection, setProfileSection] = useState(readProfileSection);
  const [zlibLoginOpen, setZlibLoginOpen] = useState(() => ZLIBRARY_ENABLED && window.location.hash === ZLIB_LOGIN_HASH);
  const [zlibLoginInDrawer] = useState(() => {
    const handheld = /Android/i.test(navigator.userAgent) || isIosDevice();
    return !handheld && window.matchMedia('(pointer: fine)').matches;
  });
  const zlibLoginPageOpen = zlibLoginOpen && !zlibLoginInDrawer;
  const [onlineSearchQuery, setOnlineSearchQuery] = useState('');
  const [books, setBooks] = useState<BookMeta[]>([]);
  const [libraryRevision, setLibraryRevision] = useState(0);
  const [libraryStatus, setLibraryStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [allAnnotations, setAllAnnotations] = useState<Annotation[]>([]);
  const inTauri = isTauriApp();
  const nativeIosBack = inTauri && isIosDevice();
  const [privateShelfOpen, setPrivateShelfOpen] = useState(false);
  const [privateUnlocked, setPrivateUnlocked] = useState(false);
  const [privateAuthPending, setPrivateAuthPending] = useState(false);
  const [privateLockRevision, setPrivateLockRevision] = useState(0);
  const privateAuthAttempt = useRef<symbol | null>(null);
  const canReadPrivate = !nativeIosBack || privateUnlocked;
  const publicBooks = useMemo(() => books.filter((book) => !book.isPrivate), [books]);
  const publicAnnotations = useMemo(() => {
    const publicIds = new Set(publicBooks.map((book) => book.id));
    return allAnnotations.filter((annotation) => publicIds.has(annotation.bookId));
  }, [allAnnotations, publicBooks]);
  const accessibleBooks = canReadPrivate ? books : publicBooks;
  const accessibleAnnotations = canReadPrivate ? allAnnotations : publicAnnotations;
  const [notesFilters, setNotesFilters] = useState(DEFAULT_NOTES_FILTERS);
  const [readingStats, setReadingStats] = useState<{ key: string; days: DailyReadingStats[] } | null>(null);
  const appleAccount = useAppleAccount();
  const readingStatsKey = appleAccount.status.readingStatsKey;
  const dailyStats = readingStats?.key === readingStatsKey ? readingStats.days : [];

  const [activeReader, setActiveReader] = useState<(ReaderDestination & { bookId: string }) | null>(null);
  const readerViewRef = useRef<ReaderViewHandle>(null);
  const openBook = useCallback((book: BookMeta, destination?: ReaderDestination) => {
    if (book.isPrivate && !canReadPrivate) return false;
    setActiveReader({ bookId: book.id, ...destination });
    return true;
  }, [canReadPrivate]);
  useEffect(() => {
    const redirectUnavailableRoute = () => {
      if (!ZLIBRARY_ENABLED && isZLibraryRoute(window.location.hash)) {
        window.history.replaceState(null, '', '#/shelf');
      }
    };
    const handleNavigation = () => {
      redirectUnavailableRoute();
      setActiveTabState(readAppTab());
      setProfileSection(readProfileSection());
      setZlibLoginOpen(ZLIBRARY_ENABLED && window.location.hash === ZLIB_LOGIN_HASH);
      setActiveReader(null);
    };
    redirectUnavailableRoute();
    window.addEventListener('hashchange', handleNavigation);
    return () => window.removeEventListener('hashchange', handleNavigation);
  }, []);

  function openZlibLogin() {
    if (readAppTab() !== 'search' || window.location.hash === ZLIB_LOGIN_HASH) return;
    window.history.pushState({ fromZlibSearch: true }, '', ZLIB_LOGIN_HASH);
    setZlibLoginOpen(true);
  }

  function closeZlibLogin() {
    if (window.location.hash !== ZLIB_LOGIN_HASH) return;
    if (window.history.state?.fromZlibSearch) {
      window.history.back();
      return;
    }
    window.history.replaceState(null, '', '#/search');
    setZlibLoginOpen(false);
  }

  function setActiveTab(tab: AppTab, section?: 'stats' | 'settings') {
    if (!ZLIBRARY_ENABLED && tab === 'search') return;
    if (tab === 'search' && window.location.hash === ZLIB_LOGIN_HASH) {
      closeZlibLogin();
      return;
    }
    if (tab === 'profile') {
      const next = section ?? (activeTab === 'profile' ? profileSection : 'stats');
      const hash = next === 'settings' ? '#/profile/settings' : '#/profile';
      if (window.location.hash !== hash) window.history.pushState(null, '', hash);
      setProfileSection(next);
    } else if (readAppTab() !== tab) {
      window.history.pushState(null, '', `#/${tab}`);
    }
    setActiveTabState(tab);
    setZlibLoginOpen(false);
  }

  const [mindMapTarget, setMindMapTarget] = useState<{
    book: BookMeta;
    chapters: ChapterData[];
  } | null>(null);

  const [importing, setImporting] = useState(false);
  const importBusy = useRef(false);
  const iosImportDrain = useRef({ active: false, requested: false, processed: new Set<string>() });
  const [iosImportRevision, setIosImportRevision] = useState(0);
  const [importReport, setImportReport] = useState<{ imported: number; failures: ImportFailure[] } | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [agentSettingsOpen, setAgentSettingsOpen] = useState(false);
  const [agentDrawerOpen, setAgentDrawerOpen] = useState(false);
  const [agentPageHost, setAgentPageHost] = useState<HTMLDivElement | null>(null);
  const [agentWasOpened, setAgentWasOpened] = useState(false);
  const [agentLaunchPayload, setAgentLaunchPayload] = useState<AgentLaunchPayload | null>(null);
  const agentLaunchSeqRef = useRef(0);
  const [toast, setToast] = useState<string | { label: string; bookTitle: string; chapterCount: string } | null>(null);

  const showToast = useCallback((message: NonNullable<typeof toast>) => {
    setToast(message);
  }, []);

  const openAgentDrawer = useCallback(
    (opts?: { prompt?: string; quote?: string; bookId?: string; autoSend?: boolean }) => {
      const source = opts?.bookId ? books.find((book) => book.id === opts.bookId) : undefined;
      if (source?.isPrivate) {
        showToast(translate("私密书籍无法使用 AI 问书。"));
        return false;
      }
      if (opts?.bookId && !source) {
        showToast(translate("未找到书籍"));
        return false;
      }
      if (opts && (opts.prompt || opts.quote || opts.bookId)) {
        agentLaunchSeqRef.current += 1;
        setAgentLaunchPayload({
          seq: agentLaunchSeqRef.current,
          ...opts,
        });
      }
      setAgentDrawerOpen(true);
      return true;
    },
    [books, showToast]
  );

  function openAnnotation(book: BookMeta, annotation: Annotation) {
    openBook(book, {
      chapterIndex: annotation.chapterIndex,
      blockIndex: annotation.blockIndex,
      textOffset: annotation.startOffset,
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
  const [aiSettings, handleUpdateAiSettings] = usePersistedSettings(
    DEFAULT_AI_SETTINGS, getAiSettings, saveAiSettings, reportSettingsError,
  );
  const [ttsSettings, handleUpdateTtsSettings] = usePersistedSettings(
    DEFAULT_TTS_SETTINGS, getTtsSettings, saveTtsSettings, reportSettingsError,
  );

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(id);
  }, [toast]);

  const paperStage = useRef<HTMLDivElement>(null);
  const readerOpen = Boolean(activeReader);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = settings.appAppearance;
    const page = paperStage.current;
    const barColor = getComputedStyle(page ?? root)
      .getPropertyValue(page ? '--plip-paper' : '--plip-surface').trim();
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

    // Sync native iOS / macOS system bars (status bar text contrast, Dynamic Island backdrop, home indicator)
    if (isTauriApp()) {
      import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) =>
          getCurrentWindow().setTheme(settings.appAppearance)
        )
        .catch(() => {});

      const hex = barColor.replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
      const hexMatch = /^#?([0-9a-f]{6})$/i.exec(hex);
      if (hexMatch) {
        const num = parseInt(hexMatch[1], 16);
        const r = (num >> 16) & 255;
        const g = (num >> 8) & 255;
        const b = num & 255;
        import('@tauri-apps/api/core')
          .then(({ invoke }) =>
            invoke('sync_ios_system_bars', { r, g, b, isDark: darkBars })
          )
          .catch(() => {});
      }
    }
  }, [settings.appAppearance, settings.theme, readerOpen]);

  const pendingBookUpdate = useRef(Promise.resolve());
  const refreshAnnotations = useCallback(async () => {
    setAllAnnotations(await getAllAnnotations());
  }, []);

  const returnToBookshelf = useCallback(() => {
    setActiveReader(null);
    void refreshAnnotations().catch(error => console.error('Could not reload annotations', error));
  }, [refreshAnnotations]);

  const profileSubpage = activeTab === 'profile' && profileSection === 'settings' && Boolean(readingStatsKey);
  const backRoute = activeReader ? `reader:${activeReader.bookId}`
    : zlibLoginPageOpen ? 'zlib-login'
      : profileSubpage ? 'profile-settings' : '';
  useIosBackGesture(backRoute, () => readerViewRef.current?.isLeavingReader() ?? true, () => {
    if (activeReader) {
      if (readerViewRef.current) readerViewRef.current.goBack();
      else returnToBookshelf();
    } else if (zlibLoginPageOpen) {
      closeZlibLogin();
    } else if (profileSubpage) {
      setActiveTab('profile', 'stats');
    }
  });

  const refreshLibrary = useCallback(async () => {
    const bookLoad = pendingBookUpdate.current.then(async () => {
      setBooks(await getAllBooks());
      setLibraryRevision(revision => revision + 1);
    });
    pendingBookUpdate.current = bookLoad.catch(() => {});
    await Promise.all([bookLoad, refreshAnnotations()]);
    setLibraryStatus('ready');
  }, [refreshAnnotations]);

  const loadLibrary = useCallback(() => {
    setLibraryStatus('loading');
    void refreshLibrary().catch(() => {
      setLibraryStatus((status) => status === 'ready' ? status : 'error');
    });
  }, [refreshLibrary]);

  useEffect(loadLibrary, [loadLibrary]);

  const annotationCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const a of allAnnotations) {
      counts[a.bookId] = (counts[a.bookId] ?? 0) + 1;
    }
    return counts;
  }, [allAnnotations]);

  const handleUpdateBook = useCallback((bookId: string, update: BookMetaUpdate) => {
    pendingBookUpdate.current = pendingBookUpdate.current.then(async () => {
      const updated = await updateBookMeta(bookId, update);
      if (updated) setBooks(prev => prev.map(book => book.id === bookId ? updated : book));
    }).catch(error => console.error('Could not update the book', error));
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
    if (!readingStatsKey) return;
    let active = true;
    void getDailyStats(readingStatsKey).then(days => {
      if (active) setReadingStats({ key: readingStatsKey, days });
    }).catch((error) => console.error('Could not load reading statistics', error));
    if (appleAccount.status.libraryChanged) {
      void refreshLibrary().catch(error => console.error('Could not reload the library', error));
      void invoke('rag_index_all_books', { onlyMissing: true }).catch(() => {});
    }
    return () => { active = false; };
  }, [readingStatsKey, appleAccount.status, refreshLibrary]);

  const recordReadingTime = useCallback((seconds: number) => {
    if (!readingStatsKey) return;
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
  const macUpdate = useMacUpdate(() =>
    !activeReader && !importBusy.current && !importReport && !appleAccount.pending &&
    activeTab !== 'agent' && !agentDrawerOpen && !isDraggingFile &&
    audiobook.status !== 'playing' && audiobook.status !== 'loading'
  );

  const canSyncInForeground = Boolean(
    appleAccount.status.icloudEnabled && !activeReader && !importing &&
    audiobook.status !== 'playing' && audiobook.status !== 'loading'
  );
  const runAppleAccountAction = appleAccount.run;
  useEffect(() => {
    if (!canSyncInForeground) return;
    const syncVisibleLibrary = () => {
      if (document.visibilityState === 'visible') void runAppleAccountAction('syncICloud');
    };
    const timer = window.setInterval(syncVisibleLibrary, 3 * 60_000);
    document.addEventListener('visibilitychange', syncVisibleLibrary);
    window.addEventListener('focus', syncVisibleLibrary);
    syncVisibleLibrary();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', syncVisibleLibrary);
      window.removeEventListener('focus', syncVisibleLibrary);
    };
  }, [canSyncInForeground, runAppleAccountAction]);

  function lockPrivateShelf() {
    const attempting = privateAuthAttempt.current !== null;
    privateAuthAttempt.current = null;
    setPrivateAuthPending(false);
    setPrivateShelfOpen(false);
    if (!nativeIosBack || (!privateUnlocked && !attempting)) return;
    setPrivateUnlocked(false);
    setPrivateLockRevision((revision) => revision + 1);
    setNotesFilters(DEFAULT_NOTES_FILTERS);
    setMindMapTarget((target) => target?.book.isPrivate ? null : target);
    setActiveReader((reader) => books.find((book) => book.id === reader?.bookId)?.isPrivate ? null : reader);
    if (audiobook.book?.isPrivate) audiobook.stop();
    void invoke('ios_lock_private_shelf').catch(() => {});
  }

  const relockPrivateShelf = useEffectEvent(() => flushSync(lockPrivateShelf));
  useEffect(() => {
    if (!nativeIosBack) return;
    const onLock = () => relockPrivateShelf();
    window.addEventListener('plip:lock-private-shelf', onLock);
    return () => window.removeEventListener('plip:lock-private-shelf', onLock);
  }, [nativeIosBack]);

  const leavePrivateShelf = useEffectEvent(() => lockPrivateShelf());
  useLayoutEffect(() => {
    if (activeTab !== 'shelf') leavePrivateShelf();
  }, [activeTab]);

  async function togglePrivateShelf() {
    if (privateShelfOpen) {
      lockPrivateShelf();
      return;
    }
    if (!nativeIosBack) {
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
    if (!openBook(book, { chapterIndex: chapterIndex ?? book.progress.chapterIndex })) {
      return { error: translate("未能解锁私密书架，请重试。") };
    }
    return audiobook.openBookForListening(book, { chapterIndex, autoPlay: true });
  }

  const handleImportFiles = useCallback(
    async (sources: (File | NativeBookSource)[]) => {
      if (!sources.length) return;
      if (importBusy.current) {
        showToast(translate('请等待当前导入完成。'));
        return;
      }

      importBusy.current = true;
      setImporting(true);
      let imported = 0;
      let lastImported: BookMeta | null = null;
      const failures: ImportFailure[] = [];

      try {
        const support = importSupport ?? await readBookConversionSupport().catch(() => undefined);
        for (const [index, source] of sources.entries()) {
          const name = source.name;
          setImportStatus(translate("正在解析 ({value1}/{length})：{name}", { value1: index + 1, length: sources.length, name }));
          try {
            const issue = bookImportProblem(name, support);
            if (issue) throw new Error(issue);
            const file = source instanceof File ? source : await source.read();
            const parsed = await parseBookFile(file, (stepMsg) => {
              setImportStatus(`(${index + 1}/${sources.length}) ${stepMsg}`);
            });
            await saveBookWithChapters(parsed.meta, parsed.chapters, file);
            imported++;
            lastImported = parsed.meta;
          } catch (err) {
            failures.push({ name, reason: localizeNativeError(err) });
          }
        }
        if (imported) await refreshLibrary();
        if (!failures.length) {
          showToast(
            imported === 1 && lastImported
              ? {
                label: translate("导入成功"),
                bookTitle: lastImported.title,
                chapterCount: translate("{count} 章", { count: lastImported.totalChapters }),
              }
              : translate("成功导入 {successCount} 本电子书", { successCount: imported })
          );
        }
      } catch (error) {
        showToast(localizeNativeError(error));
      } finally {
        if (failures.length) setImportReport({ imported, failures });
        importBusy.current = false;
        setImporting(false);
        setImportStatus(null);
      }
    },
    [importSupport, refreshLibrary, showToast]
  );

  const drainIosImport = useEffectEvent(async () => {
    const drain = iosImportDrain.current;
    if (drain.active) {
      drain.requested = true;
      return;
    }
    if (importBusy.current || importReport) return;
    drain.active = true;
    try {
      const files = await readIosImportInbox();
      // A file picker can finish while the inbox is being read.
      if (importBusy.current || !files.length) return;
      const pending = files.filter(file => !drain.processed.has(file.id));
      if (pending.length) {
        await handleImportFiles(pending);
        pending.forEach(file => drain.processed.add(file.id));
      }
      await finishIosImportInbox(files.map(file => file.id));
      files.forEach(file => drain.processed.delete(file.id));
    } catch (error) {
      showToast(localizeNativeError(error));
    } finally {
      drain.active = false;
      if (drain.requested) {
        drain.requested = false;
        setIosImportRevision(revision => revision + 1);
      }
    }
  });

  useEffect(() => {
    if (nativeIosBack && !importing && !importReport) void drainIosImport();
  }, [nativeIosBack, importing, importReport, iosImportRevision]);

  useEffect(() => {
    if (!nativeIosBack) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const reloadInbox = () => setIosImportRevision(revision => revision + 1);
    const reloadWhenVisible = () => {
      if (document.visibilityState === 'visible') reloadInbox();
    };
    void subscribeIosImportInbox(failed => {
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
    window.addEventListener('focus', reloadInbox);
    document.addEventListener('visibilitychange', reloadWhenVisible);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('focus', reloadInbox);
      document.removeEventListener('visibilitychange', reloadWhenVisible);
    };
  }, [nativeIosBack, showToast]);

  const importZlibBook = async (book: ZlibBook, loadFile: () => Promise<File>) => {
    const source = editionId(book);
    const saveEdition = async () => {
      if ((await getAllBooks()).some((item) => item.zlibEditionId === source)) return;
      const issue = bookImportProblem(editionFilename(book), importSupport);
      if (issue) throw new Error(issue);
      const file = await loadFile();
      const parsed = await parseBookFile(file);
      parsed.meta.zlibEditionId = source;
      if (book.author) parsed.meta.author = book.author;
      if (!parsed.meta.coverDataUrl && book.cover) parsed.meta.coverDataUrl = await readZlibCover(book.cover);
      try {
        await saveBookWithChapters(parsed.meta, parsed.chapters, file);
      } catch {
        throw 'import_failed';
      }
    };
    // Separate browser tabs share the same bookshelf.
    if (navigator.locks) await navigator.locks.request(`zlib-import-${source}`, saveEdition);
    else await saveEdition();
    await refreshLibrary();
    showToast(translate("《{title}》已加入书架", { title: book.title }));
  };

  const handleImportPastedArticle = useCallback(
    async (title: string, author: string, rawText: string) => {
      const parsed = createBookFromPastedArticle(title, author, rawText);
      await saveBookWithChapters(parsed.meta, parsed.chapters);
      void refreshLibrary().catch(error => console.error('Could not refresh the library after import', error));
      showToast(translate("已导入文章《{title}》到书架", { title: parsed.meta.title }));
    },
    [refreshLibrary, showToast]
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
    if (importReport) return;
    if (importBusy.current) {
      showToast(translate('请等待当前导入完成。'));
      return;
    }
    // Android's WebView file chooser turns content URIs into File objects.
    if (inTauri && !/\bAndroid\b/i.test(navigator.userAgent)) {
      try {
        await handleImportFiles(await pickNativeBookSources());
      } catch (error) {
        showToast(localizeNativeError(error));
      }
      return;
    }
    fileInputRef.current?.click();
  }, [handleImportFiles, importReport, inTauri, showToast]);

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
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        if (activeReader) {
          setAgentDrawerOpen((v) => !v);
        } else {
          setActiveTab(activeTab === 'agent' ? 'shelf' : 'agent');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeReader, activeTab, handleTriggerImport, handleUpdateSettings, showToast]);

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

  const handleDeleteBooks = useCallback(
    async (ids: string[]) => {
      for (const id of ids) {
        if (audiobook.book?.id === id) audiobook.stop();
        await deleteBook(id);
      }
      if (activeReader && ids.includes(activeReader.bookId)) setActiveReader(null);
      await refreshLibrary();
      showToast(translate("已从书架移除 {length} 本书", { length: ids.length }));
    },
    [activeReader, audiobook, refreshLibrary, showToast]
  );

  const handleImportCloudBook = useCallback(async (file: File) => {
    if (importBusy.current) throw new Error(translate('请等待当前导入完成。'));
    importBusy.current = true;
    try {
      const parsed = await parseBookFile(file);
      await saveBookWithChapters(parsed.meta, parsed.chapters, file);
      await refreshLibrary();
    } finally {
      importBusy.current = false;
    }
  }, [refreshLibrary]);

  const handleExportBookNotes = useCallback(
    async (book: BookMeta) => {
      const [annos, bms] = await Promise.all([
        getAnnotationsForBook(book.id),
        getBookmarksForBook(book.id),
      ]);
      const md = formatNotesAsMarkdown(book, annos, bms);
      const result = await saveNativeTextFile(translate("{title}-读书笔记.md", { title: book.title }), md, ['md']);
      if (result === 'cancelled') return;
      if (result === 'unavailable') {
        downloadTextFile(translate("{title}-读书笔记.md", { title: book.title }), md, 'text/markdown;charset=utf-8');
      }
      showToast(translate("已导出《{title}》笔记 ({length} 条)", { title: book.title, length: annos.length }));
    },
    [showToast]
  );

  const isDark = settings.appAppearance === 'dark';
  const activeBookForReader = activeReader
    ? accessibleBooks.find((b) => b.id === activeReader.bookId) ?? null
    : null;
  const workspaceBehindReader = Boolean(activeBookForReader);
  const embeddedAgentOpen = activeTab === 'agent' && Boolean(agentPageHost);
  const keepEmbeddedAgent = workspaceBehindReader && embeddedAgentOpen && !agentDrawerOpen;
  const agentOpen = activeBookForReader ? agentDrawerOpen || keepEmbeddedAgent : embeddedAgentOpen;
  useEffect(() => {
    if (agentOpen) setAgentWasOpened(true);
  }, [agentOpen]);

  const closeAgent = () => {
    if (activeBookForReader) setAgentDrawerOpen(false);
    else setActiveTab('shelf');
  };

  const renderAgentFallback = (failed: boolean) => {
    if (!agentOpen) return null;
    if (activeBookForReader && !keepEmbeddedAgent) {
      return (
        <Drawer label={translate("AI")} onClose={closeAgent}>
          <DrawerHeader title={translate("AI")} onClose={closeAgent} />
          <DeferredViewStatus failed={failed} />
        </Drawer>
      );
    }
    return agentPageHost
      ? createPortal(<DeferredViewStatus failed={failed} onBack={closeAgent} />, agentPageHost)
      : null;
  };

  const navItems: Array<{
    id: AppTab;
    label: string;
    icon: typeof BookOpen;
    badge?: number;
  }> = [
    { id: 'shelf', label: translate("书架"), icon: BookOpen, badge: books.length || undefined },
    ...(ZLIBRARY_ENABLED ? [{ id: 'search' as const, label: 'ZLibrary', icon: Search }] : []),
    { id: 'agent', label: translate("AI"), icon: Bot },
    { id: 'notes', label: translate("笔记"), icon: Highlighter, badge: accessibleAnnotations.length || undefined },
    { id: 'profile', label: translate("我的"), icon: User },
  ];
  const mobileTabStyle = {
    '--plip-tab-count': navItems.length,
    '--plip-tab-index': Math.max(0, navItems.findIndex((item) => item.id === activeTab)),
  } as CSSProperties;

  const activePageContext = useMemo<ActivePageContext>(() => {
    if (activeBookForReader && !keepEmbeddedAgent) {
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
    if (ZLIBRARY_ENABLED && activeTab === 'search') return { area: 'shelf', label: translate("ZLibrary 搜书"), book: null };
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
    activeTab,
    publicAnnotations.length,
    books,
  ]);

  const handleCycleMiniRate = useCallback(() => {
    const steps = [0.75, 1.0, 1.25, 1.5, 2.0, 2.5].filter(rate => rate <= maxAudiobookRate);
    const idx = steps.findIndex((r) => Math.abs(r - audiobook.rate) < 0.08);
    const next = steps[(idx + 1) % steps.length];
    audiobook.setRate(next);
    showToast(translate("听书倍速：{value1}x", { value1: next.toFixed(next % 1 === 0 ? 1 : 2) }));
  }, [audiobook, showToast]);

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
  }, [audiobook, showToast]);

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

  const showMiniPlayer = Boolean(audiobook.book && (canReadPrivate || !audiobook.book.isPrivate));
  const goToNarration = () => {
    if (!audiobook.book) return;
    openBook(audiobook.book, {
      chapterIndex: audiobook.chapterIndex,
      blockIndex: audiobook.currentSentence?.blockIndex,
    });
  };

  const activeVoiceName = useMemo(
    () => audiobook.translationLanguage ? translationLanguages[audiobook.translationLanguage]
      : localizeLabel(getEdgeVoiceById(ttsSettings.edgeVoice).name),
    [audiobook.translationLanguage, locale, ttsSettings.edgeVoice],
  );

  const readerPlayer = (mobile: boolean) => showMiniPlayer && audiobook.book ? (
    <MiniPlayerBar
      book={audiobook.book}
      chapterTitle={audiobook.currentChapter?.title ?? ''}
      currentSentence={audiobook.currentSentence}
      voiceName={activeVoiceName}
      sleepTimer={audiobook.sleepTimer}
      sleepRemainingSec={audiobook.sleepRemainingSec}
      status={audiobook.status}
      rate={audiobook.rate}
      inReader
      inReaderToolbar={mobile}
      desktopOnly={!mobile}
      onExpand={goToNarration}
      onTogglePlay={audiobook.togglePlay}
      onSkipSeconds={audiobook.skipSeconds}
      onCycleRate={handleCycleMiniRate}
      onCycleSleep={handleCycleMiniSleep}
      onStop={audiobook.stop}
    />
  ) : null;

  return (
    <div
      className="relative flex h-full w-screen flex-col overflow-hidden bg-[var(--plip-surface)] sm:bg-[var(--plip-bg)] text-[var(--plip-ink)] select-none"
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
        accept={SUPPORTED_EXTENSIONS.join(',')}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) handleImportFiles(files);
          e.target.value = '';
        }}
      />
      {isDraggingFile && (
        <div role="status" className="pointer-events-none fixed inset-x-3 bottom-[max(16px,env(safe-area-inset-bottom))] z-[75] flex justify-center sm:left-auto">
          <div className="flex w-full max-w-sm items-center gap-3 rounded-xl border border-dashed border-[var(--plip-accent)] bg-[var(--plip-surface)] px-4 py-3 shadow-xl">
            <Upload className="size-5 shrink-0 text-[var(--plip-accent)]" />
            <div>
              <h3 className="text-sm font-bold">{translate("松开即可导入电子书")}</h3>
              <p className="text-xs text-[var(--plip-ink-soft)]">{translate("电子书、漫画和文档")}</p>
            </div>
          </div>
        </div>
      )}

      <ScreenPresence key={privateLockRevision}>{activeBookForReader && (
        <div
          key="reader"
          data-ios-back-screen={nativeIosBack ? '' : undefined}
          data-paper={settings.theme}
          className="plip-reader-screen relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-paper)] select-text"
        >
          <div ref={paperStage} data-paper={settings.theme}
            className="plip-page-stage min-h-0 flex-1 overflow-hidden">
            <DeferredView key={activeBookForReader.id} fallback={failed => (
              <DeferredViewStatus failed={failed} onBack={returnToBookshelf} />
            )}>
              <ReaderView
                ref={readerViewRef}
                book={activeBookForReader}
                destination={activeReader}
                settings={settings}
                onReadingActivity={recordReadingTime}
                aiSettings={aiSettings}
                onOpenAiSettings={() => setAgentSettingsOpen(true)}
                audioChapterIndex={
                  audiobook.book?.id === activeBookForReader.id ? audiobook.chapterIndex : null
                }
                audioActiveBlockIndex={audiobook.currentSentence?.blockIndex ?? null}
                audioSentenceText={audiobook.currentSentence?.text ?? null}
                audioTranslationLanguage={audiobook.book?.id === activeBookForReader.id ? audiobook.translationLanguage : null}
                isAudioPlayingForThisBook={
                  audiobook.book?.id === activeBookForReader.id &&
                  (audiobook.status === 'playing' || audiobook.status === 'loading')
                }
                isAudioPausedForThisBook={
                  audiobook.book?.id === activeBookForReader.id && audiobook.status === 'paused'
                }
                hasMiniPlayer={showMiniPlayer && Boolean(audiobook.book)}
                mobilePlayer={readerPlayer(true)}
                onBack={returnToBookshelf}
                onStartListening={(chIdx, blockIdx, translationLanguage) => {
                  audiobook.openBookForListening(activeBookForReader, {
                    chapterIndex: chIdx,
                    blockIndex: blockIdx,
                    translationLanguage: translationLanguage === undefined && audiobook.book?.id === activeBookForReader.id
                      ? audiobook.translationLanguage : translationLanguage,
                    autoPlay: true,
                  });
                }}
                onSwitchListeningLanguage={audiobook.switchNarrationLanguage}
                onToggleAudioPlay={audiobook.togglePlay}
                onUpdateBook={handleUpdateBook}
                onUpdateSettings={handleUpdateSettings}
                onOpenAgentDrawer={openAgentDrawer}
                onToast={showToast}
              />
            </DeferredView>
          </div>
          <MotionPresence>{readerPlayer(false)}</MotionPresence>
        </div>
      )}</ScreenPresence>
        <div
          key="workspace"
          data-ios-back-reveal={nativeIosBack && workspaceBehindReader ? '' : undefined}
          inert={workspaceBehindReader}
          className={`plip-safe-top plip-safe-x flex flex-1 overflow-hidden bg-[var(--plip-surface)] ${workspaceBehindReader ? 'plip-ios-back-retained absolute inset-0' : ''}`}
        >
          {/* 3-Tier Adaptive Navigation Rail: Bottom Bar (<640px) -> Compact Icon Rail (640-1023px) -> Slim macOS Sidebar (>=1024px) */}
          <aside className="hidden sm:flex sm:w-[76px] lg:w-[192px] shrink-0 flex-col border-r border-[var(--plip-border)] bg-[var(--plip-surface-muted)]/72 backdrop-blur-xl transition-[width] duration-200">
            <div data-tauri-drag-region className={inTauri ? 'h-10 shrink-0' : 'h-3.5 shrink-0'} />

            <div
              data-tauri-drag-region
              className="flex items-center justify-center lg:justify-start gap-2 px-2 lg:px-4 pb-4"
            >
              <PlipLogo size={26} className="shrink-0 drop-shadow-xs" />
              <span className="hidden lg:inline text-[14.5px] font-bold tracking-tight truncate">
                Plip
              </span>
            </div>

            <nav className="flex-1 space-y-0.5 px-2 lg:px-2.5">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => setActiveTab(item.id)}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className={`relative flex w-full flex-col lg:flex-row items-center justify-center lg:justify-between rounded-xl px-1.5 py-2 lg:px-3 lg:py-2 text-[10px] lg:text-[13px] font-medium whitespace-nowrap transition cursor-pointer ${
                      active
                        ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] font-semibold shadow-[0_1px_3px_rgba(15,23,42,0.06)]'
                        : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface)]/55 hover:text-[var(--plip-ink)]'
                    }`}
                  >
                    <span className="flex flex-col lg:flex-row items-center gap-0.5 lg:gap-2.5">
                      <Icon className="size-[18px]" />
                      <span>{item.label}</span>
                    </span>
                    {item.id === 'agent' ? (
                      <kbd className="hidden lg:inline rounded-md bg-[var(--plip-surface-muted)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--plip-ink-muted)]">
                        ⌘J
                      </kbd>
                    ) : item.badge !== undefined ? (
                      <span
                        className={`hidden lg:inline text-[11px] font-medium tabular-nums ${
                          active ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink-muted)]'
                        }`}
                      >
                        {item.badge}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </nav>

            {/* Minimal Single-Action Footer: Appearance Toggle Only */}
            <div className="border-t border-[var(--plip-border)]/75 p-2 lg:px-2.5 lg:py-2">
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

          {/* Content Stage */}
          <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)]">
            {/* macOS Narrow-Window Traffic-Light Safe Drag Strip when Sidebar collapses (<640px desktop only) */}
            {inTauri && (
              <div
                data-tauri-drag-region
                className="sm:hidden pointer-coarse:hidden flex h-8 shrink-0 items-center justify-center gap-1 border-b border-[var(--plip-border)]/60 bg-[var(--plip-surface)]/90 px-20 text-[11px] font-semibold text-[var(--plip-ink-muted)]"
              >
                <PlipLogo size={18} className="pointer-events-none shrink-0" />
                <span className="truncate">Plip</span>
              </div>
            )}

            <main key={activeTab} className="plip-motion-page plip-page-stage relative min-w-0 flex-1 overflow-hidden">
              {activeTab === 'shelf' && (
                <BookshelfView
                  key={privateLockRevision}
                  showPrivateShelf={privateShelfOpen && canReadPrivate}
                  privateAuthPending={privateAuthPending}
                  onTogglePrivateShelf={togglePrivateShelf}
                  onOpenOnlineSearch={ZLIBRARY_ENABLED ? (query) => {
                    setOnlineSearchQuery(query);
                    setActiveTab('search');
                  } : undefined}
                  books={books}
                  libraryRevision={libraryRevision}
                  libraryStatus={libraryStatus}
                  onRetryLibrary={loadLibrary}
                  annotationCounts={annotationCounts}
                  dailyStats={dailyStats}
                  importing={importing}
                  importStatus={importStatus}
                  onTriggerImport={handleTriggerImport}
                  onImportPastedArticle={handleImportPastedArticle}
                  onOpenBook={openBook}
                  onOpenMindMap={handleOpenMindMapFromShelf}
                  onListenBook={(book) => {
                    if (!openBook(book, {
                      chapterIndex: book.progress.chapterIndex,
                      blockIndex: book.progress.blockIndex,
                    })) return;
                    audiobook.openBookForListening(book, { autoPlay: true });
                  }}
                  onDeleteBooks={handleDeleteBooks}
                  onUpdateBook={(bookId, update) => {
                    if (nativeIosBack && update.isPrivate && audiobook.book?.id === bookId) audiobook.stop();
                    handleUpdateBook(bookId, update);
                  }}
                  onExportBookNotes={handleExportBookNotes}
                  onOpenStatsProfile={() => setActiveTab('profile', 'stats')}
                />
              )}

              {ZLIBRARY_ENABLED && activeTab === 'search' && (
                <ZlibSearchView
                  initialQuery={onlineSearchQuery}
                  books={accessibleBooks}
                  importSupport={importSupport}
                  onImport={importZlibBook}
                  loginOpen={zlibLoginOpen}
                  loginInDrawer={zlibLoginInDrawer}
                  onOpenLogin={openZlibLogin}
                  onCloseLogin={closeZlibLogin}
                />
              )}

              {activeTab === 'agent' && <div ref={setAgentPageHost} className="h-full" />}

              {activeTab === 'notes' && (
                <NotesCenterView
                  key={privateLockRevision}
                  books={accessibleBooks}
                  annotations={accessibleAnnotations}
                  filters={notesFilters}
                  onFiltersChange={setNotesFilters}
                  onOpenBookAt={openAnnotation}
                  onAskAiAboutNote={(book, annotation) => {
                    const opened = openAgentDrawer({
                      bookId: book.id,
                      quote: annotation.quote,
                      prompt: translate("请结合上下文与全书 RAG 依据，深度解读这句话的含义与启发。"),
                      autoSend: true,
                    });
                    if (opened) openAnnotation(book, annotation);
                  }}
                  onUpdateAnnotation={async (updated) => {
                    await saveAnnotation(updated);
                    setAllAnnotations((current) => [updated, ...current.filter((item) => item.id !== updated.id)]);
                  }}
                  onDeleteAnnotation={async (id) => {
                    await deleteAnnotation(id);
                    setAllAnnotations((current) => current.filter((item) => item.id !== id));
                    showToast(translate("已删除该条笔记"));
                  }}
                  onExportBookNotes={handleExportBookNotes}
                />
              )}

              {activeTab === 'profile' && (
                <ProfileStatsView
                  macUpdate={macUpdate}
                  appleAccount={appleAccount}
                  section={profileSection}
                  onSectionChange={(section) => setActiveTab('profile', section)}
                  books={accessibleBooks}
                  annotations={accessibleAnnotations}
                  dailyStats={dailyStats}
                  ttsSettings={ttsSettings}
                  aiSettings={aiSettings}
                  edgeStatus={audiobook.edgeStatus}
                  onUpdateTtsSettings={handleUpdateTtsSettings}
                  onUpdateAiSettings={handleUpdateAiSettings}
                  onPreviewEdgeVoice={audiobook.previewEdgeVoice}
                  importSupport={importSupport}
                  onImportCloudBook={handleImportCloudBook}
                  onPickCloudFiles={handleTriggerImport}
                />
              )}
            </main>

            {!zlibLoginPageOpen && (
              <div
                ref={bindBottomChrome}
                className={`pointer-events-none absolute inset-x-0 bottom-0 z-30 flex flex-col gap-2 ${showMiniPlayer ? 'sm:pb-4' : ''}`}
              >
                <MotionPresence key={privateLockRevision}>{showMiniPlayer && audiobook.book && (
                  <MiniPlayerBar
                    book={audiobook.book}
                    chapterTitle={audiobook.currentChapter?.title ?? ''}
                    currentSentence={audiobook.currentSentence}
                    sentenceIndex={audiobook.sentenceIndex}
                    totalSentences={audiobook.sentences.length}
                    voiceName={activeVoiceName}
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
                    onStop={audiobook.stop}
                  />
                )}</MotionPresence>

                <div className="flex justify-center sm:hidden px-3.5 pb-[max(10px,calc(env(safe-area-inset-bottom,0px)-6px))]">
                  <nav
                    aria-label={translate("主导航")}
                    style={mobileTabStyle}
                    className={`pointer-events-auto relative grid w-full max-w-[404px] ${ZLIBRARY_ENABLED ? 'grid-cols-5' : 'grid-cols-4'} items-center gap-0.5 rounded-[26px] bg-[var(--plip-surface)]/80 p-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.11),0_2px_6px_rgba(15,23,42,0.05),inset_0_1px_0_rgba(255,255,255,0.48)] backdrop-blur-2xl backdrop-saturate-150`}
                  >
                    <span aria-hidden="true" className="pointer-events-none absolute inset-1.5">
                      <span className="plip-tab-highlight" />
                    </span>
                    {navItems.map((item) => {
                      const Icon = item.icon;
                      const active = activeTab === item.id;
                      return (
                        <button
                          key={item.id}
                          onClick={() => setActiveTab(item.id)}
                          aria-current={active ? 'page' : undefined}
                          className={`relative flex min-h-11 flex-col items-center justify-center gap-1 rounded-[20px] py-1.5 text-[10px] leading-none transition-colors cursor-pointer ${
                            active
                              ? 'text-[var(--plip-accent)] font-semibold'
                              : 'text-[var(--plip-ink-soft)] font-medium hover:text-[var(--plip-ink)]'
                          }`}
                        >
                          <Icon className="size-5" />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </nav>
                </div>
              </div>
            )}
          </div>
        </div>
      {/* Bookshelf Mind Map Drawer */}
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

      {/* Global ⌘K Command Palette */}
      <MotionPresence key={`palette-${privateLockRevision}`}>{commandPaletteOpen && (
        <CommandPalette
          books={accessibleBooks}
          libraryRevision={libraryRevision}
          appAppearance={settings.appAppearance}
          onToggleAppearance={() => handleUpdateSettings({ appAppearance: isDark ? 'light' : 'dark' })}
          readingTheme={activeBookForReader ? settings.theme : undefined}
          activeEdgeVoice={ttsSettings.edgeVoice}
          onClose={() => setCommandPaletteOpen(false)}
          onOpenBook={openBook}
          onListenBook={(book) => {
            if (!openBook(book, {
              chapterIndex: book.progress.chapterIndex,
              blockIndex: book.progress.blockIndex,
            })) return;
            audiobook.openBookForListening(book, { autoPlay: true });
          }}
          onTriggerImport={handleTriggerImport}
          onSwitchTab={(tab) => {
            if (tab === 'agent' && activeBookForReader) {
              setAgentDrawerOpen(true);
              return;
            }
            setActiveReader(null);
            setActiveTab(tab);
          }}
          onChangeTheme={(theme) => handleUpdateSettings({ theme })}
          onSelectVoice={(voiceId) => {
            audiobook.setEdgeVoice(voiceId);
            showToast(translate("已切换 AI 主播：{name}", { name: localizeLabel(getEdgeVoiceById(voiceId).name) }));
          }}
        />
      )}</MotionPresence>

      {(activeBookForReader || activeTab !== 'profile' || (readingStatsKey && profileSection !== 'settings')) && <MacSoftwareUpdate update={macUpdate} notice />}
      {(agentOpen || agentWasOpened) && (
        <DeferredView fallback={renderAgentFallback}>
          <PlipAgentDrawer
            open={agentOpen}
            embeddedHost={activeBookForReader && !keepEmbeddedAgent ? null : agentPageHost}
            onClose={closeAgent}
            pageContext={activePageContext}
            launchPayload={agentLaunchPayload}
            onConsumeLaunch={(seq) => {
              setAgentLaunchPayload((prev) => (prev?.seq === seq ? null : prev));
            }}
            books={publicBooks}
            annotations={publicAnnotations}
            dailyStats={readingStatsKey ? dailyStats : null}
            readerSettings={settings}
            aiSettings={aiSettings}
            onOpenAiSettings={() => setAgentSettingsOpen(true)}
            onUpdateReaderSettings={handleUpdateSettings}
            onOpenBook={(book, chapterIndex, blockIndex, textOffset) =>
              openBook(book, { chapterIndex, blockIndex, textOffset })
            }
            onStartListening={startAgentListening}
            onToggleAudioPlay={audiobook.togglePlay}
            onSetAudioRate={audiobook.setRate}
            onSetEdgeVoice={audiobook.setEdgeVoice}
            onSetSleepTimer={audiobook.setSleepTimer}
            onAnnotationsMutated={refreshAnnotations}
            onToast={showToast}
          />
        </DeferredView>
      )}

      <MotionPresence>{agentSettingsOpen && (
        <Drawer label={translate("AI 设置")} onClose={() => setAgentSettingsOpen(false)} width="sm:max-w-[440px]">
          <DrawerHeader title={translate("AI 设置")} icon={<Sparkles className="size-4 text-[var(--plip-accent)]" />} onClose={() => setAgentSettingsOpen(false)} />
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
            <AgentSettingsFields settings={aiSettings} onChange={handleUpdateAiSettings} />
          </div>
        </Drawer>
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
      <div role="status" className="sr-only">
        {toast && (typeof toast === 'string' ? toast : [toast.label, toast.chapterCount, toast.bookTitle].join(' · '))}
      </div>
      <PopoverPresence>{toast ? (
        <div
          aria-hidden="true"
          className={`pointer-events-none fixed top-[calc(max(12px,env(safe-area-inset-top,0px))+10px)] z-[80] sm:top-14 ${typeof toast === 'string' ? 'left-1/2 -translate-x-1/2' : 'inset-x-3 flex justify-center'}`}
        >
          {typeof toast === 'string' ? (
            <div className="rounded-full bg-[var(--plip-popover-bg)] px-4 py-2 text-xs font-medium text-[var(--plip-popover-text)] shadow-xl">
              {toast}
            </div>
          ) : (
            <div className="flex w-max max-w-[min(100%,18rem)] items-center gap-2.5 rounded-xl bg-[var(--plip-surface)] px-3 py-2 text-[var(--plip-ink)] shadow-[var(--plip-shadow-lg)]">
              <CheckCircle2 className="size-5 text-[var(--plip-accent)]" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-[0.8125rem] leading-5 font-semibold">{toast.label}</span>
                  <span className="text-xs text-[var(--plip-ink-soft)]">{toast.chapterCount}</span>
                </div>
                <p dir="auto" className="truncate text-xs leading-4 text-[var(--plip-ink-soft)]">{toast.bookTitle}</p>
              </div>
            </div>
          )}
        </div>
      ) : null}</PopoverPresence>
    </div>
  );
}

export default App;
