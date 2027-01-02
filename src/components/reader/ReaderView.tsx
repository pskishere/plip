import { DismissStack } from '../../lib/reader/dismissStack';
import { MotionPresence, useMotionClosing } from '../common/MotionPresence';
import { translate, useLocale } from '../../lib/i18n';
import { COMIC_FORMATS, IMAGE_SPREAD_FORMATS, MEDIA_FORMATS } from '../../lib/parsers/bookFormats';
import React, { lazy, Suspense, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isWebArticleBook, resolveEffectiveReadingMode } from './readingModePolicy';
import type {
  AiChatMessage,
  AiSettings,
  Annotation,
  BookMeta,
  BookMetaUpdate,
  Bookmark,
  ChapterData,
  ReaderDestination,
  ReaderSettings,
  ReadingMode,
  ReadingProgress,
} from '../../types/book';
import { resolveTranslationTextColor } from '../../types/book';
import { deleteBookmark, saveAiChat } from '../../lib/storage/db';
import { hasMacOverlayTitlebar, hasWindowsCustomTitlebar, isTauriApp } from '../../lib/native/tauriBridge';
import { isIosDevice } from '../../lib/iosKeyboard';
import { useFoldableViewport } from '../../lib/foldable';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import type { WebParseOptions } from '../../lib/web/webPageExtractor';
import { useBookTranslation } from '../../hooks/useBookTranslation';
import { useBookStudyAnnotations } from '../../hooks/useBookStudyAnnotations';
import { StudyPopover } from './StudyPopover';
import { StudyParagraphCard } from './StudyParagraphCard';
import { StudySentenceHoverOverlay } from './StudySentencePill';
import { studyCardKey } from './studyTypes';
import { useTightSelectionHighlight } from './hooks/useTightSelectionHighlight';
import type { ChapterSegmentsHandle } from './ChapterSegments';
import { ReaderScrollStage } from './ReaderScrollStage';
import { ReaderPagedStage } from './ReaderPagedStage';
import { useComicReading, type ComicPosition } from '../../hooks/useComicReading';
import { useVideoSubtitles } from '../../hooks/useVideoSubtitles';
import { useMediaPlayback } from '../../hooks/useMediaPlayback';
import { ReaderOverlays } from './ReaderOverlays';
import { ReaderTopBar } from './ReaderTopBar';
import { ReaderGlobalPills, ReaderStagePills, type UndoJumpTarget } from './ReaderFloatingPills';
import {
  ReaderBottomHud,
  ReaderDesktopDock,
} from './ReaderHudBars';
import { ReaderDrawerStack } from './ReaderDrawerStack';
import { pdfPageForPosition, startsWithOriginalPdf } from './pdfPageLocations';
import { SelectionToolbar } from './SelectionToolbar';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import type {
  ReaderDrawerSession,
  ReaderNoteExportTarget,
} from './readerDrawerSlot';
import { useBuiltinPlugins } from '../../core/plugins/builtinPluginsContext';
import { plipHostEvents } from '../../core/plugins/hostEvents';
import { useReaderBlockDecorators } from '../../core/plugins/hostSlots';
import { captureVisiblePdfCanvasDataUrl } from '../../lib/ai/imageCapture';
import { publishLiveProgress } from '../../lib/reader/liveProgress';
import { ReaderHighlightStore } from '../../lib/reader/readerHighlightStore';
import { searchBookText } from '../../lib/text/librarySearch';
import type { TocTab } from './ReaderDrawers';
import { loadPdfOriginalView, type prepareOriginalPdf } from './originalPdfPrep';
import {
  ReaderClock,
  ReaderProgressPercent,
  getScrollRatio,
  isReadingSurfaceTap,
  reversePageDirection,
  type ActivePanel,
} from './readerParts';
import { useReaderChapters } from './hooks/useReaderChapters';
import { useRemoteProgressPrompt } from './hooks/useRemoteProgressPrompt';
import {
  SEARCH_RESULTS_LIMIT,
  useReaderSearch,
} from './hooks/useReaderSearch';
import { useReaderKeyboard } from './hooks/useReaderKeyboard';
import { useReaderPageGestures } from './hooks/useReaderPageGestures';
import { useReaderAnnotations } from './hooks/useReaderAnnotations';
import { useReaderNarrationFollow } from './hooks/useReaderNarrationFollow';
import { useScrollChapterSeam } from './hooks/useScrollChapterSeam';
import { useReaderWebMode } from './hooks/useReaderWebMode';
import { useReadingActivityTracker } from './hooks/useReadingActivityTracker';
import { useReaderPdfOriginal } from './hooks/useReaderPdfOriginal';
import { readExactLayoutViewport, useReaderPagination } from './hooks/useReaderPagination';
import { useReaderToolbarAndNav } from './hooks/useReaderToolbarAndNav';
import { useReaderSelectionActions } from './hooks/useReaderSelectionActions';
import { useReaderNativeMobile } from './hooks/useReaderNativeMobile';
import { useReaderBlocks } from './hooks/useReaderBlocks';
import { useReaderPluginDrawers } from './hooks/useReaderPluginDrawers';
import { useReaderStudyOverlay } from './hooks/useReaderStudyOverlay';
import { useReaderTopBarAutoHide } from './hooks/useReaderTopBarAutoHide';
import { useReaderTranslationPill } from './hooks/useReaderTranslationPill';

const PdfOriginalView = lazy(loadPdfOriginalView);
const ComicReadingSurface = lazy(() =>
  import('./ComicReadingSurface').then((m) => ({ default: m.ComicReadingSurface })),
);
const VideoReadingSurface = lazy(() =>
  import('./VideoReadingSurface').then((m) => ({ default: m.VideoReadingSurface })),
);
const ReaderWebUrlBar = lazy(() =>
  import('./ReaderWebUrlBar').then((m) => ({ default: m.ReaderWebUrlBar })),
);
const ReaderOriginalWebSurface = lazy(() =>
  import('./ReaderWebUrlBar').then((m) => ({ default: m.ReaderOriginalWebSurface })),
);

export interface ReaderViewHandle {
  isLeavingReader: () => boolean;
  goBack: () => void;
}

export interface ReaderInitialData {
  chapters: ChapterData[];
  comicPageBlocks?: number[][];
  loadedChapterIndices?: number[];
  chaptersFullyLoaded?: boolean;
  annotations: Annotation[];
  bookmarks: Bookmark[];
  chat: AiChatMessage[];
  pdfOriginal?: Awaited<ReturnType<typeof prepareOriginalPdf>>;
  initialWebMode?: 'reader' | 'source';
  pendingWebImport?: {
    saveToShelf: boolean;
    returnToShelfAfterSave?: boolean;
  };
}

interface ReaderViewProps {
  ref?: React.Ref<ReaderViewHandle>;
  book: BookMeta;
  destination: ReaderDestination | null;
  initialData: ReaderInitialData;
  settings: ReaderSettings;
  aiSettings: AiSettings;
  onOpenAiSettings: () => void;
  audioChapterIndex: number | null;
  audioActiveBlockIndex: number | null;
  audioSentenceText: string | null;
  audioSentenceStartOffset?: number | null;
  audioTranslationLanguage?: TranslationLanguage | null;
  isAudioPlayingForThisBook: boolean;
  isAudioPausedForThisBook?: boolean;
  hasMiniPlayer?: boolean;
  /** Reader stays mounted in the background while a local video keeps playing on the shelf. */
  parked?: boolean;
  onBack: () => void;
  onStartListening: (chapterIndex: number, blockIndex: number, language?: TranslationLanguage | null, textOffset?: number) => void;
  onSwitchListeningLanguage?: (language: TranslationLanguage | null) => void;
  onToggleAudioPlay?: () => void;
  /** Pause audiobook narration when video playback starts (mutual exclusion). */
  onVideoPlaybackStart?: () => void;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
  onReadingActivity: (seconds: number) => void;
  onUpdateSettings: (patch: Partial<ReaderSettings>) => void;
  onOpenAgentDrawer?: (opts?: {
    prompt?: string;
    quote?: string;
    imageDataUrl?: string;
    bookId?: string;
    autoSend?: boolean;
  }) => void;
  onOpenSourceUrl?: (url: string, force?: boolean, options?: WebParseOptions) => Promise<boolean | void>;
  onSaveSourceAsNewBook?: (url: string, options?: WebParseOptions) => Promise<void>;
  onAppendSourceChapter?: (url: string, options?: WebParseOptions) => Promise<void>;
  noteExportTargets?: ReadonlyArray<ReaderNoteExportTarget>;
  onExportNotesToPlugin?: (pluginId: string, book: BookMeta) => Promise<void>;
  backLabel?: string;
  backDesktopLabel?: string;
  extraHeaderActions?: React.ReactNode;
  disableTranslation?: boolean;
  autoStartTranslation?: boolean;
  disableListening?: boolean;
  disableBookmark?: boolean;
  hideWebUrlBar?: boolean;
  hideProgress?: boolean;
  showPaperThemePicker?: boolean;
  onToast: (message: string) => void;
}

function comicPreferences(book: BookMeta, data: ReaderInitialData, readingMode: ReadingMode) {
  const longStrip = data.chapters.some(chapter => chapter.blocks.some(block =>
    block.type === 'image' && block.width && block.height && block.height > block.width * 2.7));
  const fallback = longStrip ? 'scroll' : readingMode;
  try {
    const value = JSON.parse(localStorage.getItem(`plip.comic-reader.${book.id}`) ?? 'null');
    const mode: ReadingMode = value?.layout === 'strip' ? 'scroll' : value?.layout === 'page' ? 'paged' :
      value?.layout === 'spread' ? 'dual' : fallback;
    return { mode, direction: value?.direction === 'rtl' ? 'rtl' as const : 'ltr' as const };
  } catch {
    return { mode: fallback, direction: 'ltr' as const };
  }
}

export const ReaderView = React.memo(function ReaderView({
  ref,
  book,
  destination,
  initialData,
  settings: readerSettings,
  aiSettings,
  onOpenAiSettings,
  audioChapterIndex,
  audioActiveBlockIndex,
  audioSentenceText,
  audioSentenceStartOffset = null,
  audioTranslationLanguage,
  isAudioPlayingForThisBook,
  isAudioPausedForThisBook = false,
  hasMiniPlayer = false,
  parked = false,
  onBack,
  onStartListening,
  onSwitchListeningLanguage,
  onToggleAudioPlay,
  onVideoPlaybackStart,
  onUpdateBook,
  onReadingActivity,
  onUpdateSettings,
  onOpenAgentDrawer,
  onOpenSourceUrl,
  noteExportTargets,
  onExportNotesToPlugin,
  backLabel,
  backDesktopLabel,
  extraHeaderActions,
  disableTranslation = false,
  autoStartTranslation,
  disableListening = false,
  disableBookmark = false,
  hideWebUrlBar = false,
  hideProgress = false,
  showPaperThemePicker = false,
  onToast,
}: ReaderViewProps) {
  // Built-in plugin flags: disabling Notes/AI hides reader entry points without touching stored data.
  const { prefs: builtinPluginPrefs, isPluginEnabled } = useBuiltinPlugins();
  const notesEnabled = builtinPluginPrefs.notes;
  const aiEnabled = builtinPluginPrefs.ai;
  const blockDecorators = useReaderBlockDecorators(Boolean(book.isPrivate), isPluginEnabled);
  const leavingScreen = useMotionClosing() || parked;
  const comicEnabled = COMIC_FORMATS.has(book.format) || Boolean(initialData.comicPageBlocks);
  const isWebArticle = isWebArticleBook(book, comicEnabled);
  const [comicOptions, setComicOptions] = useState(() =>
    comicEnabled ? comicPreferences(book, initialData, readerSettings.readingMode) : null);
  const [webReadingMode, setWebReadingMode] = useState<ReadingMode | null>(() =>
    isWebArticle ? 'scroll' : null);
  const settings = useMemo(() => {
    const effectiveReadingMode = resolveEffectiveReadingMode({
      globalReadingMode: readerSettings.readingMode,
      comicMode: comicOptions?.mode ?? null,
      isWebArticle,
      webReadingMode,
    });
    return effectiveReadingMode === readerSettings.readingMode
      ? readerSettings
      : { ...readerSettings, readingMode: effectiveReadingMode };
  }, [comicOptions?.mode, isWebArticle, readerSettings, webReadingMode]);
  const updateComicOptions = useCallback((patch: Partial<NonNullable<typeof comicOptions>>) => {
    if (!comicOptions) return;
    const next = { ...comicOptions, ...patch };
    setComicOptions(next);
    try {
      const layout = next.mode === 'scroll' ? 'strip' : next.mode === 'dual' ? 'spread' : 'page';
      localStorage.setItem(`plip.comic-reader.${book.id}`, JSON.stringify({ layout, direction: next.direction }));
    } catch {
      // The reader can still use these preferences for the current session.
    }
  }, [book.id, comicOptions]);
  const { chapterIndex: initialChapterIndex, blockIndex: initialBlockIndex } = destination ?? {};
  const lastDestination = useRef(destination);
  const bookRef = useRef(book);
  bookRef.current = book;
  const bookAssetRevision = useContext(BookAssetRevisionContext);
  const isDark = settings.theme === 'dark';
  const inTauri = isTauriApp();
  const macOverlayTitlebar = hasMacOverlayTitlebar();
  const winCustomTitlebar = hasWindowsCustomTitlebar();
  const isPaginatedMode = settings.readingMode === 'dual' || settings.readingMode === 'paged';

  const [pdfOriginalOpen, setPdfOriginalOpen] = useState(() => startsWithOriginalPdf(book, destination));
  const OriginalPdfView = initialData.pdfOriginal?.View ?? PdfOriginalView;
  const [chapterIndex, setChapterIndex] = useState(() =>
    Math.min(
      Math.max(0, initialChapterIndex ?? book.progress.chapterIndex),
      Math.max(0, Math.min(book.totalChapters, initialData.chapters.length) - 1)
    )
  );
  const [aiMessages, setAiMessages] = useState(initialData.chat);
  const [activePanel, setActivePanel] = useState<ActivePanel>('none');
  const canUseAi = aiEnabled && !book.isPrivate;
  useEffect(() => {
    if (!notesEnabled && activePanel === 'notes') setActivePanel('none');
    if (!canUseAi && activePanel === 'ai') setActivePanel('none');
  }, [activePanel, canUseAi, notesEnabled]);
  const tocTab: TocTab | null =
    activePanel === 'toc'
      ? 'toc'
      : activePanel === 'bookmarks'
        ? 'bookmarks'
        : null;

  const [previewImage, setPreviewImage] = useState<{ src: string; caption?: string } | null>(null);
  const openImagePreview = useCallback((src: string, caption?: string) => {
    setPreviewImage({ src, caption });
  }, []);
  const [flashingBlock, setFlashingBlock] = useState<number | null>(null);
  const flashBlockTimerRef = useRef<number | null>(null);
  const flashBlock = useCallback((blockIndex: number) => {
    if (flashBlockTimerRef.current !== null) {
      window.clearTimeout(flashBlockTimerRef.current);
    }
    setFlashingBlock(blockIndex);
    flashBlockTimerRef.current = window.setTimeout(() => {
      flashBlockTimerRef.current = null;
      setFlashingBlock(null);
    }, 1900);
  }, []);
  useEffect(() => () => {
    if (flashBlockTimerRef.current !== null) {
      window.clearTimeout(flashBlockTimerRef.current);
      flashBlockTimerRef.current = null;
    }
  }, []);
  const [pendingAiQuote, setPendingAiQuote] = useState<{
    text: string;
    blockIndex: number;
    autoTrigger?: boolean;
    prompt?: string;
  } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const foldable = useFoldableViewport();

  // Immersive HUD: starts hidden in paginated/dual modes for pure paper calm (tap center or press H to reveal!).
  // `topBarAutoHidden` lets ONLY the top bar (back/title/translate bar) auto-hide after 5s
  // of idle time without hiding the bottom mini-player or toolbar.
  const [showHud, setShowHudRaw] = useState(() => pdfOriginalOpen || settings.readingMode === 'scroll' || hasMiniPlayer);
  const [topBarAutoHidden, setTopBarAutoHidden] = useState(false);
  const showHudRef = useRef(showHud);
  showHudRef.current = showHud;
  const topBarAutoHiddenRef = useRef(topBarAutoHidden);
  topBarAutoHiddenRef.current = topBarAutoHidden;

  const setShowHud: React.Dispatch<React.SetStateAction<boolean>> = useCallback((action) => {
    const prev = showHudRef.current;
    if (typeof action === 'function') {
      // When the top bar auto-hid while the rest of the HUD stayed open, tapping
      // blank space reveals the top bar first instead of requiring two taps.
      if (prev && topBarAutoHiddenRef.current) {
        topBarAutoHiddenRef.current = false;
        setTopBarAutoHidden(false);
        return;
      }
      const next = action(prev);
      showHudRef.current = next;
      topBarAutoHiddenRef.current = false;
      setTopBarAutoHidden(false);
      setShowHudRaw(next);
      return;
    }
    showHudRef.current = action;
    topBarAutoHiddenRef.current = false;
    setTopBarAutoHidden(false);
    setShowHudRaw(action);
  }, []);

  const prevHasMiniPlayerRef = useRef(hasMiniPlayer);
  useEffect(() => {
    if (hasMiniPlayer && !prevHasMiniPlayerRef.current) {
      setShowHud(true);
    }
    prevHasMiniPlayerRef.current = hasMiniPlayer;
  }, [hasMiniPlayer, setShowHud]);
  const showTopBar = (showHud && !topBarAutoHidden) || activePanel !== 'none';
  const showBottomHud = showHud;
  const [scrubPreviewChapter, setScrubPreviewChapter] = useState<number | null>(null);
  const [undoJumpTarget, setUndoJumpTarget] = useState<UndoJumpTarget | null>(null);

  const [viewportMetrics, setViewportMetrics] = useState({ width: 900, height: 640 });
  const [isViewportResizing, setIsViewportResizing] = useState(false);
  const resizeTimerRef = useRef<number | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const selectionOverlayRef = useRef<HTMLDivElement>(null);
  const highlightStoreRef = useRef<ReaderHighlightStore | null>(null);
  if (!highlightStoreRef.current) highlightStoreRef.current = new ReaderHighlightStore();
  const highlightStore = highlightStoreRef.current;
  const comicViewportRef = useRef<HTMLDivElement>(null);
  const readerHeaderRef = useRef<HTMLElement>(null);
  const readerSurfaceRef = useRef<HTMLDivElement>(null);
  const [segmentWindowTick, setSegmentWindowTick] = useState(0);
  const handleSegmentWindowChange = useCallback(() => setSegmentWindowTick(tick => tick + 1), []);
  const chapterSegmentsRef = useRef<ChapterSegmentsHandle>(null);
  const prevChapterElRef = useRef<HTMLElement>(null);
  const nextChapterElRef = useRef<HTMLElement>(null);
  const desktopBottomHudRef = useRef<HTMLDivElement>(null);
  const mobileBottomHudRef = useRef<HTMLDivElement>(null);
  const [bottomHudHeight, setBottomHudHeight] = useState(0);
  const scrollBottomPad = bottomHudHeight > 0 ? bottomHudHeight + 28 : 48;
  const readerContentRef = useRef<HTMLDivElement>(null);
  const pagedSheetRef = useRef<HTMLDivElement>(null);
  const pagedViewportRef = useRef<HTMLDivElement>(null);
  const paperTurnHostRef = useRef<HTMLDivElement>(null);
  const pagedTrackRef = useRef<HTMLDivElement>(null);
  const pendingScrollSaveRef = useRef<{ timer: number; save: () => void } | null>(null);
  const scrollWheelRef = useRef({ lastAt: 0, direction: 0, delta: 0, turned: false });
  const cancelAllPageDragsRef = useRef<() => void>(() => {});
  const resetScrollSeamForJumpRef = useRef<() => void>(() => {});
  const findVisibleNarrationPositionRef = useRef<() => { chapterIndex: number; blockIndex: number; textOffset?: number } | undefined>(() => undefined);
  const lastSavedProgressRef = useRef<Omit<ReadingProgress, 'pageIndex'> & { pageIndex?: number | null }>(book.progress);
  const lastLocalProgressAtRef = useRef<number>(book.lastReadAt ?? Date.now());
  useEffect(() => {
    lastSavedProgressRef.current = book.progress;
    lastLocalProgressAtRef.current = book.lastReadAt ?? Date.now();
    publishLiveProgress(book.id, { percent: book.progress.percent, finished: book.finished });
  }, [book.id]);

  const {
    allChapters,
    setAllChapters,
    loadedChapters,
    setLoadedChapters,
    chaptersFullyLoaded,
    setChaptersFullyLoaded,
    chaptersFullyLoadedRef,
    currentChapter,
    isCurrentChapterLoaded,
    ensureChapterLoaded,
    ensureAllChaptersLoaded,
  } = useReaderChapters({
    book,
    bookRef,
    initialChapters: initialData.chapters,
    initialLoadedChapterIndices: initialData.loadedChapterIndices,
    initialChaptersFullyLoaded: initialData.chaptersFullyLoaded,
    chapterIndex,
    comicEnabled,
    isPaginatedMode,
    audioChapterIndex,
    activePanel,
    bookAssetRevision,
  });

  const finishScrollSave = useCallback((save = false) => {
    const pending = pendingScrollSaveRef.current;
    if (!pending) return;
    pendingScrollSaveRef.current = null;
    window.clearTimeout(pending.timer);
    if (save) pending.save();
  }, []);

  useEffect(() => () => finishScrollSave(true), [finishScrollSave]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') finishScrollSave(true);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    const flushOnPageHide = () => finishScrollSave(true);
    window.addEventListener('pagehide', flushOnPageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', flushOnPageHide);
      finishScrollSave(true);
    };
  }, [finishScrollSave]);

  const markBookFinished = useCallback(() => {
    const currentBook = bookRef.current;
    if (currentBook.finished && currentBook.progress.percent === 100) return;
    finishScrollSave();
    publishLiveProgress(currentBook.id, { percent: 100, finished: true });
    onUpdateBook(currentBook.id, {
      finished: true,
      lastReadAt: Date.now(),
      progress: { percent: 100 },
    });
  }, [finishScrollSave, onUpdateBook]);
  const [translationViewport, setTranslationViewport] = useState<{ chapterId: string; indices: number[] } | null>(null);
  const [inlineTranslation, setInlineTranslation] = useState<{ chapterId: string; paragraphs: Record<number, string> } | null>(null);
  const inlineParagraphs = inlineTranslation?.chapterId === currentChapter?.id ? inlineTranslation?.paragraphs : undefined;
  const usesImageSpreads = comicEnabled || IMAGE_SPREAD_FORMATS.has(book.format);
  const isTwoColumnSpread = settings.readingMode === 'dual' && (
    viewportMetrics.width >= 760 || (foldable.isDualHorizontal && viewportMetrics.width >= 560)
  );
  const rawColumnGap = isTwoColumnSpread
    ? Math.round(Math.max(
      36,
      Math.min(64, viewportMetrics.width * 0.05),
      foldable.isDualHorizontal && foldable.hingeGapPx > 0 ? foldable.hingeGapPx + 32 : 0,
    ))
    : 32;
  // Keep (viewportMetrics.width - pageColumnGap) even in 2-column mode so each
  // column width is an exact integer px with zero cumulative subpixel drift.
  const pageColumnGap = isTwoColumnSpread && (viewportMetrics.width - rawColumnGap) % 2 !== 0
    ? rawColumnGap + 1
    : rawColumnGap;
  const pageStepPx = viewportMetrics.width + pageColumnGap;
  const pagesPerSpread = isTwoColumnSpread ? 2 : 1;

  useLayoutEffect(() => {
    if (!isPaginatedMode) return;
    const vp = pagedViewportRef.current;
    if (!vp) return;
    setIsViewportResizing(false);
    let { width, height } = readExactLayoutViewport(vp);
    setViewportMetrics((previous) =>
      previous.width === width && previous.height === height ? previous : { width, height },
    );
    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = 0;
        const { width: nextWidth, height: nextHeight } = readExactLayoutViewport(vp);
        if (nextWidth === width && nextHeight === height) return;
        width = nextWidth;
        height = nextHeight;
        setIsViewportResizing(true);
        if (resizeTimerRef.current) window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = window.setTimeout(() => setIsViewportResizing(false), 160);
        setViewportMetrics({ width, height });
      });
    });
    ro.observe(vp);
    return () => {
      if (resizeRaf) window.cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      if (resizeTimerRef.current) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    };
  }, [isPaginatedMode, pdfOriginalOpen, settings.pageWidth]);

  const canTranslateBook = useMemo(() => !disableTranslation && !usesImageSpreads &&
    ((!chaptersFullyLoaded && book.totalChars > 0) ||
      allChapters.some(chapter => chapter.blocks.some(block => 'text' in block && block.type !== 'code' && block.text.trim()))),
  [allChapters, book.totalChars, chaptersFullyLoaded, disableTranslation, usesImageSpreads]);
  const canTranslate = !pdfOriginalOpen && canTranslateBook;
  const translation = useBookTranslation(book.id, allChapters, currentChapter, book.language,
    translationViewport?.chapterId === currentChapter?.id ? translationViewport?.indices : undefined, canTranslate, aiSettings, {
      bookTitle: book.title,
      bookAuthor: book.author,
    }, { panelOpen: activePanel === 'translation', wholeBookAvailable: canTranslateBook, leavingReader: leavingScreen, isPrivate: Boolean(book.isPrivate) },
    // Video transcripts and imported web articles are often foreign-language reading,
    // so translation is useful right away without turning it on first.
    // A saved preference for this book still wins.
    autoStartTranslation ?? (MEDIA_FORMATS.has(book.format) || Boolean(book.sourceUrl)));

  const study = useBookStudyAnnotations({
    bookId: book.id,
    chapters: allChapters,
    current: currentChapter,
    bookLanguage: book.language,
    isPrivate: Boolean(book.isPrivate),
    canStudy: canTranslate,
    leavingReader: leavingScreen,
    viewportIndices: translationViewport?.chapterId === currentChapter?.id ? translationViewport?.indices : undefined,
    translationLanguage: translation.language,
    translatedParagraphs: inlineParagraphs,
    translationVisible: translation.visible,
    aiSettings,
    bookContext: {
      bookTitle: book.title,
      bookAuthor: book.author,
    },
  });

  // Tight non-destructive overlay highlights run on all platforms and with <ruby>
  // study annotations without WebKit's full-line-height `::highlight(...)` bleed
  // or DOM-mutating inline `<mark>` splits.
  const useNativeHighlights = true;

  const handleOpenTranslationPanel = useCallback(() => {
    setActivePanel('translation');
  }, []);

  const readerTranslationPill = useReaderTranslationPill({
    leavingScreen,
    activePanel,
    translation,
    study,
    onOpenTranslationPanel: handleOpenTranslationPanel,
  });

  const computeOverallPercent = useCallback(
    (chIdx: number, ratioInChapter: number): number => {
      if (book.toc.length === 0) return 0;
      const total = Math.max(1, book.totalChars);
      let before = 0;
      for (let i = 0; i < chIdx && i < book.toc.length; i++) {
        before += book.toc[i].charCount;
      }
      const curChars = book.toc[chIdx]?.charCount ?? 0;
      return Math.min(100, Math.max(0, ((before + curChars * ratioInChapter) / total) * 100));
    },
    [book.toc, book.totalChars]
  );

  const persistProgress = useCallback(
    (chIdx: number, ratioInChapter: number, blockIndex?: number, savedPageIndex?: number) => {
      const percent = computeOverallPercent(chIdx, ratioInChapter);
      const saved = lastSavedProgressRef.current;
      const nextProgress = {
        chapterIndex: chIdx,
        blockIndex: blockIndex ?? (saved.chapterIndex === chIdx ? saved.blockIndex : 0),
        scrollRatio: ratioInChapter,
        pageIndex: savedPageIndex ?? null,
        percent,
      };
      const savedAt = Date.now();
      lastSavedProgressRef.current = { ...saved, ...nextProgress };
      lastLocalProgressAtRef.current = savedAt;
      publishLiveProgress(book.id, { percent, finished: percent >= 99 || book.finished });
      plipHostEvents.emit('reading:progress', {
        bookId: book.id,
        chapterIndex: chIdx,
        progress: percent,
        isPrivate: Boolean(bookRef.current.isPrivate),
      });
      onUpdateBook(bookRef.current.id, {
        lastReadAt: savedAt,
        ...(percent >= 99 ? { finished: true } : {}),
        progress: nextProgress,
      });
    },
    [book.finished, book.id, computeOverallPercent, onUpdateBook]
  );

  useReadingActivityTracker({
    bookId: book.id,
    isAudioPlayingForThisBook,
    paused: leavingScreen,
    onReadingActivity,
    onUpdateBook,
  });

  // The PDF original view follows the reader's two-column choice, but only
  // where two pages actually fit on screen.
  const pdfSpread = settings.readingMode === 'dual' && viewportMetrics.width >= 760;
  const comicMode = !isPaginatedMode ? 'strip' : isTwoColumnSpread ? 'spread' : 'page';
  const handleComicProgress = useCallback((update: BookMetaUpdate) => {
    finishScrollSave();
    const save = () => onUpdateBook(book.id, update);
    pendingScrollSaveRef.current = { timer: window.setTimeout(() => finishScrollSave(true), 440), save };
  }, [book.id, finishScrollSave, onUpdateBook]);
  const comic = useComicReading({
    book, destination, initialData, mode: comicMode, onChapterChange: setChapterIndex, onProgress: handleComicProgress,
  });
  const media = useMediaPlayback({
    book, destination, initialChapters: allChapters,
    onChapterChange: setChapterIndex, onProgress: handleComicProgress,
  });
  const mediaEnabled = MEDIA_FORMATS.has(book.format);
  const [videoMiniMode, setVideoMiniMode] = useState(false);
  useEffect(() => {
    setVideoMiniMode(false);
  }, [book.id]);
  const handleToggleVideoMiniMode = useCallback(() => {
    setVideoMiniMode((prev) => !prev);
  }, []);
  const mobileVideoControl = useMemo(
    () => (!hasMiniPlayer && media && mediaEnabled && !media.mediaEmbedUrl
      ? { controller: media, miniMode: videoMiniMode, onToggleMiniMode: handleToggleVideoMiniMode }
      : null),
    [handleToggleVideoMiniMode, hasMiniPlayer, media, mediaEnabled, videoMiniMode],
  );
  const {
    annotations,
    bookmarks,
    setBookmarks,
    bookAnnotationIndex,
    chapterAnnotationsByBlock,
    originalPdfAnnotations,
    selectionState,
    setSelectionState,
    editingAnnotation,
    setEditingAnnotation,
    thoughtDrawerAnnoId,
    setThoughtDrawerAnnoId,
    thoughtDraft,
    setThoughtDraft,
    thoughtDrawerAnno,
    lookup,
    setLookup,
    activeFootnote,
    setActiveFootnote,
    preferredStyle,
    preferredColor,
    activeToolbarRect,
    activeQuoteText,
    activeTranslationLanguage,
    hasCurrentChapterBookmark,
    findSelectedMark,
    createMarkFromSelection,
    handleReaderMouseUp,
    handleApplyMark,
    handleSnapToSentence,
    handleOpenWriteThoughtFromToolbar,
    handleUpdateAnnotation,
    handleSaveLookupTranslation,
    handleDeleteAnnotation,
    handleSaveAiAsThought,
    handleToggleBookmark,
    handleClickAnnotation,
    handleOpenThought,
    handleClickFootnote,
    captureActiveSelectionSnapshot,
    getLiveSelectionRect,
  } = useReaderAnnotations({
    book,
    bookRef,
    initialAnnotations: initialData.annotations,
    initialBookmarks: initialData.bookmarks,
    allChapters,
    currentChapter,
    chapterIndex,
    notesEnabled,
    pdfOriginalOpen,
    mediaEnabled,
    inTauri,
    leavingScreen,
    comicBlockIndex: comic?.blockIndex,
    hasComic: Boolean(comic),
    translationLanguage: translation.language,
    inlineParagraphs,
    readerSurfaceRef,
    readerContentRef,
    prevChapterElRef,
    nextChapterElRef,
    onToast,
  });
  const handleDismissEditingAnnotation = useCallback(() => {
    setEditingAnnotation(null);
  }, [setEditingAnnotation]);
  const handleClearStudyCompetingPopovers = useCallback(() => {
    setActiveFootnote(null);
    setEditingAnnotation(null);
  }, [setActiveFootnote, setEditingAnnotation]);
  const clearActiveFootnote = useCallback(() => setActiveFootnote(null), [setActiveFootnote]);
  const {
    activeStudyPlayback,
    studyPopover,
    setStudyPopover,
    activeStudyCard,
    setActiveStudyCard,
    studyLayoutKey,
    sourceStudyConfig,
    translationStudyConfig,
    canToggleStudyPopoverCard,
    activeStudyCardData,
    handlePlayStudyAudio,
    handleToggleStudyCard,
    handleClickStudyToken,
    handleCloseStudyPopover,
    handleCloseStudyCard,
    handleInspectStudySentencePopover,
  } = useReaderStudyOverlay({
    bookId: book.id,
    isPrivate: Boolean(book.isPrivate),
    chapterIndex,
    currentChapter,
    leavingScreen,
    zhConvert: settings.zhConvert,
    translationLanguage: translation.language,
    inlineParagraphs,
    study,
    isAudioPlayingForThisBook,
    onToggleAudioPlay,
    onClearOtherPopovers: handleClearStudyCompetingPopovers,
    onClearFootnote: clearActiveFootnote,
    onToast,
  });
  // Video PiP collapse + header subtitle picker state (desktop reading-page top bar).
  const {
    headerSubtitleParsing,
    headerSubtitleInputRef,
    refetchMediaSubtitles,
    handleHeaderSubtitlePicked,
  } = useVideoSubtitles({
    book,
    allChapters,
    inTauri,
    setAllChapters,
    setLoadedChapters,
    chaptersFullyLoadedRef,
    setChaptersFullyLoaded,
    onUpdateBook,
    onToast,
  });

  const {
    webMode,
    webReloadRevision,
    webNavState,
    setWebNavState,
    webSurfaceReady,
    setWebSurfaceReady,
    webBarClearancePx,
    setWebHeaderClearancePx,
    setWebFallbackBarClearancePx,
    webAutoImportPhase,
    dismissWebAutoImportHint,
    webDesktopMode,
    sourceWebOpen,
    useNativeFloatingWebBar,
    needsFallbackBarClearance,
    handleNativeFloatingBarUnsupported,
    webSurfaceSuspended,
    webSurfaceLeftInsetPx,
    webSurfaceRightInsetPx,
    handleWebModeChange,
    handleWebNavigateUrl,
    handleWebParseCurrentPage,
  } = useReaderWebMode({
    book,
    initialWebMode: initialData.initialWebMode,
    pendingWebImport: Boolean(initialData.pendingWebImport?.saveToShelf),
    activePanel,
    hasModalOverlay: Boolean(
      previewImage ||
      lookup ||
      activeFootnote ||
      thoughtDrawerAnnoId ||
      thoughtDraft ||
      activePanel === 'shortcuts',
    ),
    setActivePanel,
    setShowHud,
    onOpenSourceUrl,
  });

  useEffect(() => {
    if (!sourceWebOpen) return;
    if (media && (media.playing || media.starting)) {
      media.pause();
    }
  }, [sourceWebOpen, media]);

  const getComicPosition = comic?.getPosition;
  const rememberComicJump = useCallback((previous: ComicPosition | undefined) => {
    if (previous && previous !== getComicPosition?.()) setUndoJumpTarget({ comicPage: previous });
  }, [getComicPosition]);
  const comicRtl = comicOptions?.direction === 'rtl' && isPaginatedMode;
  const pageDirection = useCallback((direction: 'next' | 'prev') =>
    comicRtl ? reversePageDirection(direction) : direction, [comicRtl]);

  const {
    setPageTurn,
    pageIndex,
    setPageIndex,
    totalPages,
    pageRatioRef,
    pendingJumpRef,
    pendingPositionRef,
    pendingOpenLastPageRef,
    scanPageLabel,
    imagePages,
    imageSpreadChapterId,
    turnsAsSpread,
    currentPageTurn,
    isPageBoundary,
    triggerPageTurn,
    startInteractivePageDrag,
    pageForBlock,
    goToChapter,
    nextPageOrChapter,
    prevPageOrChapter,
  } = useReaderPagination({
    book,
    destination,
    allChapters,
    chapterIndex,
    currentChapter,
    isCurrentChapterLoaded,
    settings,
    isPaginatedMode,
    isTwoColumnSpread,
    viewportMetrics,
    isViewportResizing,
    pageStepPx,
    pagesPerSpread,
    usesImageSpreads,
    comicEnabled,
    comic,
    comicRtl,
    pageDirection,
    bookAssetRevision,
    pdfOriginalOpen,
    showHud: showTopBar,
    canTranslate,
    trackViewportForStudy: study.needsViewport,
    studyLayoutKey,
    translation,
    inlineParagraphs,
    setInlineTranslation,
    setTranslationViewport,
    segmentWindowTick,
    scrollContainerRef,
    comicViewportRef,
    readerHeaderRef,
    readerContentRef,
    pagedSheetRef,
    pagedViewportRef,
    paperTurnHostRef,
    pagedTrackRef,
    chapterSegmentsRef,
    pendingScrollSaveRef,
    scrollWheelRef,
    cancelAllPageDragsRef,
    resetScrollSeamForJumpRef,
    findVisibleNarrationPositionRef,
    setSelectionState,
    setEditingAnnotation,
    setActiveFootnote,
    setUndoJumpTarget,
    setChapterIndex,
    ensureChapterLoaded,
    finishScrollSave,
    persistProgress,
    flashBlock,
    markBookFinished,
    rememberComicJump,
  });

  const {
    openingPdfOriginal,
    resumeOriginalOnOpen,
    pdfPageRequest,
    setPdfPageRequest,
    pdfPageInfo,
    pdfToggleRef,
    lastOriginalPage,
    hasOriginalPdfText,
    cancelPendingPdfOpen,
    getInitialPdfPage,
    turnPdfPage,
    handleOriginalPageChange,
    closePdfOriginal,
    handleTogglePdfOriginal,
    handleClearPdfPage,
  } = useReaderPdfOriginal({
    book,
    leavingScreen,
    pdfOriginalOpen,
    setPdfOriginalOpen,
    pdfSpread,
    allChapters,
    chapterIndex,
    currentChapter,
    initialChapterIndex,
    initialBlockIndex,
    isPaginatedMode,
    pageIndex,
    pageStepPx,
    pageForBlock,
    chaptersFullyLoadedRef,
    lastSavedProgressRef,
    scrollContainerRef,
    readerContentRef,
    ensureAllChaptersLoaded,
    finishScrollSave,
    goToChapter,
    setActivePanel,
    setSelectionState,
    setEditingAnnotation,
    setActiveFootnote,
    setScrubPreviewChapter,
    setShowHud,
    onUpdateBook,
    onToast,
  });

  const returnToBookshelf = useCallback(() => {
    cancelPendingPdfOpen();
    finishScrollSave(true);
    onBack();
  }, [cancelPendingPdfOpen, finishScrollSave, onBack]);

  useLayoutEffect(() => {
    let rafId = 0;
    const measure = () => {
      let hudHeight = 0;
      const mobileHud = mobileBottomHudRef.current;
      if (mobileHud && mobileHud.offsetHeight > 0) {
        hudHeight = Math.max(hudHeight, mobileHud.offsetHeight);
      }
      const desktopHud = desktopBottomHudRef.current;
      if (desktopHud && desktopHud.offsetHeight > 0) {
        hudHeight = Math.max(hudHeight, desktopHud.offsetHeight);
      }
      const nextHeight = Math.ceil(hudHeight);
      setBottomHudHeight((prev) => (prev === nextHeight ? prev : nextHeight));
    };
    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scheduleMeasure);
    if (mobileBottomHudRef.current) observer.observe(mobileBottomHudRef.current);
    if (desktopBottomHudRef.current) observer.observe(desktopBottomHudRef.current);
    window.addEventListener('resize', scheduleMeasure, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [hasMiniPlayer, pdfOriginalOpen, pdfPageInfo?.count, comic?.pageCount, Boolean(mobileVideoControl)]);

  const jumpToReaderPosition = useCallback<typeof goToChapter>((index, options) => {
    if (!pdfOriginalOpen || options?.jumpTranslationLanguage) {
      if (pdfOriginalOpen) setPdfOriginalOpen(false);
      goToChapter(index, options);
      return;
    }
    if (options?.recordUndo && currentChapter && index !== chapterIndex) {
      setUndoJumpTarget({ chapterIndex, chapterTitle: currentChapter.title });
    }
    setPdfPageRequest(() => (pageCount: number) => pdfPageForPosition(allChapters, pageCount, index, options?.jumpBlock ?? 0));
  }, [allChapters, chapterIndex, currentChapter, goToChapter, pdfOriginalOpen, setPdfPageRequest]);

  const {
    searchQuery,
    setSearchQuery,
    activeSearchHitIndex,
    setActiveSearchHitIndex,
    searchBarOpen,
    setSearchBarOpen,
    searchJumpTick,
    searchHits,
    activeSearchHit,
    scrollVideoToSearchHit,
    jumpToSearchHit,
    stepSearchHit,
    dismissSearch,
    handleSearchQueryChange,
    syncSearchHighlights,
  } = useReaderSearch({
    initialQuery: destination?.searchQuery,
    allChapters,
    chapterIndex,
    zhConvert: settings.zhConvert,
    useNativeHighlights,
    highlightStore,
    mediaEnabled,
    hasMediaController: Boolean(media),
    showHud: showTopBar,
    readerContentRef,
    readerHeaderRef,
    flashBlock,
    jumpToReaderPosition,
  });

  useImperativeHandle(ref, () => ({
    isLeavingReader: () => !activeFootnote && !studyPopover && !activeStudyCard && activePanel === 'none',
    goBack: () => {
      const stack = new DismissStack();
      stack.push(returnToBookshelf, 'exit');
      if (activePanel !== 'none') stack.push(() => setActivePanel('none'), 25);
      if (activeFootnote) stack.push(() => setActiveFootnote(null), 'popover');
      if (studyPopover) stack.push(() => setStudyPopover(null), 'popover');
      if (activeStudyCard) stack.push(() => setActiveStudyCard(null), 'popover');
      stack.dismissTop();
    },
  }));

  useEffect(() => {
    if (!destination || lastDestination.current === destination) return;
    lastDestination.current = destination;
    if (comicEnabled && !pdfOriginalOpen) return;
    const nextChapter = destination.chapterIndex ?? book.progress.chapterIndex;
    const nextBlock = destination.blockIndex ?? 0;
    if (pdfOriginalOpen && destination.searchQuery === undefined && destination.textOffset === undefined && !destination.translationLanguage) {
      setPdfPageRequest(() => (pageCount: number) => pdfPageForPosition(allChapters, pageCount, nextChapter, nextBlock));
    } else {
      setPdfOriginalOpen(false);
    }
    if (destination.searchQuery !== undefined) {
      setSearchQuery(destination.searchQuery);
      if (destination.searchQuery.trim()) {
        const hits = searchBookText(allChapters, destination.searchQuery, SEARCH_RESULTS_LIMIT);
        const matchedIdx = hits.findIndex(
          (h) => h.chapterIndex === nextChapter && h.blockIndex === nextBlock
            && (destination.textOffset === undefined || h.textOffset === destination.textOffset),
        );
        setActiveSearchHitIndex(matchedIdx >= 0 ? matchedIdx : (hits.length > 0 ? 0 : null));
        setSearchBarOpen(true);
        if (media && mediaEnabled) {
          const hit = hits[matchedIdx >= 0 ? matchedIdx : 0];
          if (hit) {
            window.requestAnimationFrame(() => scrollVideoToSearchHit(hit));
            return;
          }
        }
      }
    }
    goToChapter(nextChapter, {
      jumpBlock: nextBlock,
      jumpTextOffset: destination.textOffset,
      jumpTranslationLanguage: destination.translationLanguage,
      recordUndo: true,
    });
  }, [destination, allChapters, book.progress.chapterIndex, comicEnabled, goToChapter, media, mediaEnabled, pdfOriginalOpen, scrollVideoToSearchHit, setActiveSearchHitIndex, setPdfPageRequest, setSearchBarOpen, setSearchQuery]);

  // Consume any queued destination jump (e.g. reset to block 0 after clicking "提取当前页")
  // once the reader surface remounts after exiting `原网页` mode.
  useEffect(() => {
    if (sourceWebOpen || !pendingJumpRef.current) return;
    const jump = pendingJumpRef.current;
    const raf = window.requestAnimationFrame(() => {
      if (pendingJumpRef.current !== jump) return;
      if (isPaginatedMode) {
        if (jump.blockIndex === 0) {
          pageRatioRef.current = 0;
          setPageIndex(0);
          pendingJumpRef.current = null;
        }
      } else if (scrollContainerRef.current) {
        if (jump.blockIndex === 0) {
          scrollContainerRef.current.scrollTop = 0;
          pendingJumpRef.current = null;
        }
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [sourceWebOpen, allChapters, isPaginatedMode, pageRatioRef, pendingJumpRef, scrollContainerRef, setPageIndex]);

  // Auto-hide Undo Jump pill
  useEffect(() => {
    if (!undoJumpTarget) return;
    const id = window.setTimeout(() => setUndoJumpTarget(null), 10000);
    return () => window.clearTimeout(id);
  }, [undoJumpTarget]);

  const updateReaderSettings = useCallback((patch: Partial<ReaderSettings>) => {
    if (comicEnabled && patch.readingMode) {
      const { readingMode, ...rest } = patch;
      finishScrollSave(true);
      updateComicOptions({ mode: readingMode });
      if (Object.keys(rest).length) onUpdateSettings(rest);
      return;
    }
    if (patch.readingMode && patch.readingMode !== settings.readingMode && currentChapter) {
      const container = scrollContainerRef.current;
      pendingPositionRef.current = {
        scrollRatio: container ? getScrollRatio(container, readerContentRef.current) : pageRatioRef.current,
      };
      finishScrollSave(true);
    }
    if (isWebArticle && patch.readingMode) {
      const { readingMode, ...rest } = patch;
      setWebReadingMode(readingMode);
      if (Object.keys(rest).length) onUpdateSettings(rest);
      return;
    }
    onUpdateSettings(patch);
  }, [comicEnabled, currentChapter, finishScrollSave, isWebArticle, onUpdateSettings, settings.readingMode, updateComicOptions]);

  const cycleReadingMode = useCallback(() => {
    // The original PDF is rasterized per page, so scroll looks the same as a single page.
    const order: ReadingMode[] = pdfOriginalOpen ? ['paged', 'dual'] : ['paged', 'dual', 'scroll'];
    const current = pdfOriginalOpen && settings.readingMode === 'scroll' ? 'paged' : settings.readingMode;
    const next = order[(Math.max(0, order.indexOf(current)) + 1) % order.length];
    updateReaderSettings({ readingMode: next });
    if (!pdfOriginalOpen && !hasMiniPlayer) setShowHud(next === 'scroll');
  }, [hasMiniPlayer, pdfOriginalOpen, settings.readingMode, updateReaderSettings]);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  }, []);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const openAiForBook = useCallback(() => {
    if (!canUseAi) return;
    if (onOpenAgentDrawer) {
      const pdfImg = pdfOriginalOpen ? captureVisiblePdfCanvasDataUrl() : null;
      onOpenAgentDrawer({
        bookId: book.id,
        ...(pdfImg
          ? {
              imageDataUrl: pdfImg,
              prompt: translate("请结合当前章节，帮我解读这一页中的核心内容、图表或公式。"),
            }
          : {}),
      });
    } else {
      setActivePanel((p) => (p === 'ai' ? 'none' : 'ai'));
    }
  }, [book.id, canUseAi, onOpenAgentDrawer, pdfOriginalOpen]);

  const {
    swipeClickUntil,
    cancelTouch,
    cancelAllPageDrags,
    handlePagedMouseDown,
    handlePagedPointerDown,
    handleTouchStart,
    handlePagedTouchMove,
    handleTouchEnd,
  } = useReaderPageGestures({
    isPaginatedMode,
    activePanel,
    comicEnabled,
    hasPicturePages: Boolean(imagePages || comic),
    viewportMetrics,
    pagedSheetRef,
    pageDirection,
    isPageBoundary,
    startInteractivePageDrag,
    nextPageOrChapter,
    prevPageOrChapter,
  });
  cancelAllPageDragsRef.current = cancelAllPageDrags;

  const handleScrollSurfaceClick = useCallback((event: React.MouseEvent) => {
    if (isReadingSurfaceTap(event.target)) setShowHud(visible => !visible);
  }, []);

  // The reading surface keeps the same tap zones while narration is active.
  const handleReadingSurfaceClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (activePanel !== 'none' || (comic && e.detail > 1) || !isReadingSurfaceTap(e.target, comicEnabled)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;

    if (relX < 0.28) {
      if (comicRtl) nextPageOrChapter(e.clientY);
      else prevPageOrChapter(e.clientY);
    } else if (relX > 0.72) {
      if (comicRtl) prevPageOrChapter(e.clientY);
      else nextPageOrChapter(e.clientY);
    }
    else setShowHud((v) => !v);
  }, [activePanel, comic, comicEnabled, comicRtl, nextPageOrChapter, prevPageOrChapter]);

  const fontClass = `plip-font-${settings.fontFamily}`;

  const searchLookupOccurrences = useCallback(
    (query: string, limit: number) => searchBookText(allChapters, query, limit),
    [allChapters],
  );

  const locale = useLocale();

  const {
    blockFormatting,
    blockLabels,
    renderedBlocks,
    segmentSize,
    segmentedBlocks,
    pinnedSegmentBlocks,
    jumpSegmentBlock,
    videoTtsActiveCue,
    renderVideoCue,
  } = useReaderBlocks({
    bookId: book.id,
    bookTitle: book.title,
    isPrivate: Boolean(book.isPrivate),
    allChapters,
    currentChapter,
    chapterIndex,
    settings,
    locale,
    notesEnabled,
    isPaginatedMode,
    useNativeHighlights,
    searchQuery,
    activeSearchHit,
    flashingBlock,
    audioChapterIndex,
    audioActiveBlockIndex,
    audioSentenceText,
    audioSentenceStartOffset,
    audioTranslationLanguage,
    isAudioPlayingForThisBook,
    isAudioPausedForThisBook,
    translationLanguage: translation.language,
    inlineParagraphs,
    getChapterParagraphs: translation.getChapterParagraphs,
    bookAnnotationIndex,
    chapterAnnotationsByBlock,
    blockDecorators,
    segmentWindowTick,
    chapterSegmentsRef,
    pendingJumpRef,
    syncSearchHighlights,
    openImagePreview,
    handleClickAnnotation,
    handleOpenThought,
    handleClickFootnote,
    studyDisplayMode: study.preferences.displayMode,
    studyPinyinReady: study.pinyinReady,
    studyPhonicsReady: study.phonicsReady,
    sourceStudyConfig,
    translationStudyConfig,
    sourceStudyAnnotations: study.sourceAnnotations,
    translationStudyAnnotations: study.translationAnnotations,
    sourceStudyLanguage: study.sourceLanguage,
    activeStudyCardKey: activeStudyCard?.key ?? null,
    activeStudyPlayback,
    onClickStudyToken: handleClickStudyToken,
    onPlayStudyAudio: handlePlayStudyAudio,
    onToggleStudyCard: handleToggleStudyCard,
  });

  const {
    audioFollowActiveRef,
    lastAutoFollowScrollAtRef,
    activeTtsRangeRef,
    findVisibleNarrationPosition,
    startAtReadingPosition,
    chooseNarrationLanguage,
    handleListenButton,
  } = useReaderNarrationFollow({
    allChapters,
    chapterIndex,
    isPaginatedMode,
    comicEnabled,
    pdfOriginalOpen,
    pdfPageInfo,
    lastOriginalPageRef: lastOriginalPage,
    lastSavedProgressRef,
    audioChapterIndex,
    audioActiveBlockIndex,
    audioSentenceText,
    audioSentenceStartOffset,
    audioTranslationLanguage,
    isAudioPlayingForThisBook,
    isAudioPausedForThisBook,
    translationLanguage: translation.language,
    zhConvert: settings.zhConvert,
    useNativeHighlights,
    highlightStore,
    mediaEnabled,
    showHud: showTopBar,
    hasMiniPlayer,
    scrollBottomPad,
    pageIndex,
    totalPages,
    pageStepPx,
    segmentWindowTick,
    renderedBlocks,
    readerContentRef,
    readerHeaderRef,
    scrollContainerRef,
    pagedViewportRef,
    pagedTrackRef,
    prevChapterElRef,
    nextChapterElRef,
    setPdfPageRequest,
    setPageIndex,
    setActivePanel,
    goToChapter,
    triggerPageTurn,
    onStartListening,
    onSwitchListeningLanguage,
    onToggleAudioPlay,
  });
  findVisibleNarrationPositionRef.current = findVisibleNarrationPosition;

  const clearSelectionAndEditing = useCallback(() => {
    setSelectionState(null);
    setEditingAnnotation(null);
    window.getSelection()?.removeAllRanges();
  }, [setEditingAnnotation, setSelectionState]);

  const {
    previousChapterBoundaryRef,
    nextChapterBoundaryRef,
    prevScrollChapter,
    nextScrollChapter,
    resetScrollSeamForJump,
  } = useScrollChapterSeam({
    allChapters,
    loadedChapters,
    chaptersFullyLoadedRef,
    chapterIndex,
    currentChapter,
    isCurrentChapterLoaded,
    isPaginatedMode,
    pdfOriginalOpen,
    showHud: showTopBar,
    hasActiveFootnote: Boolean(activeFootnote),
    isAudioPlayingForThisBook,
    audioChapterIndex,
    audioActiveBlockIndex,
    scrollContainerRef,
    readerContentRef,
    readerHeaderRef,
    prevChapterElRef,
    nextChapterElRef,
    chapterSegmentsRef,
    pendingJumpRef,
    pendingPositionRef,
    pendingOpenLastPageRef,
    pendingScrollSaveRef,
    activeTtsRangeRef,
    audioFollowActiveRef,
    lastAutoFollowScrollAtRef,
    setChapterIndex,
    clearActiveFootnote,
    ensureChapterLoaded,
    finishScrollSave,
    persistProgress,
    findVisibleNarrationPosition,
  });
  resetScrollSeamForJumpRef.current = resetScrollSeamForJump;

  const hasMediaCues = Boolean(media?.chapters.some((chapter) => chapter.cues.length > 0));
  const highlightSurfaceKey = mediaEnabled
    ? (hasMediaCues ? 'video' : 'video-empty')
    : isPaginatedMode
      ? 'paged'
      : 'scroll';
  const highlightLayoutKey = [
    chapterIndex,
    isPaginatedMode ? 1 : 0,
    mediaEnabled ? 1 : 0,
    settings.readingMode,
    pageIndex,
    pageStepPx,
    totalPages,
    viewportMetrics.width,
    viewportMetrics.height,
    settings.pageWidth,
    settings.fontSize,
    settings.lineHeight,
    settings.letterSpacing ?? 0,
    settings.paragraphSpacing,
    settings.textIndent ? 1 : 0,
    settings.justify ? 1 : 0,
    settings.fontFamily,
    settings.zhConvert,
    (!isPaginatedMode || mediaEnabled) && showHud ? 1 : 0,
    segmentWindowTick,
    prevScrollChapter?.id ?? '',
    nextScrollChapter?.id ?? '',
    studyLayoutKey,
    mediaEnabled ? (media?.chapters.length ?? 0) : 0,
  ].join('|');

  useTightSelectionHighlight({
    enabled:
      !pdfOriginalOpen &&
      !sourceWebOpen &&
      !comicEnabled &&
      !imagePages &&
      !leavingScreen &&
      (!mediaEnabled || hasMediaCues),
    surfaceKey: highlightSurfaceKey,
    store: highlightStore,
    hostRef: mediaEnabled
      ? readerContentRef
      : isPaginatedMode
        ? pagedViewportRef
        : scrollContainerRef,
    overlayRef: selectionOverlayRef,
    roots: mediaEnabled
      ? [readerContentRef]
      : [readerContentRef, prevChapterElRef, nextChapterElRef],
    isPaginatedMode: !mediaEnabled && isPaginatedMode,
    layoutKey: highlightLayoutKey,
    contentToken: mediaEnabled ? media?.chapters : renderedBlocks,
  });

  const handleSegmentWindowMounted = useCallback(() => {
    syncSearchHighlights();
    highlightStore.notifyLayout();
  }, [highlightStore, syncSearchHighlights]);

  useReaderKeyboard({
    leavingScreen,
    book,
    chapterIndex,
    totalChapters: allChapters.length,
    activePanel,
    tocTab,
    hasSelectionOrEditing: Boolean(selectionState || editingAnnotation),
    hasActiveFootnote: Boolean(activeFootnote),
    searchBarOpen,
    searchHitCount: searchHits.length,
    pdfOriginalOpen,
    hasOriginalPdfText,
    isPaginatedMode,
    comicDirection: comicOptions?.direction,
    mediaToggle: mediaEnabled && media ? media.toggle : undefined,
    mediaSkip: mediaEnabled && media ? media.skip : undefined,
    isDark,
    notesEnabled,
    disableListening,
    disableBookmark,
    isPluginEnabled,
    setActivePanel,
    setShowHud,
    clearSelectionAndEditing,
    clearActiveFootnote,
    dismissSearch,
    stepSearchHit,
    returnToBookshelf,
    turnPdfPage,
    nextPageOrChapter,
    prevPageOrChapter,
    jumpToChapter: jumpToReaderPosition,
    onUpdateSettings,
    cycleReadingMode,
    startAtReadingPosition,
    openAiForBook,
    handleToggleBookmark,
    toggleFullscreen,
    onToast,
  });

  const {
    chapterReadingMinutes,
    dockButtons,
    mobileToolActions,
    navIndex,
    navCount,
    isPageNavigation,
    bottomPopoverBottom,
    undoJumpBottom,
    navPreview,
    pageLabel,
    setNavIndex,
    stepNav,
    atNavStart,
    atNavEnd,
  } = useReaderToolbarAndNav({
    book,
    allChapters,
    chapterIndex,
    currentChapter,
    settings,
    locale,
    activePanel,
    tocTab,
    isDark,
    notesEnabled,
    canUseAi,
    disableListening,
    disableBookmark,
    isPluginEnabled,
    annotationsCount: annotations.length,
    hasCurrentChapterBookmark,
    isFullscreen,
    isAudioPlayingForThisBook,
    pdfOriginalOpen,
    hasOriginalPdfText,
    pdfPageInfo,
    comic,
    media,
    mediaEnabled,
    showHud,
    bottomHudHeight,
    scrubPreviewChapter,
    setActivePanel,
    setPdfPageRequest,
    setUndoJumpTarget,
    onUpdateSettings,
    cycleReadingMode,
    handleListenButton,
    openAiForBook,
    handleToggleBookmark,
    toggleFullscreen,
    turnPdfPage,
    nextPageOrChapter,
    prevPageOrChapter,
    goToChapter,
    rememberComicJump,
    onToast,
  });
  const handlePagedEdgeNext = useCallback(() => nextPageOrChapter(), [nextPageOrChapter]);
  const handlePagedEdgePrev = useCallback(() => prevPageOrChapter(), [prevPageOrChapter]);

  const handleShowHud = useCallback(() => setShowHud(true), []);
  const handleToggleHud = useCallback(() => setShowHud((value) => !value), []);

  useReaderTopBarAutoHide({
    showTopBar,
    activePanel,
    sourceWebOpen,
    leavingScreen,
    readerSurfaceRef,
    readerHeaderRef,
    topBarAutoHiddenRef,
    setTopBarAutoHidden,
  });
  const handleToggleTranslationPanel = useCallback(
    () => setActivePanel((panel) => (panel === 'translation' ? 'none' : 'translation')),
    [],
  );
  const handleSubtitleFilePicked = useCallback(
    (file: File | undefined) => {
      void handleHeaderSubtitlePicked(file);
    },
    [handleHeaderSubtitlePicked],
  );
  const handlePdfSelectQuote = useCallback(
    (sel: Parameters<typeof setSelectionState>[0]) => {
      if (sel) {
        setEditingAnnotation(null);
        setActiveFootnote(null);
        setSelectionState(sel);
      } else {
        setSelectionState(null);
      }
    },
    [setActiveFootnote, setEditingAnnotation, setSelectionState],
  );
  const handleComicPreview = useCallback(
    (image: { src: string; caption?: string }) => openImagePreview(image.src, image.caption),
    [openImagePreview],
  );
  const handleVideoDownloaded = useCallback(async () => {
    onUpdateBook(book.id, { downloadedVideo: true });
    if (!book.mediaPluginId || !book.sourceUrl) return;
    try {
      await refetchMediaSubtitles();
    } catch (error) {
      console.warn('post-download subtitle refresh failed', error);
    }
  }, [book.id, book.mediaPluginId, book.sourceUrl, onUpdateBook, refetchMediaSubtitles]);
  const handlePickSubtitleFile = useCallback(() => headerSubtitleInputRef.current?.click(), [headerSubtitleInputRef]);
  const handleRefocusSearchHit = useCallback(() => {
    if (activeSearchHitIndex !== null) jumpToSearchHit(activeSearchHitIndex);
    else if (searchHits.length > 0) jumpToSearchHit(0);
  }, [activeSearchHitIndex, jumpToSearchHit, searchHits.length]);
  const handleExpandSearchList = useCallback(() => setActivePanel('search'), []);
  const handleRestoreUndoJump = useCallback(() => {
    if (!undoJumpTarget) return;
    if ('comicPage' in undoJumpTarget) {
      setPageTurn(null);
      comic?.jumpToPage(undoJumpTarget.comicPage.index, undoJumpTarget.comicPage.offset);
    } else if (media && mediaEnabled) {
      const cue = media.chapters[undoJumpTarget.chapterIndex]?.cues[0];
      if (cue) media.seek(cue.cueStart + 0.01);
    } else jumpToReaderPosition(undoJumpTarget.chapterIndex);
    setUndoJumpTarget(null);
  }, [comic, jumpToReaderPosition, media, mediaEnabled, undoJumpTarget]);
  const handleDismissUndoJump = useCallback(() => setUndoJumpTarget(null), []);
  const {
    remoteProgressTarget,
    dismissRemoteProgress,
    acceptRemoteProgress,
  } = useRemoteProgressPrompt({
    bookId: book.id,
    bookProgress: book.progress,
    bookLastReadAt: book.lastReadAt,
    currentChapterIndex: chapterIndex,
    lastSavedProgressRef,
    lastLocalSaveAtRef: lastLocalProgressAtRef,
    allChapters,
    disabled: Boolean(leavingScreen || comicEnabled || mediaEnabled),
  });
  const handleAcceptRemoteProgress = useCallback(() => {
    if (!remoteProgressTarget) return;
    const target = remoteProgressTarget;
    acceptRemoteProgress();
    jumpToReaderPosition(target.chapterIndex, {
      jumpBlock: target.blockIndex,
      recordUndo: true,
    });
  }, [acceptRemoteProgress, jumpToReaderPosition, remoteProgressTarget]);
  const handleClosePreviewImage = useCallback(() => setPreviewImage(null), []);
  const handleClosePanel = useCallback(() => setActivePanel('none'), []);
  const handleCloseLookup = useCallback(() => setLookup(null), [setLookup]);
  const handleSelectTocChapter = useCallback(
    (idx: number) => jumpToReaderPosition(idx, { recordUndo: true }),
    [jumpToReaderPosition],
  );
  const handleJumpBookmark = useCallback(
    (bm: Bookmark) => jumpToReaderPosition(bm.chapterIndex, { jumpBlock: bm.blockIndex, recordUndo: true }),
    [jumpToReaderPosition],
  );
  const handleDeleteBookmark = useCallback(
    async (id: string) => {
      await deleteBookmark(id);
      setBookmarks((prev) => prev.filter((b) => b.id !== id));
    },
    [setBookmarks],
  );
  const handleComicDirectionChange = useCallback(
    (direction: 'ltr' | 'rtl') => updateComicOptions({ direction }),
    [updateComicOptions],
  );
  const handleJumpFromLookup = useCallback(
    (chIdx: number, bIdx: number) => jumpToReaderPosition(chIdx, { jumpBlock: bIdx, recordUndo: true }),
    [jumpToReaderPosition],
  );
  const handleAskAiFromLookupFallback = useCallback(
    (payload: { text: string; blockIndex: number; autoTrigger: boolean; prompt: string }) => {
      setPendingAiQuote(payload);
      setActivePanel('ai');
    },
    [],
  );

  const {
    selectionToolbarContext,
    handleSelectionCopy,
    handleSelectionLookup,
    handleSelectionAskAi,
    handleSelectionSpeakHere,
    handleSelectionDelete,
    askAiAboutQuote,
  } = useReaderSelectionActions({
    book,
    allChapters,
    chapterIndex,
    notesEnabled,
    aiEnabled,
    pdfOriginalOpen,
    activeQuoteText,
    activeCopyText: selectionState?.multiBlockQuote ?? activeQuoteText,
    activeTranslationLanguage,
    selectionBlockIndex: selectionState?.blockIndex,
    editingAnnotation,
    preferredStyle,
    preferredColor,
    readerContentRef,
    prevChapterElRef,
    nextChapterElRef,
    captureActiveSelectionSnapshot,
    clearSelectionAndEditing,
    findSelectedMark,
    createMarkFromSelection,
    handleDeleteAnnotation,
    setLookup,
    setPendingAiQuote,
    setActivePanel,
    onOpenAgentDrawer,
    onStartListening,
    onToast,
  });

  const fullHeightComic = Boolean(comic) && isIosDevice();
  const pagedPadding = fullHeightComic
    ? ''
    : `pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+10px),calc(var(--plip-win-titlebar-h,0px)+8px),12px)] sm:pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+12px),calc(var(--plip-win-titlebar-h,0px)+8px),16px)] ${
        macOverlayTitlebar ? 'pointer-fine:pt-10' : ''
      } pb-[max(calc(var(--plip-safe-bottom)+30px),34px)] sm:pb-[max(calc(var(--plip-safe-bottom)+34px),38px)]`;

  const comicSurface = useMemo(() => (comic ? (
    <>
      <Suspense fallback={null}>
        <ComicReadingSurface
          pages={comic.pages}
          knownDimensions={comic.knownDimensions}
          pageIndex={comic.pageIndex}
          ratio={comic.ratio}
          jumpNonce={comic.jumpNonce}
          mode={comic.mode}
          direction={comicOptions?.direction ?? 'ltr'}
          onPageChange={comic.onPageChange}
          onToggleControls={handleToggleHud}
          onPreview={handleComicPreview}
          controlsBlocked={activePanel !== 'none' || Boolean(previewImage)}
          pageGap={pageColumnGap}
        />
      </Suspense>
      {comic.unavailable && (
        <div className="absolute inset-0 m-auto z-10 flex h-fit w-fit flex-col items-center gap-2 rounded-2xl bg-[var(--plip-surface)] p-4 text-sm shadow-[var(--plip-shadow)]" role="status">
          {translate("无法加载书籍正文。")}
          <button type="button" className="plip-press-control plip-nav-hit relative inline-flex min-h-8 cursor-pointer items-center rounded-[var(--plip-control-radius-md)] bg-[var(--plip-accent-soft-solid)] px-3.5 text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]" onClick={comic.retry}>
            {translate("重试")}
          </button>
        </div>
      )}
    </>
  ) : null), [
    activePanel, comic, comicOptions?.direction, handleComicPreview, handleToggleHud, locale, pageColumnGap, previewImage,
  ]);

  const comicStatus = useMemo(() => (comic && !showHud ? (
    <div className="pointer-events-none absolute inset-x-0 bottom-[max(8px,var(--plip-safe-bottom))] z-[var(--plip-z-sticky)] flex h-5 [contain:strict] items-center justify-between gap-2 pl-[max(20px,env(safe-area-inset-left,0px))] pr-[max(20px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)] select-none">
      <span className="flex items-center gap-2">
        <ReaderClock />
        <span aria-hidden="true">·</span>
        {translate("第 {page} / {total} 页", { page: comic.pageIndex + 1, total: comic.pageCount })}
      </span>
      <ReaderProgressPercent bookId={book.id} />
    </div>
  ) : null), [book.id, comic, locale, showHud]);

  useReaderNativeMobile({
    active: !parked && !leavingScreen,
    volumePageTurn: Boolean(settings.volumePageTurn),
    keepScreenOn: Boolean(settings.keepScreenOn),
    hideStatusBar: Boolean(settings.hideStatusBar),
  });
  const resolvedTranslationColor = resolveTranslationTextColor(settings.translationTextColor, settings.theme);
  const readerSurfaceStyle = useMemo(() => {
    const style: Record<string, string> = {};
    if (resolvedTranslationColor) style['--plip-translation-color'] = resolvedTranslationColor;
    return Object.keys(style).length > 0 ? (style as React.CSSProperties) : undefined;
  }, [resolvedTranslationColor]);

  const pluginDrawers = useReaderPluginDrawers({
    isPluginEnabled,
    activePanel,
    notesEnabled,
    canUseAi,
    thoughtOpen: Boolean(thoughtDrawerAnno),
    locale,
  });

  const drawerSession = useMemo<ReaderDrawerSession>(() => ({
    book,
    currentChapter,
    activePanel,
    canUseAi,
    notesEnabled,
    aiSettings,
    onOpenAiSettings,
    openPanel: (panel) => setActivePanel(panel),
    togglePanel: (panel) => setActivePanel((p) => (p === panel ? 'none' : panel)),
    closePanel: () => setActivePanel('none'),
    jumpTo: (chIdx, bIdx) => jumpToReaderPosition(chIdx, { jumpBlock: bIdx, recordUndo: true }),
    toast: onToast,
    annotations,
    bookmarks,
    jumpToAnnotation: (anno) =>
      jumpToReaderPosition(anno.chapterIndex, {
        jumpBlock: anno.blockIndex, jumpTextOffset: anno.startOffset,
        jumpTranslationLanguage: anno.translationLanguage, recordUndo: true,
      }),
    openThought: (anno) => {
      setActivePanel('none');
      setThoughtDrawerAnnoId(anno.id);
    },
    noteExportTargets: book.isPrivate ? undefined : noteExportTargets,
    onExportNotesToPlugin:
      !book.isPrivate && onExportNotesToPlugin
        ? (pluginId) => onExportNotesToPlugin(pluginId, book)
        : undefined,
    aiMessages,
    updateAiMessages: (next) => {
      setAiMessages(next);
      saveAiChat(book.id, next);
    },
    pendingAiQuote,
    clearPendingAiQuote: () => setPendingAiQuote(null),
    saveAiAsThought: notesEnabled ? handleSaveAiAsThought : undefined,
    thoughtAnnotation: thoughtDrawerAnno,
    thoughtIsDraft: Boolean(thoughtDraft),
    closeThought: () => {
      setThoughtDrawerAnnoId(null);
      setThoughtDraft(null);
    },
    updateThoughtAnnotation: async (updated) => {
      await handleUpdateAnnotation(updated);
      if (thoughtDraft?.id === updated.id) {
        setThoughtDrawerAnnoId(updated.id);
        setThoughtDraft(null);
      }
    },
    deleteAnnotation: handleDeleteAnnotation,
    askAiAboutQuote: canUseAi ? askAiAboutQuote : undefined,
  }), [
    activePanel, aiMessages, aiSettings, annotations, askAiAboutQuote, book, bookmarks, canUseAi,
    currentChapter, handleDeleteAnnotation, handleSaveAiAsThought, handleUpdateAnnotation,
    jumpToReaderPosition, noteExportTargets, notesEnabled, onExportNotesToPlugin, onOpenAiSettings,
    onToast, pendingAiQuote, setThoughtDraft, setThoughtDrawerAnnoId, thoughtDraft, thoughtDrawerAnno,
  ]);

  const handleToggleTheme = useCallback(() => {
    const next = isDark ? 'light' : 'dark';
    onUpdateSettings({ appAppearance: next, theme: next, customThemeId: undefined });
  }, [isDark, onUpdateSettings]);

  return (
    <div
      ref={readerSurfaceRef}
      style={readerSurfaceStyle}
      data-pdf-original-open={pdfOriginalOpen ? 'true' : undefined}
      data-study-overlay-open={studyPopover || activeStudyCard ? 'true' : undefined}
      className="plip-reader-surface plip-paper-surface relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-paper)] text-[var(--plip-ink)] transition-colors duration-300 ease-out"
      onClick={() => {
        if (editingAnnotation) setEditingAnnotation(null);
        if (activeFootnote) setActiveFootnote(null);
        if (studyPopover) setStudyPopover(null);
        if (activeStudyCard) setActiveStudyCard(null);
      }}
    >
      <ReaderTopBar
        headerRef={readerHeaderRef}
        pdfToggleRef={pdfToggleRef}
        headerSubtitleInputRef={headerSubtitleInputRef}
        showHud={showTopBar}
        sourceWebOpen={sourceWebOpen}
        macOverlayTitlebar={macOverlayTitlebar}
        winCustomTitlebar={winCustomTitlebar}
        fullHeightComic={fullHeightComic}
        isDuoRightRail={foldable.isDuoRightRail}
        bookId={book.id}
        bookTitle={sourceWebOpen && webNavState?.title?.trim() ? webNavState.title.trim() : book.title}
        bookFormat={book.format}
        readingSeconds={book.readingSeconds}
        pdfOriginalOpen={pdfOriginalOpen}
        openingPdfOriginal={openingPdfOriginal}
        canTranslateBook={canTranslateBook}
        hasOriginalPdfText={hasOriginalPdfText}
        translationActive={translation.visible || study.anyActive || activePanel === 'translation'}
        translationRunning={translation.anyActiveTranslation || study.analyzing}
        hasMediaSubtitles={Boolean(media && mediaEnabled)}
        isDark={isDark}
        backLabel={backLabel}
        backDesktopLabel={backDesktopLabel}
        extraActions={extraHeaderActions}
        onShowHud={handleShowHud}
        onBack={returnToBookshelf}
        onToggleTheme={handleToggleTheme}
        onTogglePdfOriginal={handleTogglePdfOriginal}
        onToggleTranslationPanel={handleToggleTranslationPanel}
        onSubtitleFilePicked={handleSubtitleFilePicked}
        onSourceHeaderHeightChange={setWebHeaderClearancePx}
      />

      {book.sourceUrl && !hideWebUrlBar && (
        <Suspense fallback={null}>
          <ReaderWebUrlBar
            sourceUrl={book.sourceUrl}
            liveNavState={webNavState}
            mode={webMode}
            visible={showTopBar}
            nativeFloatingOverlay={useNativeFloatingWebBar}
            nativeSuspended={webSurfaceSuspended}
            nativeSurfaceReady={webSurfaceReady}
            paperTheme={settings.theme}
            reportClearance={needsFallbackBarClearance}
            disableExtract={book.format === 'video'}
            autoImportPhase={webAutoImportPhase}
            onDismissAutoImportHint={dismissWebAutoImportHint}
            onModeChange={handleWebModeChange}
            onNavigateUrl={handleWebNavigateUrl}
            onParseCurrentPage={onOpenSourceUrl ? handleWebParseCurrentPage : undefined}
            onClearanceChange={setWebFallbackBarClearancePx}
            onNativeFloatingBarUnsupported={handleNativeFloatingBarUnsupported}
          />
        </Suspense>
      )}

      {sourceWebOpen && book.sourceUrl && (
        <Suspense fallback={null}>
          <ReaderOriginalWebSurface
            sourceUrl={book.sourceUrl}
            revision={webReloadRevision}
            suspended={webSurfaceSuspended}
            topClearancePx={webBarClearancePx}
            leftInsetPx={webSurfaceLeftInsetPx}
            rightInsetPx={webSurfaceRightInsetPx}
            desktopMode={webDesktopMode}
            onNavStateChange={setWebNavState}
            onNativeReadyChange={setWebSurfaceReady}
          />
        </Suspense>
      )}

      {pdfOriginalOpen && (
        <Suspense fallback={null}>
          <OriginalPdfView
            book={book}
            allChapters={allChapters}
            annotations={originalPdfAnnotations}
            showHud={showHud}
            inTauri={inTauri}
            initialSource={resumeOriginalOnOpen.current ? initialData.pdfOriginal?.source : undefined}
            getInitialPage={getInitialPdfPage}
            requestedPage={pdfPageRequest}
            onPageChange={handleOriginalPageChange}
            onTurnPage={turnPdfPage}
            onToggleHud={handleToggleHud}
            onClearPage={handleClearPdfPage}
            onSelectQuote={handlePdfSelectQuote}
            onClickAnnotation={handleClickAnnotation}
            spread={pdfSpread}
            gutter={pdfSpread ? pageColumnGap : 0}
            pageFlipStyle={settings.pageFlipStyle ?? 'curl'}
            autoCrop={Boolean(settings.pdfAutoCrop)}
            onToggleAutoCrop={() => onUpdateSettings({ pdfAutoCrop: !settings.pdfAutoCrop })}
            aiSettings={aiSettings}
            onToast={onToast}
          />
        </Suspense>
      )}

      {/* Opacity, not visibility. The scanned pages force visibility:visible on
          their spread, which paints straight through an `invisible` ancestor and
          leaves a second page under the PDF. Opacity hides that spread and does
          not pause a video parked in this same tree. */}
      <div className={pdfOriginalOpen || sourceWebOpen ? 'plip-reader-covered pointer-events-none absolute inset-0 flex flex-col opacity-0' : 'contents'} inert={pdfOriginalOpen || sourceWebOpen}>
      {/* Main Reading Stage */}
      {media && mediaEnabled ? (
        <Suspense fallback={null}>
          <VideoReadingSurface
            controller={media}
            bookTitle={book.title}
            mediaPluginId={book.mediaPluginId}
            sourceUrl={book.sourceUrl}
            onToggleControls={handleToggleHud}
            controlsVisible={showTopBar}
            collapsed={false}
            parked={leavingScreen}
            miniMode={videoMiniMode}
            onToggleMiniMode={handleToggleVideoMiniMode}
            onPlaybackStart={onVideoPlaybackStart}
            bookId={book.id}
            onDownloaded={handleVideoDownloaded}
            onUpdateBook={onUpdateBook}
            onPickSubtitleFile={handlePickSubtitleFile}
            addingSubtitle={headerSubtitleParsing}
            contentRef={readerContentRef}
            highlightOverlayRef={selectionOverlayRef}
            onContentMouseUp={handleReaderMouseUp}
            fontSize={settings.fontSize}
            fontClass={fontClass}
            lineHeight={settings.lineHeight}
            macOverlayTitlebar={macOverlayTitlebar}
            ttsActiveCue={videoTtsActiveCue}
            audioNarrationPlaying={hasMiniPlayer}
            searchJumpTick={searchJumpTick}
            renderCue={renderVideoCue}
          />
        </Suspense>
      ) : comic?.mode === 'strip' ? (
        <div
          data-comic-mode="strip"
          className={`relative flex min-h-0 flex-1 flex-col overflow-hidden ${fullHeightComic ? '' : 'plip-safe-top plip-safe-bottom'}`}
        >
          <div ref={comicViewportRef} className="plip-safe-x relative flex min-h-0 flex-1 overflow-hidden">
            {comicSurface}
          </div>
          {comicStatus}
        </div>
      ) : !isPaginatedMode ? (
        <ReaderScrollStage
          bookId={book.id}
          hasSourceUrl={Boolean(book.sourceUrl)}
          hideProgress={hideProgress}
          progressChapterIndex={book.progress.chapterIndex}
          progressBlockIndex={book.progress.blockIndex}
          chapterIndex={chapterIndex}
          totalChapters={allChapters.length}
          currentChapterTitle={currentChapter?.title}
          prevScrollChapter={prevScrollChapter}
          nextScrollChapter={nextScrollChapter}
          prevChapterTranslations={prevScrollChapter ? translation.getChapterParagraphs(chapterIndex - 1) : undefined}
          nextChapterTranslations={nextScrollChapter ? translation.getChapterParagraphs(chapterIndex + 1) : undefined}
          prevChapterAnnotations={prevScrollChapter ? bookAnnotationIndex.get(chapterIndex - 1) : undefined}
          nextChapterAnnotations={nextScrollChapter ? bookAnnotationIndex.get(chapterIndex + 1) : undefined}
          translationLanguage={translation.language}
          hasInlineTranslation={Boolean(inlineParagraphs)}
          pageWidth={settings.pageWidth}
          fontSize={settings.fontSize}
          lineHeight={settings.lineHeight}
          letterSpacing={settings.letterSpacing}
          paragraphSpacing={settings.paragraphSpacing}
          zhConvert={settings.zhConvert}
          fontClass={fontClass}
          blockFormatting={blockFormatting}
          blockLabels={blockLabels}
          showHud={showHud}
          pdfOriginalOpen={pdfOriginalOpen}
          scrollBottomPad={scrollBottomPad}
          chapterReadingMinutes={chapterReadingMinutes}
          renderedBlocks={renderedBlocks}
          segmented={segmentedBlocks !== null}
          segmentSize={segmentSize}
          pinnedSegmentBlocks={pinnedSegmentBlocks}
          jumpSegmentBlock={jumpSegmentBlock}
          scrollContainerRef={scrollContainerRef}
          selectionOverlayRef={selectionOverlayRef}
          prevChapterElRef={prevChapterElRef}
          nextChapterElRef={nextChapterElRef}
          readerContentRef={readerContentRef}
          previousChapterBoundaryRef={previousChapterBoundaryRef}
          nextChapterBoundaryRef={nextChapterBoundaryRef}
          chapterSegmentsRef={chapterSegmentsRef}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={cancelTouch}
          onReaderMouseUp={handleReaderMouseUp}
          onScrollSurfaceClick={handleScrollSurfaceClick}
          onNeedsMount={handleSegmentWindowChange}
          onWindowMounted={handleSegmentWindowMounted}
          onFinishBook={markBookFinished}
          onClickAnnotation={handleClickAnnotation}
          onOpenThought={handleOpenThought}
          onClickFootnote={handleClickFootnote}
          onClickImage={openImagePreview}
        />
      ) : (
        <ReaderPagedStage
          comicMode={comic?.mode}
          hasComic={Boolean(comic)}
          comicRtl={comicRtl}
          atNavStart={atNavStart}
          atNavEnd={atNavEnd}
          onEdgeNext={handlePagedEdgeNext}
          onEdgePrev={handlePagedEdgePrev}
          comicSurface={comicSurface}
          comicStatus={comicStatus}
          imagePages={imagePages}
          imageSpreadChapterId={imageSpreadChapterId}
          hasCurrentChapter={Boolean(currentChapter)}
          hasSourceUrl={Boolean(book.sourceUrl)}
          showHud={showHud}
          pageWidth={settings.pageWidth}
          pagedPadding={pagedPadding}
          turnsAsSpread={turnsAsSpread}
          isTwoColumnSpread={isTwoColumnSpread}
          viewportMetrics={viewportMetrics}
          pageColumnGap={pageColumnGap}
          pageStepPx={pageStepPx}
          pagesPerSpread={pagesPerSpread}
          pageIndex={pageIndex}
          totalPages={totalPages}
          currentPageTurn={currentPageTurn}
          flashingBlock={flashingBlock}
          fontSize={settings.fontSize}
          lineHeight={settings.lineHeight}
          fontClass={fontClass}
          renderedBlocks={renderedBlocks}
          scanPageLabel={scanPageLabel}
          chapterReadingMinutes={chapterReadingMinutes}
          overallPercentLabel={computeOverallPercent(
            chapterIndex,
            totalPages <= 1 ? 1 : pageIndex / (totalPages - 1),
          ).toFixed(1)}
          pagedSheetRef={pagedSheetRef}
          pagedViewportRef={pagedViewportRef}
          selectionOverlayRef={selectionOverlayRef}
          pagedTrackRef={pagedTrackRef}
          readerContentRef={readerContentRef}
          paperTurnHostRef={paperTurnHostRef}
          swipeClickUntilRef={swipeClickUntil}
          onPagedMouseDown={handlePagedMouseDown}
          onPagedPointerDown={handlePagedPointerDown}
          onTouchStart={handleTouchStart}
          onPagedTouchMove={handlePagedTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={cancelTouch}
          onReadingSurfaceClick={handleReadingSurfaceClick}
          onReaderMouseUp={handleReaderMouseUp}
          onPreviewImage={openImagePreview}
        />
      )}

      <ReaderStagePills
        showAudioHint={Boolean(
          (isAudioPlayingForThisBook || isAudioPausedForThisBook) &&
            !hasMiniPlayer &&
            audioChapterIndex === chapterIndex &&
            !undoJumpTarget,
        )}
        isAudioPlayingForThisBook={isAudioPlayingForThisBook}
        macOverlayTitlebar={macOverlayTitlebar}
        winCustomTitlebar={winCustomTitlebar}
        onToggleAudioPlay={onToggleAudioPlay}
        bottomPopoverBottom={bottomPopoverBottom}
        translationStatus={readerTranslationPill}
      />

      </div>

      <ReaderGlobalPills
        showSearchBar={Boolean(searchBarOpen && searchQuery.trim() && activePanel !== 'search')}
        searchQuery={searchQuery}
        searchHitCount={searchHits.length}
        activeSearchHitIndex={activeSearchHitIndex}
        showHud={showTopBar}
        macOverlayTitlebar={macOverlayTitlebar}
        winCustomTitlebar={winCustomTitlebar}
        hasWebUrlBar={Boolean(book.sourceUrl) && !hideWebUrlBar}
        onRefocusSearchHit={handleRefocusSearchHit}
        onStepSearchHit={stepSearchHit}
        onExpandSearchList={handleExpandSearchList}
        onDismissSearch={dismissSearch}
        undoJumpTarget={undoJumpTarget}
        undoJumpBottom={undoJumpBottom}
        onRestoreUndoJump={handleRestoreUndoJump}
        onDismissUndoJump={handleDismissUndoJump}
        remoteProgressTarget={remoteProgressTarget}
        onAcceptRemoteProgress={handleAcceptRemoteProgress}
        onDismissRemoteProgress={dismissRemoteProgress}
      />

      <ReaderDesktopDock
        buttons={dockButtons}
        visible={showHud || activePanel !== 'none'}
      />

      <ReaderBottomHud
        desktopBottomHudRef={desktopBottomHudRef}
        mobileBottomHudRef={mobileBottomHudRef}
        showHud={showHud}
        showBottomHud={showBottomHud}
        hasMiniPlayer={hasMiniPlayer}
        fullHeightComic={fullHeightComic}
        isDuoRightRail={foldable.isDuoRightRail}
        isPageNavigation={isPageNavigation}
        navIndex={navIndex}
        navCount={navCount}
        navPreview={navPreview}
        pageLabel={pageLabel}
        atNavStart={atNavStart}
        atNavEnd={atNavEnd}
        scrubPreviewChapter={scrubPreviewChapter}
        mobileActions={mobileToolActions}
        mobileVideoControl={mobileVideoControl}
        onSetScrubPreview={setScrubPreviewChapter}
        onSetNavIndex={setNavIndex}
        onStepNav={stepNav}
      />

      <ReaderOverlays
        book={book}
        leavingScreen={leavingScreen}
        activeFootnote={activeFootnote}
        previewImage={previewImage}
        onCloseFootnote={clearActiveFootnote}
        onClosePreviewImage={handleClosePreviewImage}
        onOpenAgentDrawer={canUseAi ? onOpenAgentDrawer : undefined}
        onToast={onToast}
      />

      {!leavingScreen && (
        <StudySentenceHoverOverlay
          containerRef={readerContentRef}
          scrollContainerRef={scrollContainerRef}
          enabled={Boolean(
            canTranslate &&
              ((study.preferences.source.enabled && study.preferences.source.sentenceAudio) ||
                (study.preferences.translation.enabled && study.preferences.translation.sentenceAudio)),
          )}
          suspended={Boolean(
            studyPopover ||
              activeStudyCard ||
              activePanel !== 'none' ||
              selectionState ||
              editingAnnotation,
          )}
          chapterKey={currentChapter?.id ?? chapterIndex}
          pageIndex={pageIndex}
          readingMode={settings.readingMode}
          currentChapter={currentChapter}
          inlineParagraphs={inlineParagraphs}
          zhConvert={settings.zhConvert}
          sourceLanguage={study.sourceLanguage}
          translationLanguage={translation.language}
          sourceConfig={study.preferences.source}
          translationConfig={study.preferences.translation}
          sourceAnnotations={study.sourceAnnotations}
          translationAnnotations={study.translationAnnotations}
          activePlayback={activeStudyPlayback}
          onPlayAudio={handlePlayStudyAudio}
          onInspectPopover={handleInspectStudySentencePopover}
        />
      )}

      <StudyPopover
        isPrivate={Boolean(book.isPrivate)}
        popover={leavingScreen ? null : studyPopover}
        activePlayback={activeStudyPlayback}
        isCardExpanded={Boolean(
          studyPopover &&
            activeStudyCard?.key === studyCardKey(studyPopover.track, studyPopover.blockIndex),
        )}
        canToggleCard={canToggleStudyPopoverCard}
        onPlayAudio={handlePlayStudyAudio}
        onToggleParagraphCard={handleToggleStudyCard}
        onClose={handleCloseStudyPopover}
        onToast={onToast}
      />

      <StudyParagraphCard
        open={Boolean(activeStudyCardData)}
        anchorRect={activeStudyCardData?.rect}
        blockIndex={activeStudyCardData?.blockIndex ?? 0}
        track={activeStudyCardData?.track ?? 'source'}
        language={activeStudyCardData?.language}
        config={activeStudyCardData?.config ?? null}
        annotation={activeStudyCardData?.annotation}
        sentences={activeStudyCardData?.sentences ?? []}
        analyzing={study.analyzing}
        activePlayback={activeStudyPlayback}
        onPlayAudio={handlePlayStudyAudio}
        onClose={handleCloseStudyCard}
      />

      {/* Selection Toolbar with Smart Snap-to-Sentence & Live Scroll Following */}
      <MotionPresence>{!leavingScreen && activeToolbarRect && !!activeQuoteText && (
        <SelectionToolbar
          rect={activeToolbarRect}
          getLiveRect={getLiveSelectionRect}
          activeStyle={editingAnnotation?.annotation.style ?? preferredStyle}
          activeColor={editingAnnotation?.annotation.color ?? preferredColor}
          isEditingExisting={Boolean(editingAnnotation)}
          canSnapSentence={Boolean(selectionState && !selectionState.spansBlocks)}
          context={selectionToolbarContext}
          onSnapToSentence={handleSnapToSentence}
          onCopy={handleSelectionCopy}
          onApplyMark={notesEnabled ? handleApplyMark : undefined}
          onWriteThought={notesEnabled ? handleOpenWriteThoughtFromToolbar : undefined}
          onLookupWord={handleSelectionLookup}
          onAskAi={canUseAi ? handleSelectionAskAi : undefined}
          onSpeakHere={disableListening ? undefined : handleSelectionSpeakHere}
          onDelete={editingAnnotation ? handleSelectionDelete : undefined}
          onDismiss={editingAnnotation ? handleDismissEditingAnnotation : undefined}
        />
      )}</MotionPresence>

      <ReaderDrawerStack
        leavingScreen={leavingScreen}
        book={book}
        allChapters={allChapters}
        chapterIndex={chapterIndex}
        bookmarks={bookmarks}
        activePanel={activePanel}
        tocTab={tocTab}
        settings={settings}
        aiSettings={aiSettings}
        notesEnabled={notesEnabled}
        aiEnabled={aiEnabled}
        canUseAi={canUseAi}
        showPaperThemePicker={showPaperThemePicker}
        pdfOriginalOpen={pdfOriginalOpen}
        comicDirection={comicOptions?.direction}
        translation={activePanel === 'translation' ? translation : undefined}
        study={activePanel === 'translation' ? study : undefined}
        translationLanguage={translation.language}
        translationReady={translation.ready}
        translationEngine={translation.engine}
        audioChapterIndex={audioChapterIndex}
        audioTranslationLanguage={audioTranslationLanguage}
        isAudioPlayingForThisBook={isAudioPlayingForThisBook}
        searchQuery={searchQuery}
        searchHits={searchHits}
        activeSearchHitIndex={activeSearchHitIndex}
        pluginDrawers={pluginDrawers}
        drawerSession={drawerSession}
        lookup={lookup}
        onSetActivePanel={setActivePanel}
        onClosePanel={handleClosePanel}
        onSelectChapter={handleSelectTocChapter}
        onJumpBookmark={handleJumpBookmark}
        onDeleteBookmark={handleDeleteBookmark}
        onComicDirectionChange={handleComicDirectionChange}
        onUpdateReaderSettings={updateReaderSettings}
        onUpdateSettings={onUpdateSettings}
        onClosePdfOriginal={closePdfOriginal}
        onChooseNarrationLanguage={chooseNarrationLanguage}
        onSearchQueryChange={handleSearchQueryChange}
        onSelectSearchHit={jumpToSearchHit}
        onToggleAudioPlay={onToggleAudioPlay}
        onSearchLookupOccurrences={searchLookupOccurrences}
        onJumpFromLookup={handleJumpFromLookup}
        onSaveLookupTranslation={handleSaveLookupTranslation}
        onOpenAgentDrawer={onOpenAgentDrawer}
        onAskAiFromLookupFallback={handleAskAiFromLookupFallback}
        onCloseLookup={handleCloseLookup}
        onToast={onToast}
      />
    </div>
  );
});
