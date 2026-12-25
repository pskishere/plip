import { DismissStack } from '../../lib/reader/dismissStack';
import { MotionPresence, useMotionClosing } from '../common/MotionPresence';
import { translate, useLocale } from '../../lib/i18n';
import { COMIC_FORMATS, IMAGE_SPREAD_FORMATS, MEDIA_FORMATS } from '../../lib/parsers/bookFormats';
import React, { lazy, Suspense, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Sun } from '../icons/IconfontIcons';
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
import { hasMacOverlayTitlebar, isTauriApp } from '../../lib/native/tauriBridge';
import { isIosDevice } from '../../lib/iosKeyboard';
import { useFoldableViewport } from '../../lib/foldable';
import { BookAssetRevisionContext } from './BookAssetRevisionContext';
import { ComicReadingSurface } from './ComicReadingSurface';
import { VideoReadingSurface } from './VideoReadingSurface';
import {
  ReaderOriginalWebSurface,
  ReaderWebUrlBar,
} from './ReaderWebUrlBar';
import { isEphemeralBookId } from '../../lib/books/ephemeralBook';
import type { WebParseOptions } from '../../lib/web/webPageExtractor';
import { useBookTranslation } from '../../hooks/useBookTranslation';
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
import { useReaderDrawers, type ReaderDrawerSession, type ReaderNoteExportTarget } from './readerDrawerSlot';
import { useBuiltinPlugins } from '../../core/plugins/builtinPluginsContext';
import { plipHostEvents } from '../../core/plugins/hostEvents';
import { useReaderBlockDecorators } from '../../core/plugins/hostSlots';
import { captureVisiblePdfCanvasDataUrl } from '../../lib/ai/imageCapture';
import { publishLiveProgress } from '../../lib/reader/liveProgress';
import { supportsCustomHighlightApi } from '../../lib/text/customHighlight';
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
import {
  SEARCH_RESULTS_LIMIT,
  useReaderSearch,
} from './hooks/useReaderSearch';
import { useAutoScroll } from './hooks/useAutoScroll';
import { useReaderKeyboard } from './hooks/useReaderKeyboard';
import { useReaderPageGestures } from './hooks/useReaderPageGestures';
import { useReaderAnnotations } from './hooks/useReaderAnnotations';
import { useReaderNarrationFollow } from './hooks/useReaderNarrationFollow';
import { useScrollChapterSeam } from './hooks/useScrollChapterSeam';
import { useReaderWebMode } from './hooks/useReaderWebMode';
import { useReadingActivityTracker } from './hooks/useReadingActivityTracker';
import { useReaderPdfOriginal } from './hooks/useReaderPdfOriginal';
import { useReaderPagination } from './hooks/useReaderPagination';
import { useReaderToolbarAndNav } from './hooks/useReaderToolbarAndNav';
import { useReaderSelectionActions } from './hooks/useReaderSelectionActions';
import { useReaderNativeMobile } from './hooks/useReaderNativeMobile';
import { useReaderBlocks } from './hooks/useReaderBlocks';

const PdfOriginalView = lazy(loadPdfOriginalView);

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
  onOpenSourceUrl?: (url: string, force?: boolean, options?: WebParseOptions) => Promise<void>;
  onSaveSourceAsNewBook?: (url: string, options?: WebParseOptions) => Promise<void>;
  onAppendSourceChapter?: (url: string, options?: WebParseOptions) => Promise<void>;
  noteExportTargets?: ReadonlyArray<ReaderNoteExportTarget>;
  onExportNotesToPlugin?: (pluginId: string, book: BookMeta) => Promise<void>;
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
  onSaveSourceAsNewBook,
  onAppendSourceChapter,
  noteExportTargets,
  onExportNotesToPlugin,
  onToast,
}: ReaderViewProps) {
  // Built-in plugin flags: disabling Notes/AI hides reader entry points without touching stored data.
  const { prefs: builtinPluginPrefs, isPluginEnabled } = useBuiltinPlugins();
  const notesEnabled = builtinPluginPrefs.notes;
  const aiEnabled = builtinPluginPrefs.ai;
  // `reader.drawer` extension point: drawers contributed by enabled plugins.
  const pluginDrawers = useReaderDrawers(isPluginEnabled);
  const blockDecorators = useReaderBlockDecorators(Boolean(book.isPrivate), isPluginEnabled);
  const leavingScreen = useMotionClosing() || parked;
  const comicEnabled = COMIC_FORMATS.has(book.format) || Boolean(initialData.comicPageBlocks);
  const [comicOptions, setComicOptions] = useState(() =>
    comicEnabled ? comicPreferences(book, initialData, readerSettings.readingMode) : null);
  const settings = useMemo(() => comicOptions
    ? { ...readerSettings, readingMode: comicOptions.mode }
    : readerSettings, [comicOptions?.mode, readerSettings]);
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
  const useNativeHighlights = supportsCustomHighlightApi();
  const isDark = settings.theme === 'dark';
  const inTauri = isTauriApp();
  const macOverlayTitlebar = hasMacOverlayTitlebar();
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
        : activePanel === 'mindmap'
          ? 'mindmap'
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

  // Immersive HUD: starts hidden in paginated/dual modes for pure paper calm (tap center or press H to reveal!)
  const [showHud, setShowHud] = useState(() => pdfOriginalOpen || settings.readingMode === 'scroll');
  const showBottomHud = showHud;
  const [scrubPreviewChapter, setScrubPreviewChapter] = useState<number | null>(null);
  const mobileChapterScrubbing = useRef(false);
  const [undoJumpTarget, setUndoJumpTarget] = useState<UndoJumpTarget | null>(null);

  const [viewportMetrics, setViewportMetrics] = useState({ width: 900, height: 640 });
  const [isViewportResizing, setIsViewportResizing] = useState(false);
  const resizeTimerRef = useRef<number | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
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
  const desktopChapterScrubbingRef = useRef(false);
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
  const stopAutoScrollRef = useRef<() => void>(() => {});
  const lastSavedProgressRef = useRef<Omit<ReadingProgress, 'pageIndex'> & { pageIndex?: number | null }>(book.progress);
  useEffect(() => {
    lastSavedProgressRef.current = book.progress;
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
  const pageColumnGap = isTwoColumnSpread
    ? Math.round(Math.max(
      36,
      Math.min(64, viewportMetrics.width * 0.05),
      foldable.isDualHorizontal && foldable.hingeGapPx > 0 ? foldable.hingeGapPx + 32 : 0,
    ))
    : 32;
  const pageStepPx = viewportMetrics.width + pageColumnGap;
  const pagesPerSpread = isTwoColumnSpread ? 2 : 1;

  useLayoutEffect(() => {
    if (!isPaginatedMode) return;
    const vp = pagedViewportRef.current;
    if (!vp) return;
    setIsViewportResizing(false);
    let width = vp.clientWidth;
    let height = vp.clientHeight;
    setViewportMetrics((previous) =>
      previous.width === width && previous.height === height ? previous : { width, height },
    );
    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = 0;
        const nextWidth = vp.clientWidth;
        const nextHeight = vp.clientHeight;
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
  }, [isPaginatedMode, settings.pageWidth]);

  const canTranslateBook = useMemo(() => !usesImageSpreads &&
    ((!chaptersFullyLoaded && book.totalChars > 0) ||
      allChapters.some(chapter => chapter.blocks.some(block => 'text' in block && block.type !== 'code' && block.text.trim()))),
  [allChapters, book.totalChars, chaptersFullyLoaded, usesImageSpreads]);
  const canTranslate = !pdfOriginalOpen && canTranslateBook;
  const translation = useBookTranslation(book.id, allChapters, currentChapter, book.language,
    translationViewport?.chapterId === currentChapter?.id ? translationViewport?.indices : undefined, canTranslate, aiSettings, {
      bookTitle: book.title,
      bookAuthor: book.author,
    }, { panelOpen: activePanel === 'translation', wholeBookAvailable: canTranslateBook, leavingReader: leavingScreen },
    // Video transcripts and imported web articles are often foreign-language reading,
    // so translation is useful right away without turning it on first.
    // A saved preference for this book still wins.
    MEDIA_FORMATS.has(book.format) || Boolean(book.sourceUrl));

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
      lastSavedProgressRef.current = { ...saved, ...nextProgress };
      publishLiveProgress(book.id, { percent, finished: percent >= 99 || book.finished });
      plipHostEvents.emit('reading:progress', {
        bookId: book.id,
        chapterIndex: chIdx,
        progress: percent,
        isPrivate: Boolean(bookRef.current.isPrivate),
      });
      onUpdateBook(bookRef.current.id, {
        lastReadAt: Date.now(),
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
    webPickerActive,
    webDesktopMode,
    sourceWebOpen,
    webSurfaceSuspended,
    webSurfaceLeftInsetPx,
    webSurfaceRightInsetPx,
    handleWebModeChange,
    handleWebNavigateUrl,
    handleWebParseCurrentPage,
    handleWebTogglePicker,
    handleWebToggleDesktopMode,
  } = useReaderWebMode({
    book,
    activePanel,
    hasModalOverlay: Boolean(
      previewImage ||
      lookup ||
      activeFootnote ||
      thoughtDrawerAnnoId ||
      thoughtDraft ||
      activePanel === 'mindmap' ||
      activePanel === 'shortcuts',
    ),
    setActivePanel,
    setShowHud,
    onOpenSourceUrl,
  });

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
    showHud,
    canTranslate,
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
    onToast,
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
    stopAutoScrollRef,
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
    const measure = () => {
      let hudHeight = 0;
      if (showHud && mobileBottomHudRef.current) {
        hudHeight = Math.max(hudHeight, mobileBottomHudRef.current.getBoundingClientRect().height);
      }
      if (showBottomHud && desktopBottomHudRef.current) {
        hudHeight = Math.max(hudHeight, desktopBottomHudRef.current.getBoundingClientRect().height);
      }
      setBottomHudHeight(Math.ceil(hudHeight));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    if (mobileBottomHudRef.current) observer.observe(mobileBottomHudRef.current);
    if (desktopBottomHudRef.current) observer.observe(desktopBottomHudRef.current);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [showHud, showBottomHud, hasMiniPlayer, pdfOriginalOpen, pdfPageInfo?.count, allChapters.length]);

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
    mediaEnabled,
    hasMediaController: Boolean(media),
    showHud,
    readerContentRef,
    readerHeaderRef,
    flashBlock,
    jumpToReaderPosition,
  });

  useImperativeHandle(ref, () => ({
    isLeavingReader: () => !activeFootnote && activePanel === 'none',
    goBack: () => {
      const stack = new DismissStack();
      stack.push(returnToBookshelf, 'exit');
      if (activePanel !== 'none') stack.push(() => setActivePanel('none'), 25);
      if (activeFootnote) stack.push(() => setActiveFootnote(null), 'popover');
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
    onUpdateSettings(patch);
  }, [comicEnabled, currentChapter, finishScrollSave, onUpdateSettings, settings.readingMode, updateComicOptions]);

  const {
    autoScrollActive,
    setAutoScrollActive,
    autoScrollPaused,
    setAutoScrollPaused,
    autoScrollSpeed,
    setAutoScrollSpeed,
    toggleAutoScroll,
  } = useAutoScroll({
    isPaginatedMode,
    chapterIndex,
    totalChapters: allChapters.length,
    scrollContainerRef,
    comicViewportRef,
    nextChapterElRef,
    goToChapter,
    updateReaderSettings,
    onToast,
  });
  stopAutoScrollRef.current = () => setAutoScrollActive(false);

  const cycleReadingMode = useCallback(() => {
    // The original PDF is rasterized per page, so scroll looks the same as a single page.
    const order: ReadingMode[] = pdfOriginalOpen ? ['paged', 'dual'] : ['paged', 'dual', 'scroll'];
    const current = pdfOriginalOpen && settings.readingMode === 'scroll' ? 'paged' : settings.readingMode;
    const next = order[(Math.max(0, order.indexOf(current)) + 1) % order.length];
    updateReaderSettings({ readingMode: next });
    setAutoScrollActive(false);
    if (!pdfOriginalOpen) setShowHud(next === 'scroll');
    const label =
      next === 'scroll' ? translate("上下滚动模式") : next === 'paged' ? translate("单页沉浸翻页") : translate("桌面双栏书页");
    onToast(translate("已切换至 {label}", { label }));
  }, [onToast, pdfOriginalOpen, setAutoScrollActive, settings.readingMode, updateReaderSettings]);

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
    if (settings.tapAnywhereNext) {
      if (relX > 0.36 && relX < 0.64) setShowHud((v) => !v);
      else nextPageOrChapter(e.clientY);
      return;
    }

    if (relX < 0.28) {
      if (comicRtl) nextPageOrChapter(e.clientY);
      else prevPageOrChapter(e.clientY);
    } else if (relX > 0.72) {
      if (comicRtl) prevPageOrChapter(e.clientY);
      else nextPageOrChapter(e.clientY);
    }
    else setShowHud((v) => !v);
  }, [activePanel, comic, comicEnabled, comicRtl, nextPageOrChapter, prevPageOrChapter, settings.tapAnywhereNext]);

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
    showHud,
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

  const clearActiveFootnote = useCallback(() => setActiveFootnote(null), [setActiveFootnote]);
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
    showHud,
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

  useReaderKeyboard({
    leavingScreen,
    book,
    chapterIndex,
    totalChapters: allChapters.length,
    activePanel,
    tocTab,
    hasSelectionOrEditing: Boolean(selectionState || editingAnnotation),
    hasActiveFootnote: Boolean(activeFootnote),
    autoScrollActive,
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
    isPluginEnabled,
    setActivePanel,
    setShowHud,
    setAutoScrollActive,
    setAutoScrollPaused,
    clearSelectionAndEditing,
    clearActiveFootnote,
    dismissSearch,
    stepSearchHit,
    returnToBookshelf,
    turnPdfPage,
    nextPageOrChapter,
    prevPageOrChapter,
    jumpToChapter: jumpToReaderPosition,
    toggleAutoScroll,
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
    bottomPopoverPosition,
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
    isPluginEnabled,
    annotationsCount: annotations.length,
    hasCurrentChapterBookmark,
    isFullscreen,
    autoScrollActive,
    isAudioPlayingForThisBook,
    pdfOriginalOpen,
    hasOriginalPdfText,
    pdfPageInfo,
    comic,
    media,
    mediaEnabled,
    showHud,
    hasMiniPlayer,
    bottomHudHeight,
    scrubPreviewChapter,
    setActivePanel,
    setPdfPageRequest,
    setUndoJumpTarget,
    onUpdateSettings,
    cycleReadingMode,
    toggleAutoScroll,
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
      const count = await refetchMediaSubtitles();
      if (count > 0) onToast(translate('字幕已更新：{count} 句', { count }));
    } catch (error) {
      console.warn('post-download subtitle refresh failed', error);
    }
  }, [book.id, book.mediaPluginId, book.sourceUrl, onToast, onUpdateBook, refetchMediaSubtitles]);
  const handlePickSubtitleFile = useCallback(() => headerSubtitleInputRef.current?.click(), [headerSubtitleInputRef]);
  const handleToggleAutoScrollPaused = useCallback(() => setAutoScrollPaused((p) => !p), [setAutoScrollPaused]);
  const handleStopAutoScroll = useCallback(() => setAutoScrollActive(false), [setAutoScrollActive]);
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
    : `pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+10px),12px)] sm:pt-[max(calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+12px),16px)] ${
        macOverlayTitlebar ? 'pointer-fine:pt-10' : ''
      } pb-[max(calc(var(--plip-safe-bottom)+30px),34px)] sm:pb-[max(calc(var(--plip-safe-bottom)+34px),38px)]`;

  const comicSurface = useMemo(() => (comic ? (
    <>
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
      {comic.unavailable && (
        <div className="absolute inset-0 m-auto z-10 flex h-fit w-fit flex-col items-center gap-2 rounded-2xl bg-[var(--plip-surface)] p-4 text-sm shadow-[var(--plip-shadow)]" role="status">
          {translate("无法加载书籍正文。")}
          <button type="button" className="rounded-lg bg-[var(--plip-accent-soft)] px-3 py-1.5 text-[var(--plip-accent)]" onClick={comic.retry}>
            {translate("重试")}
          </button>
        </div>
      )}
    </>
  ) : null), [
    activePanel, comic, comicOptions?.direction, handleComicPreview, handleToggleHud, locale, pageColumnGap, previewImage,
  ]);

  const comicStatus = useMemo(() => (comic && !showHud ? (
    <div className="pointer-events-none absolute inset-x-0 bottom-[max(8px,var(--plip-safe-bottom))] z-20 flex items-center justify-between gap-2 pl-[max(20px,env(safe-area-inset-left,0px))] pr-[max(20px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)] select-none">
      <span className="flex items-center gap-2">
        <ReaderClock />
        <span aria-hidden="true">·</span>
        {translate("第 {page} / {total} 页", { page: comic.pageIndex + 1, total: comic.pageCount })}
      </span>
      <ReaderProgressPercent bookId={book.id} />
    </div>
  ) : null), [book.id, comic, locale, showHud]);

  const {
    brightnessOpacity,
    edgeBrightnessHud,
    handleSurfaceTouchStart,
    handleSurfaceTouchMove,
    commitEdgeBrightnessDrag,
    handleSurfaceClickCapture,
  } = useReaderNativeMobile({
    leavingScreen,
    bookFormat: book.format,
    settings,
    showHud,
    sourceWebOpen,
    activePanel,
    allowEdgeBrightness: isPaginatedMode && book.format !== 'video' && !sourceWebOpen,
    isAudioPlayingForThisBook,
    pdfOriginalOpen,
    turnPdfPage,
    nextPageOrChapter,
    prevPageOrChapter,
    onUpdateSettings,
  });
  const resolvedTranslationColor = resolveTranslationTextColor(settings.translationTextColor, settings.theme);
  const readerSurfaceStyle = useMemo(
    () => (resolvedTranslationColor ? { '--plip-translation-color': resolvedTranslationColor } as React.CSSProperties : undefined),
    [resolvedTranslationColor],
  );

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

  return (
    <div
      ref={readerSurfaceRef}
      style={readerSurfaceStyle}
      className="plip-paper-surface relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-paper)] text-[var(--plip-ink)] transition-colors duration-200"
      onTouchStart={handleSurfaceTouchStart}
      onTouchMove={handleSurfaceTouchMove}
      onTouchEnd={commitEdgeBrightnessDrag}
      onTouchCancel={commitEdgeBrightnessDrag}
      onClickCapture={handleSurfaceClickCapture}
      onClick={() => {
        if (editingAnnotation) setEditingAnnotation(null);
        if (activeFootnote) setActiveFootnote(null);
      }}
    >
      {edgeBrightnessHud !== null && (
        <div
          role="status"
          className="pointer-events-none fixed top-[calc(max(14px,env(safe-area-inset-top,0px))+20px)] left-1/2 z-[62] flex -translate-x-1/2 items-center gap-2 rounded-full bg-[var(--plip-popover-bg)]/92 px-3.5 py-1.5 text-xs font-medium text-[var(--plip-popover-text)] shadow-xl backdrop-blur-md"
        >
          <Sun className="size-3.5 shrink-0 text-amber-400" aria-hidden="true" />
          <div className="h-1 w-20 overflow-hidden rounded-full bg-white/25">
            <div className="h-full rounded-full bg-white" style={{ width: `${Math.round(edgeBrightnessHud * 100)}%` }} />
          </div>
          <span className="tabular-nums">{Math.round(edgeBrightnessHud * 100)}%</span>
        </div>
      )}
      {/* Software Brightness Dimming & Warm Eye-Care Filter */}
      {brightnessOpacity > 0.01 && (
        <div
          className="pointer-events-none fixed inset-0 z-[55] bg-black transition-opacity duration-200"
          style={{ opacity: brightnessOpacity }}
        />
      )}
      {settings.warmFilter && (
        <div
          className="pointer-events-none fixed inset-0 z-[54]"
          style={{ backgroundColor: 'rgba(255, 168, 56, 0.14)', mixBlendMode: 'multiply' }}
        />
      )}

      <ReaderTopBar
        headerRef={readerHeaderRef}
        pdfToggleRef={pdfToggleRef}
        headerSubtitleInputRef={headerSubtitleInputRef}
        showHud={showHud}
        sourceWebOpen={sourceWebOpen}
        macOverlayTitlebar={macOverlayTitlebar}
        fullHeightComic={fullHeightComic}
        isDuoRightRail={foldable.isDuoRightRail}
        bookTitle={book.title}
        bookFormat={book.format}
        readingSeconds={book.readingSeconds}
        currentChapterTitle={currentChapter?.title}
        pdfOriginalOpen={pdfOriginalOpen}
        openingPdfOriginal={openingPdfOriginal}
        canTranslateBook={canTranslateBook}
        hasOriginalPdfText={hasOriginalPdfText}
        translationActive={translation.visible || activePanel === 'translation'}
        hasMediaSubtitles={Boolean(media && mediaEnabled)}
        onShowHud={handleShowHud}
        onBack={returnToBookshelf}
        onTogglePdfOriginal={handleTogglePdfOriginal}
        onToggleTranslationPanel={handleToggleTranslationPanel}
        onSubtitleFilePicked={handleSubtitleFilePicked}
      />

      {book.sourceUrl && (
        <ReaderWebUrlBar
          sourceUrl={book.sourceUrl}
          liveNavState={webNavState}
          mode={webMode}
          visible={showHud}
          canPersist={!isEphemeralBookId(book.id)}
          pickerActive={webPickerActive}
          desktopMode={webDesktopMode}
          onModeChange={handleWebModeChange}
          onNavigateUrl={handleWebNavigateUrl}
          onParseCurrentPage={handleWebParseCurrentPage}
          onSaveAsNewBook={onSaveSourceAsNewBook}
          onAppendChapter={onAppendSourceChapter}
          onTogglePicker={handleWebTogglePicker}
          onToggleDesktopMode={handleWebToggleDesktopMode}
        />
      )}

      {sourceWebOpen && book.sourceUrl && (
        <ReaderOriginalWebSurface
          sourceUrl={book.sourceUrl}
          revision={webReloadRevision}
          suspended={webSurfaceSuspended}
          leftInsetPx={webSurfaceLeftInsetPx}
          rightInsetPx={webSurfaceRightInsetPx}
          desktopMode={webDesktopMode}
          onNavStateChange={setWebNavState}
        />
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
            tapAnywhereNext={Boolean(settings.tapAnywhereNext)}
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
        <VideoReadingSurface
          controller={media}
          bookTitle={book.title}
          mediaPluginId={book.mediaPluginId}
          sourceUrl={book.sourceUrl}
          onToggleControls={handleToggleHud}
          controlsVisible={showHud || activePanel !== 'none'}
          collapsed={false}
          onPlaybackStart={onVideoPlaybackStart}
          bookId={book.id}
          onDownloaded={handleVideoDownloaded}
          onUpdateBook={onUpdateBook}
          onPickSubtitleFile={handlePickSubtitleFile}
          addingSubtitle={headerSubtitleParsing}
          contentRef={readerContentRef}
          onContentMouseUp={handleReaderMouseUp}
          fontSize={settings.fontSize}
          fontClass={fontClass}
          lineHeight={settings.lineHeight}
          macOverlayTitlebar={macOverlayTitlebar}
          ttsActiveCue={videoTtsActiveCue}
          audioNarrationPlaying={isAudioPlayingForThisBook}
          searchJumpTick={searchJumpTick}
          renderCue={renderVideoCue}
        />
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
          onWindowMounted={syncSearchHighlights}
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
        showHud={showHud}
        onToggleAudioPlay={onToggleAudioPlay}
        autoScrollActive={autoScrollActive}
        autoScrollPaused={autoScrollPaused}
        autoScrollSpeed={autoScrollSpeed}
        bottomPopoverPosition={bottomPopoverPosition}
        onToggleAutoScrollPaused={handleToggleAutoScrollPaused}
        onSelectAutoScrollSpeed={setAutoScrollSpeed}
        onStopAutoScroll={handleStopAutoScroll}
      />

      </div>

      <ReaderGlobalPills
        showSearchBar={Boolean(searchBarOpen && searchQuery.trim() && activePanel !== 'search')}
        searchQuery={searchQuery}
        searchHitCount={searchHits.length}
        activeSearchHitIndex={activeSearchHitIndex}
        showHud={showHud}
        macOverlayTitlebar={macOverlayTitlebar}
        onRefocusSearchHit={handleRefocusSearchHit}
        onStepSearchHit={stepSearchHit}
        onExpandSearchList={handleExpandSearchList}
        onDismissSearch={dismissSearch}
        undoJumpTarget={undoJumpTarget}
        undoJumpBottom={undoJumpBottom}
        onRestoreUndoJump={handleRestoreUndoJump}
        onDismissUndoJump={handleDismissUndoJump}
      />

      <ReaderDesktopDock
        buttons={dockButtons}
        visible={showHud || activePanel !== 'none'}
      />

      <ReaderBottomHud
        desktopBottomHudRef={desktopBottomHudRef}
        mobileBottomHudRef={mobileBottomHudRef}
        desktopChapterScrubbingRef={desktopChapterScrubbingRef}
        mobileChapterScrubbingRef={mobileChapterScrubbing}
        showHud={showHud}
        showBottomHud={showBottomHud}
        hasMiniPlayer={hasMiniPlayer}
        fullHeightComic={fullHeightComic}
        isDuoRightRail={foldable.isDuoRightRail}
        pdfOriginalOpen={pdfOriginalOpen}
        isPageNavigation={isPageNavigation}
        navIndex={navIndex}
        navCount={navCount}
        navPreview={navPreview}
        pageLabel={pageLabel}
        atNavStart={atNavStart}
        atNavEnd={atNavEnd}
        scrubPreviewChapter={scrubPreviewChapter}
        toc={book.toc}
        totalChapters={allChapters.length}
        mobileActions={mobileToolActions}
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
          onSpeakHere={handleSelectionSpeakHere}
          onDelete={editingAnnotation ? handleSelectionDelete : undefined}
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
        pdfOriginalOpen={pdfOriginalOpen}
        comicDirection={comicOptions?.direction}
        translation={activePanel === 'translation' ? translation : undefined}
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
