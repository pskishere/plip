import { FloatingPlayerSlot } from '../audiobook/FloatingPlayerContext';
import { MotionPresence, PopoverPresence, useMotionClosing } from '../common/MotionPresence';
import { translate, useLocale } from '../../lib/i18n';
import { chapterTitle } from '../../lib/utils/chapterTitles.ts';
import { COMIC_FORMATS, IMAGE_SPREAD_FORMATS } from '../../lib/parsers/bookFormats';
import { Drawer, DrawerCloseButton } from '../common/Drawer';
import React, { lazy, startTransition, Suspense, useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AutoPageTurn,
  Award,
  Bookmark as BookmarkIcon,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Download,
  Headphones,
  Highlighter,
  Keyboard,
  List,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Moon,
  Pause,
  Play,
  RotateCcw,
  ScrollText,
  Search,
  Sparkles,
  Sun,
  Type,
  X,
} from '../icons/IconfontIcons';
import type {
  AiChatMessage,
  AiSettings,
  Annotation,
  BookBlock,
  BookMeta,
  BookMetaUpdate,
  Bookmark,
  ChapterData,
  HighlightColor,
  HighlightStyle,
  InlineFootnote,
  ReaderDestination,
  ReaderSettings,
  ReadingMode,
} from '../../types/book';
import { resolveTranslationTextColor } from '../../types/book';
import {
  deleteAnnotation,
  deleteBookmark,
  formatNotesAsMarkdown,
  getAllChaptersForBook,
  getBookChapter,
  saveAiChat,
  saveAnnotation,
  saveBookmark,
} from '../../lib/storage/db';
import { hasMacOverlayTitlebar, isAndroidRuntime, isIosRuntime, isTauriApp, saveNativePngDataUrl, saveNativeTextFile, setIosReaderSelection } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { saveComicArchivePage } from '../../lib/native/comicArchive';
import { isIosDevice } from '../../lib/iosKeyboard';
import { readSafeAreaInsets, useFoldableViewport } from '../../lib/foldable';
import {
  extractSelectionFromReader,
  getFirstVisibleReaderTextOffset,
  getReaderSelectionBlocks,
  getReaderTextBlock,
  getReaderTextRange,
  getTextOffsetInsideBlock,
  snapOffsetsToSentence,
  type SelectionExtraction,
} from '../../lib/text/annotatedText';
import { downloadTextFile, formatDuration, uid } from '../../lib/utils';
import { formatClock } from '../../lib/utils/clock.ts';
import { convertZhText } from '../../lib/text/zhConvert';
import { stripSpeakerMarker } from '../../lib/text/cueGroups';
import { BlockRenderer, ReaderImage, TranslatedParagraph, type BlockFormatting, type ReaderBlockLabels } from './BlockRenderer';
import { beginPaperDrag, beginPaperSlide, beginPaperTurn, bouncePaperBoundary, cancelPaperSlide, finishPaperTurn, type PaperDragController } from './paperTurn';
import { ImagePageSpread, type ImagePage } from './ImagePageSpread';
import { ComicReadingSurface } from './ComicReadingSurface';
import { VideoReadingSurface } from './VideoReadingSurface';
import { useBookTranslation } from '../../hooks/useBookTranslation';
import { useComicReading, type ComicPosition } from '../../hooks/useComicReading';
import { useMediaPlayback } from '../../hooks/useMediaPlayback';
import { MEDIA_FORMATS } from '../../lib/parsers/bookFormats';
import { fetchYoutubeCues, fetchYoutubeInfo, pickYoutubeCaptionTrack } from '../../lib/native/youtube';
import { isIosReaderBackEdge } from '../../hooks/useIosBackGesture';
import { ReaderTranslationPanel } from './ReaderTranslationPanel';
import { pdfPageForPosition, pdfPositionForPage, startsWithOriginalPdf } from './pdfPageLocations';
import { completedReaderSwipe, readerSwipeDirection } from './readerSwipe';
import { SelectionToolbar } from './SelectionToolbar';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import { ThoughtDrawer } from './ThoughtDrawer';
import { WordLookupDrawer } from './WordLookupDrawer';
import { captureVisiblePdfCanvasDataUrl, imageSrcToJpegDataUrl } from '../../lib/ai/imageCapture';
import {
  buildRangesInBlock,
  clearCustomHighlight,
  setCustomHighlight,
  supportsCustomHighlightApi,
} from '../../lib/text/customHighlight';
import { findSearchRanges, foldSearchText } from '../../lib/text/librarySearch';
import { findTtsSentenceRange } from '../../lib/text/ttsHighlightRange';
import { studyLanguages, suggestStudyLanguage, type StudyLanguage } from '../../lib/text/selectionLanguage';
import {
  AppearancePanel,
  NotesDrawer,
  SearchDrawer,
  ShortcutsDrawer,
  TocDrawer,
} from './ReaderDrawers';
import { AiCompanionDrawer } from './AiCompanionDrawer';
import { loadPdfOriginalView, type prepareOriginalPdf } from './originalPdfPrep';
import {
  AdjacentChapterSection,
  EMPTY_ANNOTATIONS,
  ReaderClock,
  annotationBlockKey,
  firstVisibleNarrationBlock,
  getScrollRatio,
  isReadingSurfaceTap,
  narrationViewport,
  reversePageDirection,
  visibleTextBlocks,
  type ActivePanel,
  type ReaderJump,
} from './readerParts';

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
  onToast: (message: string) => void;
}

function isAtScrollStart(container: HTMLDivElement | null): boolean {
  return !!container && container.scrollTop <= 2;
}

function isAtScrollEnd(container: HTMLDivElement | null): boolean {
  return !!container && container.scrollHeight - container.clientHeight - container.scrollTop <= 2;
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
  onBack,
  onStartListening,
  onSwitchListeningLanguage,
  onToggleAudioPlay,
  onVideoPlaybackStart,
  onUpdateBook,
  onReadingActivity,
  onUpdateSettings,
  onOpenAgentDrawer,
  onToast,
}: ReaderViewProps) {
  const leavingScreen = useMotionClosing();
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
  const { chapterIndex: initialChapterIndex, blockIndex: initialBlockIndex, textOffset: initialTextOffset } = destination ?? {};
  const lastDestination = useRef(destination);
  const [allChapters, setAllChapters] = useState<ChapterData[]>(() => initialData.chapters);
  const [loadedChapters, setLoadedChapters] = useState<Set<number>>(
    () => new Set(initialData.loadedChapterIndices ?? initialData.chapters.map((_, idx) => idx))
  );
  const loadedChaptersRef = useRef<Set<number>>(loadedChapters);
  loadedChaptersRef.current = loadedChapters;
  const chaptersFullyLoadedRef = useRef<boolean>(initialData.chaptersFullyLoaded ?? true);
  // Mirror the ref in state: canTranslateBook is memoised on it, and a ref
  // change alone never re-runs the memo, which left video books (whose
  // totalChars is a stub) without the translation entry point.
  const [chaptersFullyLoaded, setChaptersFullyLoaded] = useState<boolean>(initialData.chaptersFullyLoaded ?? true);
  const chapterLoadsRef = useRef<Map<number, Promise<void>>>(new Map());
  const fullChaptersLoadRef = useRef<Promise<boolean> | null>(null);

  const ensureChapterLoaded = useCallback((idx: number) => {
    if (chaptersFullyLoadedRef.current || idx < 0 || idx >= allChapters.length) return;
    if (loadedChaptersRef.current.has(idx)) return;
    if (chapterLoadsRef.current.has(idx)) return;
    const targetBookId = book.id;
    const task = getBookChapter(targetBookId, idx)
      .then((loaded) => {
        if (!loaded || bookRef.current.id !== targetBookId || chaptersFullyLoadedRef.current) return;
        setAllChapters((prev) => {
          if (idx < 0 || idx >= prev.length || prev[idx] === loaded) return prev;
          const next = prev.slice();
          next[idx] = loaded;
          return next;
        });
        setLoadedChapters((prev) => {
          if (prev.has(idx)) return prev;
          const next = new Set(prev);
          next.add(idx);
          return next;
        });
      })
      .catch(() => {})
      .finally(() => {
        chapterLoadsRef.current.delete(idx);
      });
    chapterLoadsRef.current.set(idx, task);
  }, [allChapters.length, book.id]);

  const ensureAllChaptersLoaded = useCallback(() => {
    if (chaptersFullyLoadedRef.current) return Promise.resolve(true);
    if (fullChaptersLoadRef.current) return fullChaptersLoadRef.current;
    const targetBookId = book.id;
    fullChaptersLoadRef.current = getAllChaptersForBook(targetBookId)
      .then((full) => {
        if (!full.length || bookRef.current.id !== targetBookId) return false;
        chaptersFullyLoadedRef.current = true;
        setChaptersFullyLoaded(true);
        setAllChapters(full);
        setLoadedChapters(new Set(full.map((_, idx) => idx)));
        return true;
      })
      .catch(() => false)
      .finally(() => {
        fullChaptersLoadRef.current = null;
      });
    return fullChaptersLoadRef.current;
  }, [book.id]);
  const [pdfOriginalOpen, setPdfOriginalOpen] = useState(() => startsWithOriginalPdf(book, destination));
  const [openingPdfOriginal, setOpeningPdfOriginal] = useState(false);
  const pendingPdfOpen = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    if (leavingScreen) {
      pendingPdfOpen.current = null;
      setOpeningPdfOriginal(false);
    }
    return () => { pendingPdfOpen.current = null; };
  }, [leavingScreen]);
  const OriginalPdfView = initialData.pdfOriginal?.View ?? PdfOriginalView;
  const resumeOriginalOnOpen = useRef(pdfOriginalOpen);
  const initialPdfProgress = useRef(book.progress);
  const [pdfPageRequest, setPdfPageRequest] = useState<((pageCount: number) => number) | null>(null);
  const [pdfPageInfo, setPdfPageInfo] = useState<{ page: number; count: number } | null>(null);
  const pdfToggleRef = useRef<HTMLButtonElement>(null);
  const lastOriginalPage = useRef<{ page: number; chapterIndex: number; blockIndex: number } | null>(null);
  const [chapterIndex, setChapterIndex] = useState(() =>
    Math.min(
      Math.max(0, initialChapterIndex ?? book.progress.chapterIndex),
      Math.max(0, Math.min(book.totalChapters, allChapters.length) - 1)
    )
  );
  const [annotations, setAnnotations] = useState(initialData.annotations);
  const [bookmarks, setBookmarks] = useState(initialData.bookmarks);
  const [aiMessages, setAiMessages] = useState(initialData.chat);
  const [activePanel, setActivePanel] = useState<ActivePanel>('none');
  const tocTab = activePanel === 'toc' || activePanel === 'bookmarks' || activePanel === 'mindmap' ? activePanel : null;

  const [selectionState, setSelectionState] = useState<(SelectionExtraction & { chapterIndex?: number }) | null>(null);
  const [editingAnnotation, setEditingAnnotation] = useState<{
    annotation: Annotation;
    rect: DOMRect;
  } | null>(null);
  const [thoughtDrawerAnnoId, setThoughtDrawerAnnoId] = useState<string | null>(null);
  const [thoughtDraft, setThoughtDraft] = useState<Annotation | null>(null);
  const markingSelection = useRef(false);
  const [lookup, setLookup] = useState<{ text: string; sourceLanguage: StudyLanguage; annotation: Annotation | null } | null>(null);
  const [activeFootnote, setActiveFootnote] = useState<{
    note: InlineFootnote;
    rect: DOMRect;
  } | null>(null);
  const [previewImage, setPreviewImage] = useState<{ src: string; caption?: string } | null>(null);
  const openImagePreview = useCallback((src: string, caption?: string) => {
    setPreviewImage({ src, caption });
  }, []);
  const [preferredStyle, setPreferredStyle] = useState<HighlightStyle>('wavy');
  const [preferredColor, setPreferredColor] = useState<HighlightColor>('blue');
  const [searchQuery, setSearchQuery] = useState(() => destination?.searchQuery ?? '');
  const [flashingBlock, setFlashingBlock] = useState<number | null>(null);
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
  const [undoJumpTarget, setUndoJumpTarget] = useState<
    { chapterIndex: number; chapterTitle: string } | { comicPage: ComicPosition } | null
  >(null);

  // Pull-down to Bookmark gesture indicator
  const [pullDownPx, setPullDownPx] = useState(0);

  const [pageTurn, setPageTurn] = useState<{
    dir: 'next' | 'prev';
    seq: number;
    chapterIndex: number;
    targetPage?: number;
    targetComicPage?: number;
  } | null>(null);
  const pageTurnSequence = useRef(0);

  // Auto-Read (自动阅读)
  const [autoScrollActive, setAutoScrollActive] = useState(false);
  const [autoScrollPaused, setAutoScrollPaused] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState(2);

  // Paginated (paged/dual) state
  const [pageIndex, setPageIndex] = useState(() =>
    initialChapterIndex === undefined && initialBlockIndex === undefined ? book.progress.pageIndex ?? 0 : 0
  );
  const [totalPages, setTotalPages] = useState(1);
  const [viewportMetrics, setViewportMetrics] = useState({ width: 900, height: 640 });
  const [isViewportResizing, setIsViewportResizing] = useState(false);
  const resizeTimerRef = useRef<number | null>(null);
  const pageRatioRef = useRef(0);
  const prevTotalPagesRef = useRef(1);
  const pendingOpenLastPageRef = useRef(false);
  const pendingJumpRef = useRef<ReaderJump | null>(
    initialBlockIndex === undefined ? null : {
      blockIndex: initialBlockIndex, textOffset: initialTextOffset, translationLanguage: destination?.translationLanguage,
    }
  );
  const pendingTranslatedJump = useRef<(ReaderJump & { chapterIndex: number }) | null>(
    destination?.translationLanguage && initialBlockIndex !== undefined
      ? {
          chapterIndex, blockIndex: initialBlockIndex, textOffset: initialTextOffset,
          translationLanguage: destination.translationLanguage,
        }
      : null,
  );
  const pendingPositionRef = useRef<{
    scrollRatio: number;
    pageIndex?: number;
  } | null>(
    initialChapterIndex === undefined && initialBlockIndex === undefined
      ? { scrollRatio: book.progress.scrollRatio ?? 0, pageIndex: book.progress.pageIndex }
      : null
  );

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const comicViewportRef = useRef<HTMLDivElement>(null);
  const readerHeaderRef = useRef<HTMLElement>(null);
  const readerSurfaceRef = useRef<HTMLDivElement>(null);
  const previousChapterBoundaryRef = useRef<HTMLSpanElement>(null);
  const nextChapterBoundaryRef = useRef<HTMLSpanElement>(null);
  const [scrollPreview, setScrollPreview] = useState<{ chapter: number; previous: boolean; next: boolean } | null>(null);
  const prevChapterElRef = useRef<HTMLElement>(null);
  const nextChapterElRef = useRef<HTMLElement>(null);
  const scrollAnchorRef = useRef<{ chapterIndex: number; offsetFromViewportTop: number } | null>(null);
  const lastActiveChapterTopRef = useRef<{ chapterIndex: number; offsetTop: number } | null>(null);
  const promotingChapterRef = useRef<number | null>(null);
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
  const touchStartRef = useRef<{
    x: number;
    y: number;
    id: number;
    time: number;
    direction?: 'next' | 'prev';
    paper?: PaperDragController;
  } | null>(null);
  const pointerDragRef = useRef<{
    x: number;
    y: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    id: number;
    time: number;
    sheetWidth: number;
    axis?: 'horizontal' | 'vertical';
    direction?: 'next' | 'prev';
    paper?: PaperDragController;
    cleanup?: () => void;
  } | null>(null);
  const swipeClickUntil = useRef(0);
  const audioFollowActiveRef = useRef(true);
  const lastAutoFollowScrollAtRef = useRef(0);
  const activeTtsRangeRef = useRef<Range | null>(null);
  const lastFollowedAudioPageRef = useRef<number | null>(null);
  const prevAudioChapterRef = useRef<number | null>(null);
  const prevAudioPlayingRef = useRef(false);
  const pendingScrollSaveRef = useRef<{ timer: number; save: () => void } | null>(null);
  const scrollWheelRef = useRef({ lastAt: 0, direction: 0, delta: 0, turned: false });
  const pagedWheelRef = useRef({
    lastAt: 0,
    delta: 0,
    turnedDirection: 0,
    rawX: 0,
    signedDelta: 0,
    peakVelocity: 0,
    lastStepAbs: 0,
    lastSignedStep: 0,
    decelCount: 0,
    clientY: 0,
    dir: 'next' as 'next' | 'prev',
    paper: undefined as PaperDragController | undefined,
    idleTimer: 0,
  });
  const pullWheelAccumRef = useRef<number>(0);
  const pullResetTimerRef = useRef<number | null>(null);
  const bookRef = useRef(book);
  bookRef.current = book;

  const isDark = settings.theme === 'dark';
  const inTauri = isTauriApp();
  const macOverlayTitlebar = hasMacOverlayTitlebar();
  const isPaginatedMode = settings.readingMode === 'dual' || settings.readingMode === 'paged';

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

  const finishScrollSave = useCallback((save = false) => {
    const pending = pendingScrollSaveRef.current;
    if (!pending) return;
    pendingScrollSaveRef.current = null;
    window.clearTimeout(pending.timer);
    if (save) pending.save();
  }, []);

  useEffect(() => () => finishScrollSave(true), [finishScrollSave]);

  const returnToBookshelf = useCallback(() => {
    if (pendingPdfOpen.current) {
      pendingPdfOpen.current = null;
      setOpeningPdfOriginal(false);
    }
    finishScrollSave(true);
    onBack();
  }, [finishScrollSave, onBack]);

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
    onUpdateBook(currentBook.id, {
      finished: true,
      lastReadAt: Date.now(),
      progress: { percent: 100 },
    });
  }, [finishScrollSave, onUpdateBook]);

  const currentChapter: ChapterData | undefined = allChapters[chapterIndex];
  const isCurrentChapterLoaded = chaptersFullyLoadedRef.current || loadedChapters.has(chapterIndex);
  const showScrollPreview = !isPaginatedMode && scrollPreview?.chapter === chapterIndex;
  const prevScrollChapter = showScrollPreview && scrollPreview.previous && chapterIndex > 0 && (chaptersFullyLoadedRef.current || loadedChapters.has(chapterIndex - 1))
    ? allChapters[chapterIndex - 1]
    : undefined;
  const nextScrollChapter = showScrollPreview && scrollPreview.next && chapterIndex < allChapters.length - 1 && (chaptersFullyLoadedRef.current || loadedChapters.has(chapterIndex + 1))
    ? allChapters[chapterIndex + 1]
    : undefined;
  const prevScrollChapterReady = Boolean(prevScrollChapter);

  // Keep the current chapter on the initial render path. Prefetch paged chapter turns afterward.
  useEffect(() => {
    if (comicEnabled || chaptersFullyLoadedRef.current) return;
    ensureChapterLoaded(chapterIndex);
    if (!isPaginatedMode) return;
    const timer = window.setTimeout(() => {
      if (chapterIndex + 1 < allChapters.length) ensureChapterLoaded(chapterIndex + 1);
      if (chapterIndex - 1 >= 0) ensureChapterLoaded(chapterIndex - 1);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [allChapters.length, chapterIndex, comicEnabled, ensureChapterLoaded, isPaginatedMode]);

  useEffect(() => {
    if (isPaginatedMode || pdfOriginalOpen || !isCurrentChapterLoaded) return;
    const viewport = scrollContainerRef.current;
    const previous = previousChapterBoundaryRef.current;
    const next = nextChapterBoundaryRef.current;
    if (!viewport || (!previous && !next)) return;
    const observer = new IntersectionObserver((entries) => {
      const showPrevious = previous && entries.some(entry => entry.isIntersecting && entry.target === previous);
      const showNext = next && entries.some(entry => entry.isIntersecting && entry.target === next);
      if (!showPrevious && !showNext) return;
      if (showPrevious) {
        observer.unobserve(previous);
        ensureChapterLoaded(chapterIndex - 1);
      }
      if (showNext) {
        observer.unobserve(next);
        ensureChapterLoaded(chapterIndex + 1);
      }
      startTransition(() => {
        setScrollPreview(current => ({
          chapter: chapterIndex,
          previous: Boolean(showPrevious || (current?.chapter === chapterIndex && current.previous)),
          next: Boolean(showNext || (current?.chapter === chapterIndex && current.next)),
        }));
      });
    }, { root: viewport, rootMargin: `${Math.max(640, viewport.clientHeight * 2)}px 0px` });
    if (previous) observer.observe(previous);
    if (next) observer.observe(next);
    return () => observer.disconnect();
  }, [allChapters.length, chapterIndex, ensureChapterLoaded, isCurrentChapterLoaded, isPaginatedMode, pdfOriginalOpen]);

  // Lazily hydrate all chapters only when a full-book feature (Search, MindMap, AI Companion) is opened.
  useEffect(() => {
    if (comicEnabled || chaptersFullyLoadedRef.current) return;
    if (activePanel === 'search' || activePanel === 'mindmap' || activePanel === 'ai') {
      ensureAllChaptersLoaded();
    }
  }, [activePanel, comicEnabled, ensureAllChaptersLoaded]);
  const [translationViewport, setTranslationViewport] = useState<{ chapterId: string; indices: number[] } | null>(null);
  const [inlineTranslation, setInlineTranslation] = useState<{ chapterId: string; paragraphs: Record<number, string> } | null>(null);
  const inlineParagraphs = inlineTranslation?.chapterId === currentChapter?.id ? inlineTranslation?.paragraphs : undefined;
  const lastTranslationChapter = useRef<string | undefined>(undefined);
  const translationAnchor = useRef<{ chapterId: string; blockIndex: number; offset: number; textOffset?: number } | null>(null);
  const usesImageSpreads = comicEnabled || IMAGE_SPREAD_FORMATS.has(book.format);
  const hasOriginalPdfText = useMemo(() => pdfOriginalOpen && allChapters.some(chapter =>
    chapter.blocks.some((block, index) => 'text' in block &&
      (index > 0 || block.type !== 'heading' || block.text !== chapter.title)) ||
    chapter.blocks.every(block => block.type !== 'image'),
  ), [pdfOriginalOpen, allChapters]);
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
    // Video books carry their own transcript, so the translation is useful
    // right away without turning it on first.
    MEDIA_FORMATS.has(book.format));
  const imagePages = useMemo(() => {
    if (comicEnabled || !isPaginatedMode || !usesImageSpreads || !currentChapter) return null;
    const pages: ImagePage[] = [];
    for (const [blockIndex, block] of currentChapter.blocks.entries()) {
      if (blockIndex === 0 && block.type === 'heading' && block.text === currentChapter.title) continue;
      if (block.type !== 'image') return null;
      pages.push({ blockIndex, image: block });
    }
    return pages.length > 0 ? pages : null;
  }, [comicEnabled, isPaginatedMode, usesImageSpreads, currentChapter]);

  const chapterAnnotationsByBlock = useMemo(() => {
    const map = new Map<string | number, Annotation[]>();
    for (const a of annotations) {
      if (a.chapterIndex !== chapterIndex) continue;
      const key = annotationBlockKey(a.blockIndex, a.translationLanguage);
      const list = map.get(key) ?? [];
      list.push(a);
      map.set(key, list);
    }
    return map;
  }, [annotations, chapterIndex]);
  const originalPdfAnnotations = useMemo(() => pdfOriginalOpen
    ? annotations.filter(annotation => !annotation.translationLanguage)
    : EMPTY_ANNOTATIONS, [annotations, pdfOriginalOpen]);

  const thoughtDrawerAnno = useMemo(
    () => thoughtDraft ?? annotations.find((a) => a.id === thoughtDrawerAnnoId) ?? null,
    [annotations, thoughtDrawerAnnoId, thoughtDraft]
  );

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
      const saved = bookRef.current.progress;
      onUpdateBook(bookRef.current.id, {
        lastReadAt: Date.now(),
        ...(percent >= 99 ? { finished: true } : {}),
        progress: {
          chapterIndex: chIdx,
          blockIndex: blockIndex ?? (saved.chapterIndex === chIdx ? saved.blockIndex : 0),
          scrollRatio: ratioInChapter,
          pageIndex: savedPageIndex ?? null,
          percent,
        },
      });
    },
    [computeOverallPercent, onUpdateBook]
  );

  // Track active reading seconds
  useEffect(() => {
    if (isAudioPlayingForThisBook) return;
    const bookId = book.id;
    let since = document.visibilityState === 'visible' ? performance.now() : null;
    let remainder = 0;
    const record = () => {
      if (since === null) return;
      const now = performance.now();
      // Mobile browsers can delay timers while the OS suspends the process.
      const elapsed = Math.min(now - since, 15000) + remainder;
      since = now;
      const seconds = Math.floor(elapsed / 1000);
      remainder = elapsed % 1000;
      if (!seconds) return;
      onReadingActivity(seconds);
      onUpdateBook(bookId, {
        readingSecondsDelta: seconds,
        lastReadAt: Date.now(),
      });
    };
    const pause = () => {
      record();
      since = null;
    };
    const updateVisibility = () => {
      if (document.visibilityState === 'hidden') pause();
      else since ??= performance.now();
    };
    const interval = window.setInterval(record, 15000);
    document.addEventListener('visibilitychange', updateVisibility);
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', updateVisibility);
    return () => {
      pause();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', updateVisibility);
      window.removeEventListener('pagehide', pause);
      window.removeEventListener('pageshow', updateVisibility);
    };
  }, [book.id, onUpdateBook, onReadingActivity, isAudioPlayingForThisBook]);

  const isTwoColumnSpread = settings.readingMode === 'dual' && (
    viewportMetrics.width >= 760 || (foldable.isDualHorizontal && viewportMetrics.width >= 560)
  );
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
  // Video PiP collapse + header subtitle picker state (desktop reading-page top bar).
  const [videoCollapsed, setVideoCollapsed] = useState(false);
  const [headerSubtitleParsing, setHeaderSubtitleParsing] = useState(false);
  const headerSubtitleInputRef = useRef<HTMLInputElement | null>(null);

  // Download the video and wait until it is really there. The download runs
  // in the background and reports through an event, so the caller has to
  // listen for it instead of waiting for the command to return.
  const downloadForTranscription = useCallback(async (bookId: string, videoId: string) => {
    const { downloadYoutubeVideo, onYoutubeDownloadProgress } =
      await import('../../lib/native/youtube');
    let lastPercent = -1;
    const finished = new Promise<void>((resolve, reject) => {
      const unsubscribe = onYoutubeDownloadProgress((progress) => {
        if (progress.bookId !== bookId) return;
        if (progress.phase === 'done') {
          unsubscribe();
          resolve();
        } else if (progress.phase === 'error') {
          unsubscribe();
          reject(new Error(progress.message));
        } else if (progress.phase === 'downloading') {
          // The video is hundreds of megabytes, so the reader has to show
          // that something is happening.
          const percent = Math.floor(progress.percent);
          if (percent >= lastPercent + 10) {
            lastPercent = percent;
            onToast(translate('正在下载视频以便本地转写…（{percent}%）', { percent }));
          }
        }
      });
    });
    await downloadYoutubeVideo(videoId, bookId);
    await finished;
    onUpdateBook(bookId, { downloadedVideo: true });
  }, [onToast, onUpdateBook]);

  // Turn a list of cues into the book's chapters and persist them.
  const persistCueChapters = useCallback(async (cues: { start: number; end: number; text: string }[]) => {
    const { cueSections } = await import('../../lib/parsers/subtitleParser');
    const { saveMediaSubtitleChapters } = await import('../../lib/storage/db');
    const sections = cueSections(cues);
    const chapters: ChapterData[] = sections.map((section, index) => {
      const blocks: BookBlock[] = section.cues.map((cue) => ({
        type: 'paragraph',
        text: cue.text,
        cueStart: Math.round(cue.start * 1000) / 1000,
        cueEnd: Math.round(cue.end * 1000) / 1000,
      }));
      const charCount = blocks.reduce((sum, block) => sum + ('text' in block ? block.text.length : 0), 0);
      return {
        id: `${book.id}:${index}`,
        bookId: book.id,
        index,
        title: `${index + 1} · ${formatClock(section.cues[0]!.start)} – ${formatClock(section.cues[section.cues.length - 1]!.end)}`,
        level: 0,
        charCount,
        blocks,
      };
    });
    await saveMediaSubtitleChapters(book.id, chapters);
    setAllChapters(chapters);
    // The whole transcript is present now, so the lazy per-chapter loading
    // must not try to fetch the placeholder chapters again.
    setLoadedChapters(new Set(chapters.map((chapter) => chapter.index)));
    chaptersFullyLoadedRef.current = true;
    setChaptersFullyLoaded(true);
    return cues.length;
  }, [book.id]);

  // Recognise the audio of the local copy on the device. This is the
  // fallback for videos that carry no captions on YouTube at all.
  const transcribeLocally = useCallback(async (): Promise<number> => {
    const { isAndroidRuntime, isIosRuntime } = await import('../../lib/native/tauriBridge');
    // Mobile builds ship neither yt-dlp nor ffmpeg; return early so we never
    // waste 163 MB downloading the SenseVoice model only to fail on extraction.
    if (isAndroidRuntime() || isIosRuntime()) {
      return 0;
    }
    const { transcribeMediaLocally, installAsrModel, asrModelReady, onAsrProgress } =
      await import('../../lib/native/localAsr');
    if (!(await asrModelReady())) {
      onToast(translate('正在下载离线识别模型…'));
      await installAsrModel();
    }
    // The recogniser works on the local copy, so the video has to be there.
    if (!book.downloadedVideo) {
      if (!book.youtubeVideoId) return 0;
      onToast(translate('正在下载视频以便本地转写…'));
      await downloadForTranscription(book.id, book.youtubeVideoId);
    }
    // The recognition takes a while on a long video, so the reader shows
    // what it is doing instead of freezing.
    let lastStage = '';
    const unsubscribe = onAsrProgress((progress) => {
      if (progress.bookId !== book.id) return;
      // Only the stage changes are worth a toast; the per-chunk progress
      // would drown the screen.
      if (progress.stage === lastStage) return;
      lastStage = progress.stage;
      onToast(progress.message);
    });
    try {
      const cues = await transcribeMediaLocally(book.id);
      if (cues.length === 0) return 0;
      return persistCueChapters(cues);
    } finally {
      unsubscribe();
    }
  }, [book.id, book.downloadedVideo, book.youtubeVideoId, downloadForTranscription, onToast, persistCueChapters]);

  // Rebuild the transcript of a video book from YouTube's captions and
  // persist the new chapters. Shared by the legacy placeholder refetch and
  // the post-download subtitle refresh.
  //
  // When YouTube has no captions at all, the local speech recogniser takes
  // over: the audio of the downloaded copy is recognised on the device, so
  // the reader gets a transcript without the user lifting a finger.
  const refetchYoutubeSubtitles = useCallback(async (videoId: string): Promise<number> => {
    try {
      const info = await fetchYoutubeInfo(videoId);
      const track = pickYoutubeCaptionTrack(info.captionTracks);
      const cues = track ? await fetchYoutubeCues(track) : [];
      if (cues.length > 0) return persistCueChapters(cues);
    } catch (error) {
      // A video YouTube cannot even describe may still have a local copy
      // whose audio can be recognised.
      console.warn('the YouTube captions could not be read', error);
    }
    return transcribeLocally();
  }, [book.id, persistCueChapters, transcribeLocally]);

  // Legacy YouTube books imported before the caption fallback chain existed hold a
  // single placeholder block ("该视频暂无字幕文本，可直接播放。"). When such a book is
  // opened in the desktop app, silently refetch captions once and hot-swap chapters.
  //
  // The attempt is remembered per book: a failed attempt must not start over
  // on every render, or the reader would download the video again and again.
  const subtitleRefetchAttempted = useRef<string | null>(null);
  useEffect(() => {
    if (!inTauri || isIosRuntime() || isAndroidRuntime()) return;
    if (subtitleRefetchAttempted.current === book.id) return;
    if (book.format !== 'video' || !book.youtubeVideoId) return;
    if (allChapters.length !== 1 || allChapters[0]!.blocks.length !== 1) return;
    const only = allChapters[0]!.blocks[0]!;
    const isPlaceholder =
      (only.type === 'paragraph' && Boolean(only.isPlaceholder))
      || ('text' in only && only.text === translate('该视频暂无字幕文本，可直接播放。'));
    if (!isPlaceholder) return;
    subtitleRefetchAttempted.current = book.id;
    void (async () => {
      try {
        const count = await refetchYoutubeSubtitles(book.youtubeVideoId!);
        if (count === 0) {
          onToast(translate('该视频暂无字幕文本，可直接播放。'));
          return;
        }
        onToast(translate('字幕已更新：{count} 句', { count }));
      } catch (error) {
        console.warn('legacy YouTube subtitle refetch failed', error);
        onToast(translate('该视频暂无字幕文本，可直接播放。'));
      }
    })();
  }, [book.id, book.youtubeVideoId, onToast, refetchYoutubeSubtitles]);
  const handleAddSubtitleFile = useCallback(async (file: File) => {
    const { parseSubtitleFile, cueSections } = await import('../../lib/parsers/subtitleParser');
    const { saveMediaSubtitleChapters } = await import('../../lib/storage/db');
    const content = await file.text();
    const cues = parseSubtitleFile(file.name, content);
    if (!cues.length) throw new Error(translate('未能从该文件解析出字幕。'));
    const sections = cueSections(cues);
    const chapters: ChapterData[] = sections.map((section, index) => {
      const blocks: BookBlock[] = section.cues.map((cue) => ({
        type: 'paragraph',
        text: cue.text,
        cueStart: Math.round(cue.start * 1000) / 1000,
        cueEnd: Math.round(cue.end * 1000) / 1000,
      }));
      const charCount = blocks.reduce((sum, block) => sum + ('text' in block ? block.text.length : 0), 0);
      return {
        id: `${book.id}:${index}`,
        bookId: book.id,
        index,
        title: `${index + 1} · ${formatClock(section.cues[0]!.start)} – ${formatClock(section.cues[section.cues.length - 1]!.end)}`,
        level: 0,
        charCount,
        blocks,
      };
    });
    await saveMediaSubtitleChapters(book.id, chapters);
    setAllChapters(chapters);
    onToast(translate('字幕已添加：{count} 句', { count: cues.length }));
  }, [book.id, onToast]);  const handleHeaderSubtitlePicked = useCallback(async (file: File | undefined) => {
    if (!file) return;
    setHeaderSubtitleParsing(true);
    try {
      await handleAddSubtitleFile(file);
    } catch (error) {
      onToast(localizeNativeError(error));
    } finally {
      setHeaderSubtitleParsing(false);
    }
  }, [handleAddSubtitleFile, onToast]);

  const getComicPosition = comic?.getPosition;
  const rememberComicJump = useCallback((previous: ComicPosition | undefined) => {
    if (previous && previous !== getComicPosition?.()) setUndoJumpTarget({ comicPage: previous });
  }, [getComicPosition]);
  const moveComicPage = comic?.movePage;
  const turnsAsSpread = isTwoColumnSpread && (!comic || comic.firstPageIndex !== comic.lastPageIndex);
  const comicRtl = comicOptions?.direction === 'rtl' && isPaginatedMode;
  const pageDirection = useCallback((direction: 'next' | 'prev') =>
    comicRtl ? reversePageDirection(direction) : direction, [comicRtl]);
  const isPageBoundary = (direction: 'next' | 'prev') => {
    const logical = pageDirection(direction);
    if (comic) return logical === 'next' ? comic.lastPageIndex >= comic.pageCount - 1 : comic.firstPageIndex === 0;
    return direction === 'next'
      ? chapterIndex >= allChapters.length - 1 && pageIndex >= totalPages - 1
      : chapterIndex === 0 && pageIndex === 0;
  };
  const pageColumnGap = isTwoColumnSpread
    ? Math.round(Math.max(
      36,
      Math.min(64, viewportMetrics.width * 0.05),
      foldable.isDualHorizontal && foldable.hingeGapPx > 0 ? foldable.hingeGapPx + 32 : 0
    ))
    : 32;
  const pageStepPx = viewportMetrics.width + pageColumnGap;
  const pagesPerSpread = isTwoColumnSpread ? 2 : 1;
  const animatePageTrack = false;
  const currentPageTurn = !isViewportResizing && pageTurn && (comic
    ? pageTurn.targetComicPage === comic.firstPageIndex
    : pageTurn.chapterIndex === chapterIndex && (pageTurn.targetPage === undefined || pageTurn.targetPage === pageIndex))
    ? pageTurn : null;

  const triggerPageTurn = useCallback(
    (dir: 'next' | 'prev', targetPage?: number, targetChapter = chapterIndex, clientY?: number, useDrag = false, targetComicPage?: number) => {
      const host = paperTurnHostRef.current;
      const sheet = pagedSheetRef.current;
      const viewport = pagedViewportRef.current;
      if (!useDrag && host && sheet && viewport && !isViewportResizing &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        if ((settings.pageFlipStyle ?? 'curl') === 'slide') {
          beginPaperSlide(host, sheet, viewport, dir);
        } else {
          beginPaperTurn(host, sheet, viewport, dir, turnsAsSpread, clientY,
            document.documentElement.hasAttribute('data-ios') || window.matchMedia('(pointer: coarse)').matches);
        }
      }
      setPageTurn({ dir, seq: ++pageTurnSequence.current, chapterIndex: targetChapter, targetPage, targetComicPage });
    },
    [chapterIndex, settings.pageFlipStyle, isViewportResizing, turnsAsSpread]
  );

  const cancelAllPageDrags = useCallback(() => {
    touchStartRef.current?.paper?.release(false);
    touchStartRef.current = null;
    pointerDragRef.current?.cleanup?.();
    pointerDragRef.current?.paper?.release(false);
    pointerDragRef.current = null;
    document.documentElement.classList.remove('plip-paper-dragging');
    const wheel = pagedWheelRef.current;
    if (wheel.idleTimer) {
      window.clearTimeout(wheel.idleTimer);
      wheel.idleTimer = 0;
    }
    wheel.paper?.release(false);
    wheel.paper = undefined;
    wheel.rawX = 0;
    wheel.signedDelta = 0;
  }, []);

  const startInteractivePageDrag = useCallback(
    (dir: 'next' | 'prev', clientY: number): PaperDragController | undefined => {
      const host = paperTurnHostRef.current;
      const sheet = pagedSheetRef.current;
      const viewport = pagedViewportRef.current;
      const hasSameChapterPage = dir === 'next' ? pageIndex < totalPages - 1 : pageIndex > 0;
      const hasAdjacentChapter = dir === 'next' ? chapterIndex < allChapters.length - 1 : chapterIndex > 0;
      if (
        !host || !sheet || !viewport || (!comic && !hasSameChapterPage && !hasAdjacentChapter) ||
        imagePages || isViewportResizing ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        return undefined;
      }
      let comicPreview: string[] | undefined;
      if (comic) {
        const step = comic.mode === 'spread' ? 2 : 1;
        const upcoming = comic.firstPageIndex + (pageDirection(dir) === 'next' ? step : -step);
        if (upcoming < 0 || upcoming >= comic.pageCount) return undefined;
        const pages = comic.pages.slice(upcoming, upcoming + step);
        comicPreview = pages.flatMap(page => page?.src ? [page.src] : []);
        if (comicPreview.length !== pages.length) return undefined;
        if (comicRtl) comicPreview.reverse();
      }
      const isCoarse = document.documentElement.hasAttribute('data-ios') ||
        window.matchMedia('(pointer: coarse)').matches;
      const targetAdjacent = dir === 'next' ? allChapters[chapterIndex + 1] : allChapters[chapterIndex - 1];
      const chapterHint = !comic && !hasSameChapterPage && targetAdjacent
        ? {
            label: translate(dir === 'next' ? '下一章' : '上一章'),
            title: targetAdjacent.title,
          }
        : undefined;
      return beginPaperDrag(host, sheet, viewport, dir, {
        style: settings.pageFlipStyle ?? 'curl',
        dual: turnsAsSpread,
        mobile: isCoarse,
        clientY,
        pageStep: !comic && hasSameChapterPage ? pageStepPx : undefined,
        chapterHint,
        comicPreview,
      });
    },
    [allChapters, chapterIndex, comic, comicRtl, isViewportResizing, pageDirection, pageIndex, pageStepPx, imagePages, settings.pageFlipStyle, totalPages, turnsAsSpread]
  );

  useLayoutEffect(() => {
    const host = paperTurnHostRef.current;
    const sheet = pagedSheetRef.current;
    return () => {
      cancelAllPageDrags();
      cancelPaperSlide(sheet);
      host?.replaceChildren();
    };
  }, [cancelAllPageDrags, viewportMetrics, settings, isPaginatedMode]);

  useLayoutEffect(() => {
    const host = paperTurnHostRef.current;
    const sheet = pagedSheetRef.current;
    const viewport = pagedViewportRef.current;
    if (!host?.firstElementChild || !sheet || !viewport) return;
    if (!currentPageTurn) {
      cancelPaperSlide(sheet);
      host.replaceChildren();
      return;
    }
    // Image spreads wait until the incoming images have decoded.
    const expected = imagePages ? `${currentChapter?.id}:${pagesPerSpread}:${Math.min(pageIndex, Math.ceil(imagePages.length / pagesPerSpread) - 1)}` : null;
    const comicTarget = currentPageTurn.targetComicPage;
    const comicSelector = comicTarget === undefined ? undefined : `[data-comic-page-start="${comicTarget}"]`;
    const comicCount = comic ? comic.lastPageIndex - comic.firstPageIndex + 1 : 0;
    const play = (allowPending = false) => {
      if (expected && viewport.querySelector<HTMLElement>('[data-image-active-spread]')?.dataset.imageSpread !== expected) return;
      if (comicSelector && !allowPending) {
        const images = viewport.querySelectorAll<HTMLImageElement>(`${comicSelector} img`);
        if (images.length < comicCount || [...images].some(image => !image.complete)) return;
      }
      finishPaperTurn(host, sheet, viewport);
      observer?.disconnect();
    };
    const onLoad = () => play();
    const observer = expected || comicSelector ? new MutationObserver(onLoad) : null;
    observer?.observe(viewport, { subtree: true, childList: Boolean(comicSelector), attributes: true, attributeFilter: ['data-image-active-spread', 'data-comic-page-start'] });
    const timer = comicSelector ? window.setTimeout(() => play(true), 220) : undefined;
    if (comicSelector) {
      viewport.addEventListener('load', onLoad, true);
      viewport.addEventListener('error', onLoad, true);
    }
    play();
    return () => {
      observer?.disconnect();
      window.clearTimeout(timer);
      viewport.removeEventListener('load', onLoad, true);
      viewport.removeEventListener('error', onLoad, true);
    };
  }, [currentPageTurn, currentChapter, pageIndex, pagesPerSpread, imagePages, comic?.firstPageIndex, comic?.lastPageIndex]);

  const pageForBlock = useCallback((blockIndex: number, step: number, textOffset?: number, translationLanguage?: TranslationLanguage) => {
    if (imagePages) {
      return Math.floor(Math.max(0, blockIndex - imagePages[0].blockIndex) / pagesPerSpread);
    }
    const track = pagedTrackRef.current;
    if (track && textOffset !== undefined) {
      const rect = getReaderTextRange(track, blockIndex, textOffset, textOffset + 1, translationLanguage)?.getClientRects()[0];
      if (rect) return Math.floor((rect.left - track.getBoundingClientRect().left) / step);
    }
    const block = getReaderTextBlock(track, blockIndex, translationLanguage) ?? getReaderTextBlock(track, blockIndex);
    return block ? Math.floor(block.offsetLeft / step) : undefined;
  }, [imagePages, pagesPerSpread]);

  const scrollToJump = useCallback(({ blockIndex, textOffset, translationLanguage }: ReaderJump) => {
    const root = readerContentRef.current;
    const block = getReaderTextBlock(root, blockIndex, translationLanguage) ?? getReaderTextBlock(root, blockIndex);
    if (!block) return false;
    const viewport = scrollContainerRef.current;
    const rect = textOffset === undefined ? undefined
      : getReaderTextRange(root, blockIndex, textOffset, textOffset + 1, translationLanguage)?.getClientRects()[0];
    if (!viewport) return false;
    const target = rect ?? block.getBoundingClientRect();
    const inset = Math.max(0, (viewport.clientHeight - target.height) / 2);
    viewport.scrollTop += target.top - viewport.getBoundingClientRect().top - inset;
    return true;
  }, []);

  const goToChapter = useCallback(
    (
      nextIndex: number,
      options?: {
        openLastPage?: boolean; jumpBlock?: number; jumpTextOffset?: number; jumpTranslationLanguage?: TranslationLanguage;
        recordUndo?: boolean; keepPageDrag?: boolean;
      }
    ) => {
      const clamped = Math.max(0, Math.min(allChapters.length - 1, nextIndex));
      setSelectionState(null);
      setEditingAnnotation(null);
      setActiveFootnote(null);
      setPageTurn(null);
      if (comic) {
        const previous = options?.recordUndo ? comic.getPosition() : undefined;
        comic.jumpToChapter(clamped, options?.jumpBlock, options?.openLastPage);
        rememberComicJump(previous);
        return;
      }
      if (options?.recordUndo && clamped !== chapterIndex && currentChapter) {
        setUndoJumpTarget({ chapterIndex, chapterTitle: currentChapter.title });
      }
      pendingPositionRef.current = null;
      pendingOpenLastPageRef.current = Boolean(options?.openLastPage);
      const jump = options?.jumpBlock === undefined
        ? null : { blockIndex: options.jumpBlock, textOffset: options.jumpTextOffset, translationLanguage: options.jumpTranslationLanguage };
      pendingJumpRef.current = jump;
      pendingTranslatedJump.current = jump?.translationLanguage &&
        (clamped !== chapterIndex || !getReaderTextBlock(readerContentRef.current, jump.blockIndex, jump.translationLanguage))
        ? { ...jump, chapterIndex: clamped }
        : null;

      if (clamped === chapterIndex) {
        if (jump) {
          const page = isPaginatedMode ? pageForBlock(jump.blockIndex, pageStepPx, jump.textOffset, jump.translationLanguage) : undefined;
          if (page !== undefined || (!isPaginatedMode && scrollToJump(jump))) {
            if (page !== undefined) {
              const targetPage = Math.max(0, Math.min(totalPages - 1, page));
              pageRatioRef.current = totalPages <= 1 ? 0 : targetPage / (totalPages - 1);
              setPageIndex(targetPage);
            }
            setFlashingBlock(jump.blockIndex);
            setTimeout(() => setFlashingBlock(null), 1900);
          }
          pendingJumpRef.current = null;
        }
        return;
      }

      finishScrollSave();
      if (!options?.keepPageDrag) cancelAllPageDrags();
      setScrollPreview(null);
      scrollAnchorRef.current = null;
      promotingChapterRef.current = null;
      ensureChapterLoaded(clamped);
      scrollWheelRef.current.delta = 0;
      setChapterIndex(clamped);
      setPageIndex(0);
      pageRatioRef.current = 0;
      prevTotalPagesRef.current = 1;
      const scrollRatio = !isPaginatedMode && options?.openLastPage ? 1 : 0;
      persistProgress(clamped, scrollRatio, options?.jumpBlock ?? 0, isPaginatedMode ? 0 : undefined);
    },
    [
      allChapters.length,
      cancelAllPageDrags,
      chapterIndex,
      comic?.getPosition,
      comic?.jumpToChapter,
      currentChapter,
      ensureChapterLoaded,
      finishScrollSave,
      isPaginatedMode,
      pageForBlock,
      pageStepPx,
      persistProgress,
      rememberComicJump,
      scrollToJump,
      totalPages,
    ]
  );

  const promoteScrollChapter = useCallback(
    (nextIndex: number) => {
      if (nextIndex < 0 || nextIndex >= allChapters.length || nextIndex === chapterIndex) return;
      if (promotingChapterRef.current === nextIndex) return;
      promotingChapterRef.current = nextIndex;
      finishScrollSave();
      setActiveFootnote(null);
      ensureChapterLoaded(nextIndex);
      // Retain the chapter just crossed while the new boundaries are observed.
      setScrollPreview({ chapter: nextIndex, previous: nextIndex > chapterIndex, next: nextIndex < chapterIndex });
      setChapterIndex(nextIndex);
      persistProgress(nextIndex, nextIndex > chapterIndex ? 0 : 1, 0, undefined);
    },
    [allChapters.length, chapterIndex, ensureChapterLoaded, finishScrollSave, persistProgress]
  );

  // Auto-follow audiobook narration when reading on the current page (scroll mode keeps highlight clear of bottom HUD;
  // paged/dual mode turns the page automatically; auto-advances chapter when actively following).
  useEffect(() => {
    const justStarted = isAudioPlayingForThisBook && !prevAudioPlayingRef.current;
    prevAudioPlayingRef.current = isAudioPlayingForThisBook;
    if (justStarted) {
      audioFollowActiveRef.current = true;
      lastFollowedAudioPageRef.current = null;
    }

    const prevAudioCh = prevAudioChapterRef.current;
    prevAudioChapterRef.current = isAudioPlayingForThisBook ? audioChapterIndex : null;

    if (!isAudioPlayingForThisBook || audioChapterIndex === null) return;

    if (pdfOriginalOpen) {
      if (pdfPageInfo && pdfPageInfo.count > 0 && audioActiveBlockIndex !== null) {
        const targetPage = pdfPageForPosition(allChapters, pdfPageInfo.count, audioChapterIndex, audioActiveBlockIndex);
        if (targetPage !== pdfPageInfo.page) {
          setPdfPageRequest(() => () => targetPage);
        }
      }
      return;
    }

    // Follow chapter auto-advance if the user was actively following along on the previous chapter.
    if (
      audioChapterIndex !== chapterIndex &&
      prevAudioCh === chapterIndex &&
      audioFollowActiveRef.current &&
      audioChapterIndex >= 0 &&
      audioChapterIndex < allChapters.length
    ) {
      lastFollowedAudioPageRef.current = 0;
      goToChapter(audioChapterIndex);
      return;
    }

    if (audioChapterIndex !== chapterIndex || audioActiveBlockIndex === null) return;

    const rafId = window.requestAnimationFrame(() => {
      const root = readerContentRef.current;
      if (!root) return;
      const highlight = root.querySelector<HTMLElement>('[data-tts-highlight="true"]');
      const translatedBlock = audioTranslationLanguage === translation.language
        ? root.querySelector<HTMLElement>(`[data-translation-for="${audioActiveBlockIndex}"]`)
        : null;
      const sourceBlock = root.querySelector<HTMLElement>(`[data-block-idx="${audioActiveBlockIndex}"]`);
      const activeRange = activeTtsRangeRef.current?.startContainer.isConnected ? activeTtsRangeRef.current : null;
      const targetEl = highlight ?? activeRange ?? translatedBlock ?? sourceBlock;
      if (!targetEl) return;

      if (!isPaginatedMode) {
        const viewport = scrollContainerRef.current;
        if (!viewport) return;
        const vpRect = viewport.getBoundingClientRect();
        if (!vpRect.height) return;
        const elRect = targetEl.getBoundingClientRect();
        const nearViewport =
          elRect.bottom >= vpRect.top - vpRect.height * 0.45 &&
          elRect.top <= vpRect.bottom + vpRect.height * 0.65;
        if (!nearViewport && !audioFollowActiveRef.current) return;
        audioFollowActiveRef.current = true;

        const topSafe = vpRect.top + (showHud ? 68 : 24);
        const bottomClearance = Math.max(scrollBottomPad, hasMiniPlayer ? 152 : 56);
        const bottomSafe = vpRect.bottom - bottomClearance;
        if (elRect.top < topSafe || elRect.bottom > bottomSafe) {
          const usableHeight = Math.max(120, bottomSafe - topSafe);
          const desiredTop = topSafe + usableHeight * 0.28;
          const nextTop = Math.max(0, viewport.scrollTop + (elRect.top - desiredTop));
          if (Math.abs(nextTop - viewport.scrollTop) > 4) {
            lastAutoFollowScrollAtRef.current = performance.now();
            viewport.scrollTo({ top: nextTop, behavior: 'smooth' });
          }
        }
        return;
      }

      // Paginated / dual-column mode: turn to the page holding the narrated sentence if user is following on the current page.
      const track = pagedTrackRef.current;
      if (!track || !pageStepPx) return;
      const rects = targetEl.getClientRects();
      const firstRect = rects[0] ?? targetEl.getBoundingClientRect();
      const trackRect = track.getBoundingClientRect();
      const targetPage = Math.max(0, Math.min(totalPages - 1, Math.floor((firstRect.left - trackRect.left) / pageStepPx)));
      if (targetPage === pageIndex) {
        audioFollowActiveRef.current = true;
        lastFollowedAudioPageRef.current = targetPage;
        return;
      }
      if (
        audioFollowActiveRef.current &&
        (lastFollowedAudioPageRef.current === null || pageIndex === lastFollowedAudioPageRef.current)
      ) {
        lastFollowedAudioPageRef.current = targetPage;
        const dir: 'next' | 'prev' = targetPage > pageIndex ? 'next' : 'prev';
        triggerPageTurn(dir, targetPage, chapterIndex);
        setPageIndex(targetPage);
      } else {
        audioFollowActiveRef.current = false;
      }
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [
    allChapters,
    audioActiveBlockIndex,
    audioChapterIndex,
    audioSentenceStartOffset,
    audioSentenceText,
    audioTranslationLanguage,
    chapterIndex,
    goToChapter,
    hasMiniPlayer,
    isAudioPlayingForThisBook,
    isPaginatedMode,
    pageIndex,
    pageStepPx,
    pdfOriginalOpen,
    pdfPageInfo,
    scrollBottomPad,
    showHud,
    totalPages,
    translation.language,
    triggerPageTurn,
  ]);

  const getInitialPdfPage = (pageCount: number) => {
    if (resumeOriginalOnOpen.current) {
      if (initialChapterIndex !== undefined || initialBlockIndex !== undefined) {
        return pdfPageForPosition(allChapters, pageCount, chapterIndex, initialBlockIndex ?? 0);
      }
      const { pdfSourcePage, blockIndex } = initialPdfProgress.current;
      if (pdfSourcePage !== undefined && Number.isInteger(pdfSourcePage) && pdfSourcePage > 0) {
        return pdfSourcePage;
      }
      return pdfPageForPosition(allChapters, pageCount, chapterIndex, blockIndex);
    }
    let lastPage = lastOriginalPage.current;
    const savedPage = bookRef.current.progress.pdfSourcePage;
    if (!lastPage && savedPage !== undefined && savedPage > 0 && savedPage <= pageCount) {
      const savedPosition = pdfPositionForPage(allChapters, pageCount, savedPage);
      if (savedPosition) lastPage = { ...savedPosition, page: savedPage };
    }
    const currentViewport = scrollContainerRef.current?.getBoundingClientRect();
    const getBlockRect = (index: number) => readerContentRef.current
      ?.querySelector(`[data-block-idx="${index}"]`)?.getBoundingClientRect();
    if (lastPage?.chapterIndex === chapterIndex) {
      const rect = getBlockRect(lastPage.blockIndex);
      const stillVisible = isPaginatedMode
        ? pageForBlock(lastPage.blockIndex, pageStepPx) === pageIndex
        : rect && currentViewport && rect.bottom > currentViewport.top + 52 && rect.top < currentViewport.bottom;
      if (stillVisible) return lastPage.page;
    }

    let blockIndex = bookRef.current.progress.blockIndex;
    if (currentChapter && isPaginatedMode) {
      for (const index of currentChapter.blocks.keys()) {
        const textPage = pageForBlock(index, pageStepPx);
        if (textPage !== undefined && textPage <= pageIndex) blockIndex = index;
        if (textPage === pageIndex) break;
      }
    } else if (currentViewport) {
      const blocks = readerContentRef.current?.querySelectorAll('[data-block-idx]');
      const firstVisible = Array.from(blocks ?? []).find(block => block.getBoundingClientRect().bottom > currentViewport.top + 52);
      if (firstVisible) blockIndex = Number(firstVisible.getAttribute('data-block-idx'));
    }
    return pdfPageForPosition(allChapters, pageCount, chapterIndex, blockIndex);
  };

  const turnPdfPage = useCallback((step: number) => {
    if (!pdfPageInfo) return;
    setPdfPageRequest((previous: ((pageCount: number) => number) | null) => {
      const { count, page } = pdfPageInfo;
      const next = Math.min(count, Math.max(1, (previous?.(count) ?? page) + step));
      return () => next;
    });
  }, [pdfPageInfo]);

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
  }, [allChapters, chapterIndex, currentChapter, goToChapter, pdfOriginalOpen]);

  const handleOriginalPageChange = (page: number, pageCount: number, initial: boolean) => {
    setPdfPageInfo({ page, count: pageCount });
    const target = pdfPositionForPage(allChapters, pageCount, page);
    const alignEbook = !initial || resumeOriginalOnOpen.current;
    resumeOriginalOnOpen.current = false;
    if (target) {
      lastOriginalPage.current = { ...target, page };
      if (alignEbook) goToChapter(target.chapterIndex, { jumpBlock: target.blockIndex });
    }
    onUpdateBook(book.id, { lastReadAt: Date.now(), progress: { pdfSourcePage: page } });
  };

  const closePdfOriginal = () => {
    setPdfOriginalOpen(false);
    setScrubPreviewChapter(null);
    setShowHud(true);
    onUpdateBook(book.id, { lastReadAt: Date.now(), progress: { pdfLayout: 'reflow' } });
    window.requestAnimationFrame(() => pdfToggleRef.current?.focus());
  };

  const openPdfOriginal = async () => {
    if (pendingPdfOpen.current) return;
    if (!chaptersFullyLoadedRef.current) {
      const load = ensureAllChaptersLoaded();
      pendingPdfOpen.current = load;
      setOpeningPdfOriginal(true);
      const loaded = await load;
      if (pendingPdfOpen.current !== load) return;
      pendingPdfOpen.current = null;
      setOpeningPdfOriginal(false);
      if (!loaded) {
        onToast(translate("无法加载书籍正文。"));
        return;
      }
    }
    finishScrollSave(true);
    setAutoScrollActive(false);
    setActivePanel('none');
    setSelectionState(null);
    setEditingAnnotation(null);
    setActiveFootnote(null);
    resumeOriginalOnOpen.current = false;
    setPdfPageRequest(null);
    setPdfPageInfo(null);
    setScrubPreviewChapter(null);
    setShowHud(true);
    window.getSelection()?.removeAllRanges();
    setPdfOriginalOpen(true);
    onUpdateBook(book.id, { lastReadAt: Date.now(), progress: { pdfLayout: 'original' } });
  };

  const findVisibleNarrationPosition = useCallback((includeAdjacent = false, speechLanguage?: TranslationLanguage | null) => {
    const root = readerContentRef.current;
    const viewport = isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current;
    if (!root || !viewport) return;
    const view = narrationViewport(viewport, showHud ? readerHeaderRef.current : null);
    const surfaces = includeAdjacent && !isPaginatedMode
      ? [prevChapterElRef.current, root, nextChapterElRef.current]
      : [root];
    for (const surface of surfaces) {
      if (!surface) continue;
      const blockIndex = firstVisibleNarrationBlock(surface, view, isPaginatedMode);
      if (blockIndex !== undefined) {
        const spokenBlock = speechLanguage === undefined ? null
          : getReaderTextBlock(surface, blockIndex, speechLanguage ?? undefined);
        return {
          chapterIndex: Number(surface.dataset.scrollChapter ?? chapterIndex),
          blockIndex,
          textOffset: spokenBlock ? getFirstVisibleReaderTextOffset(spokenBlock, view) : undefined,
        };
      }
    }
  }, [chapterIndex, isPaginatedMode, showHud]);

  const startAtReadingPosition = useCallback((language?: TranslationLanguage | null) => {
    const visible = comicEnabled || pdfOriginalOpen ? undefined : findVisibleNarrationPosition(
      true, language === undefined ? audioTranslationLanguage ?? null : language,
    );
    const position = visible ?? (pdfOriginalOpen ? lastOriginalPage.current : null);
    const saved = bookRef.current.progress;
    onStartListening(
      position?.chapterIndex ?? chapterIndex,
      position?.blockIndex ?? (saved.chapterIndex === chapterIndex ? saved.blockIndex : 0),
      language,
      visible?.textOffset,
    );
  }, [audioTranslationLanguage, chapterIndex, comicEnabled, findVisibleNarrationPosition, onStartListening, pdfOriginalOpen]);
  const chooseNarrationLanguage = (language: TranslationLanguage | null) => {
    if (audioChapterIndex !== null && onSwitchListeningLanguage) onSwitchListeningLanguage(language);
    else startAtReadingPosition(language);
    setActivePanel('none');
  };
  const pausedNarrationIsVisible = () => {
    if (audioChapterIndex === null || audioActiveBlockIndex === null) return true;
    if (pdfOriginalOpen) {
      return !pdfPageInfo || pdfPageForPosition(allChapters, pdfPageInfo.count, audioChapterIndex, audioActiveBlockIndex) === pdfPageInfo.page;
    }
    const viewport = isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current;
    if (!viewport) return true;
    const surface = audioChapterIndex === chapterIndex ? readerContentRef.current
      : !isPaginatedMode && audioChapterIndex === chapterIndex - 1 ? prevChapterElRef.current
      : !isPaginatedMode && audioChapterIndex === chapterIndex + 1 ? nextChapterElRef.current : null;
    const language = audioTranslationLanguage ?? undefined;
    const spokenBlock = getReaderTextBlock(surface, audioActiveBlockIndex, language);
    const block = spokenBlock ?? getReaderTextBlock(surface, audioActiveBlockIndex);
    if (!block) return false;
    const text = block.dataset.plainText ?? '';
    const sentence = audioSentenceText ? (language ? audioSentenceText : convertZhText(audioSentenceText, settings.zhConvert)) : '';
    const index = spokenBlock && sentence ? text.indexOf(sentence) : -1;
    const range = index >= 0 && text.indexOf(sentence, index + 1) === -1
      ? getReaderTextRange(surface, audioActiveBlockIndex, index, index + sentence.length, language) : null;
    const view = narrationViewport(viewport, showHud ? readerHeaderRef.current : null);
    return Array.from((range ?? block).getClientRects()).some(rect =>
      Math.min(rect.right, view.right) - Math.max(rect.left, view.left) > 2 &&
      Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top) > 6);
  };

  const handleListenButton = () => {
    if (!onToggleAudioPlay || (!isAudioPlayingForThisBook && !isAudioPausedForThisBook)) {
      startAtReadingPosition();
      return;
    }
    if (isAudioPausedForThisBook && !pausedNarrationIsVisible() &&
        (pdfOriginalOpen || findVisibleNarrationPosition(true))) {
      startAtReadingPosition();
      return;
    }
    onToggleAudioPlay();
  };

  useImperativeHandle(ref, () => ({
    isLeavingReader: () => !activeFootnote && activePanel === 'none',
    goBack: () => {
      if (activeFootnote) setActiveFootnote(null);
      else if (activePanel !== 'none') setActivePanel('none');
      else returnToBookshelf();
    },
  }));

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const article = readerContentRef.current;
    if (isPaginatedMode || !container || !article) return;

    promotingChapterRef.current = null;

    // 1. Seamless natural scroll promotion: preserve exact sub-pixel viewport position with zero jump.
    const anchor = scrollAnchorRef.current;
    if (anchor && anchor.chapterIndex === chapterIndex) {
      scrollAnchorRef.current = null;
      const newTop = article.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTop += newTop - anchor.offsetFromViewportTop;
      lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
      return;
    }

    // 2. Restore saved scroll ratio on initial open or paged -> scroll switch.
    const restore = pendingPositionRef.current;
    if (restore && isCurrentChapterLoaded) {
      pendingPositionRef.current = null;
      const maxInChapter = Math.max(0, article.offsetHeight - container.clientHeight);
      container.scrollTop = article.offsetTop + maxInChapter * restore.scrollRatio;
      lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
      return;
    }

    // 3. Same chapter while prevChapter asynchronously mounted/resized above: compensate offsetTop delta.
    if (lastActiveChapterTopRef.current && lastActiveChapterTopRef.current.chapterIndex === chapterIndex) {
      const delta = article.offsetTop - lastActiveChapterTopRef.current.offsetTop;
      if (delta !== 0) {
        container.scrollTop += delta;
      }
      lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
      return;
    }

    // 4. Explicit chapter jump (TOC, scrubber, search, bookmark, audiobook): align to the active chapter.
    if (pendingOpenLastPageRef.current) {
      pendingOpenLastPageRef.current = false;
      container.scrollTop = Math.max(article.offsetTop, article.offsetTop + article.offsetHeight - container.clientHeight);
    } else {
      container.scrollTop = article.offsetTop;
    }
    lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
  }, [chapterIndex, currentChapter, isCurrentChapterLoaded, isPaginatedMode, prevScrollChapterReady]);

  // Keep viewport pixel-locked if prevScrollChapter changes height above us (e.g. images decoding or pre-translation inserting paragraphs).
  useEffect(() => {
    const prevEl = prevChapterElRef.current;
    if (isPaginatedMode || !prevEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const container = scrollContainerRef.current;
      const article = readerContentRef.current;
      if (!container || !article || !lastActiveChapterTopRef.current) return;
      if (lastActiveChapterTopRef.current.chapterIndex !== chapterIndex) return;
      const delta = article.offsetTop - lastActiveChapterTopRef.current.offsetTop;
      if (delta !== 0) {
        container.scrollTop += delta;
        lastActiveChapterTopRef.current = { chapterIndex, offsetTop: article.offsetTop };
      }
    });
    observer.observe(prevEl);
    return () => observer.disconnect();
  }, [chapterIndex, isPaginatedMode, prevScrollChapterReady]);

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
    if (destination.searchQuery !== undefined) setSearchQuery(destination.searchQuery);
    goToChapter(nextChapter, {
      jumpBlock: nextBlock,
      jumpTextOffset: destination.textOffset,
      jumpTranslationLanguage: destination.translationLanguage,
      recordUndo: true,
    });
  }, [destination, allChapters, book.progress.chapterIndex, comicEnabled, goToChapter, pdfOriginalOpen]);

  // Auto-hide Undo Jump pill
  useEffect(() => {
    if (!undoJumpTarget) return;
    const id = window.setTimeout(() => setUndoJumpTarget(null), 10000);
    return () => window.clearTimeout(id);
  }, [undoJumpTarget]);

  // Auto-Scroll (uses floating-point sub-pixel carry accumulator so speeds 1 & 2 glide smoothly even on 120Hz ProMotion!)
  useEffect(() => {
    if (!autoScrollActive || autoScrollPaused || isPaginatedMode) return;
    let rafId = 0;
    let lastTime = performance.now();
    let subPixelCarry = 0;
    const speedTable = [28, 46, 68, 96, 132];
    const pixelsPerSec = speedTable[Math.max(0, Math.min(4, autoScrollSpeed - 1))] ?? 46;
    const comicStrip = comicViewportRef.current?.querySelector<HTMLElement>('.plip-comic-strip');

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      const el = comicStrip ?? scrollContainerRef.current;
      if (el) {
        subPixelCarry += pixelsPerSec * dt;
        const step = Math.floor(subPixelCarry);
        if (step >= 1) {
          subPixelCarry -= step;
          el.scrollTop += step;
        }
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 4) {
          if (!comicStrip && chapterIndex < allChapters.length - 1) {
            // Next chapter is normally already mounted below; fall back only if not yet loaded.
            if (!nextChapterElRef.current) goToChapter(chapterIndex + 1);
          } else {
            setAutoScrollActive(false);
            onToast(translate("已自动阅读至全书末尾"));
            return;
          }
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    autoScrollActive,
    autoScrollPaused,
    autoScrollSpeed,
    isPaginatedMode,
    chapterIndex,
    allChapters.length,
    goToChapter,
    onToast,
  ]);

  const recalculatePages = useCallback(() => {
    if (!isPaginatedMode || !isCurrentChapterLoaded) return;
    const vp = pagedViewportRef.current;
    const track = pagedTrackRef.current;
    if (!vp || (!track && !imagePages)) return;

    const { width, height } = viewportMetrics;
    if (width <= 0 || height <= 0 || vp.clientWidth !== width || vp.clientHeight !== height) return;

    const pages = imagePages
      ? Math.ceil(imagePages.length / pagesPerSpread)
      : Math.max(1, Math.ceil((Math.max(width, track?.scrollWidth ?? width) - 2) / pageStepPx));
    const prevTotal = prevTotalPagesRef.current;
    prevTotalPagesRef.current = pages;
    setTotalPages(pages);
    const translationPosition = translationAnchor.current;
    translationAnchor.current = null;

    // Exact resume in paginated/dual mode!
    if (pendingPositionRef.current) {
      const restore = pendingPositionRef.current;
      pendingPositionRef.current = null;
      const restoredPage =
        restore.pageIndex !== undefined
          ? Math.min(pages - 1, Math.max(0, restore.pageIndex))
          : Math.round((pages - 1) * restore.scrollRatio);
      pageRatioRef.current = pages <= 1 ? 0 : restoredPage / (pages - 1);
      setPageIndex(restoredPage);
      return;
    }

    if (pendingOpenLastPageRef.current) {
      pendingOpenLastPageRef.current = false;
      pageRatioRef.current = 1;
      setPageIndex(pages - 1);
      return;
    }

    if (pendingJumpRef.current) {
      const { blockIndex, textOffset, translationLanguage } = pendingJumpRef.current;
      pendingJumpRef.current = null;
      const page = pageForBlock(blockIndex, pageStepPx, textOffset, translationLanguage);
      if (page !== undefined) {
        const targetPage = Math.max(0, Math.min(pages - 1, page));
        pageRatioRef.current = pages <= 1 ? 0 : targetPage / (pages - 1);
        setPageIndex(targetPage);
        setFlashingBlock(blockIndex);
        setTimeout(() => setFlashingBlock(null), 1900);
        return;
      }
    }

    if (translationPosition && translationPosition.chapterId === currentChapter?.id) {
      const translatedPage = pageForBlock(translationPosition.blockIndex, pageStepPx, translationPosition.textOffset);
      if (translatedPage !== undefined) {
        const restoredPage = Math.min(pages - 1, Math.max(0, translatedPage));
        pageRatioRef.current = pages <= 1 ? 0 : restoredPage / (pages - 1);
        setPageIndex(restoredPage);
        return;
      }
    }

    // Preserve proportional reading position when window resizes or font size changes
    if (pages !== prevTotal && prevTotal > 1) {
      const proportionalPage = Math.max(
        0,
        Math.min(pages - 1, Math.round(pageRatioRef.current * (pages - 1)))
      );
      setPageIndex(proportionalPage);
      return;
    }

    setPageIndex((prev) => Math.min(prev, pages - 1));
  }, [currentChapter?.id, isCurrentChapterLoaded, isPaginatedMode, pageForBlock, pagesPerSpread, pageStepPx, imagePages, viewportMetrics]);

  useLayoutEffect(() => {
    const previousChapter = lastTranslationChapter.current;
    lastTranslationChapter.current = currentChapter?.id;
    if (inlineParagraphs === translation.paragraphs) return;
    const root = readerContentRef.current;
    const viewport = isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current;
    if (root && viewport && currentChapter && currentChapter.id === previousChapter) {
      const view = viewport.getBoundingClientRect();
      for (const { element, fragment } of visibleTextBlocks(root, view, isPaginatedMode)) {
        let textOffset: number | undefined;
        if (isPaginatedMode) {
          const caret = document.caretRangeFromPoint?.(Math.max(view.left, fragment.left) + 1, Math.max(view.top, fragment.top) + 3);
          if (caret && element.contains(caret.startContainer)) {
            textOffset = getTextOffsetInsideBlock(element, caret.startContainer, caret.startOffset);
          }
        }
        translationAnchor.current = { chapterId: currentChapter.id, blockIndex: Number(element.dataset.blockIdx), offset: fragment.top - view.top, textOffset };
        break;
      }
    }
    setInlineTranslation(currentChapter && translation.paragraphs
      ? { chapterId: currentChapter.id, paragraphs: translation.paragraphs }
      : null);
  }, [currentChapter, inlineParagraphs, isPaginatedMode, translation.paragraphs]);

  useEffect(() => {
    if (!canTranslate || !translation.autoTranslate) {
      setTranslationViewport(null);
      return;
    }
    const root = readerContentRef.current;
    // Video books scroll their transcript inside the video surface, which has
    // no separate scroll container — the transcript itself is the viewport.
    const viewport = MEDIA_FORMATS.has(book.format)
      ? readerContentRef.current
      : (isPaginatedMode ? pagedViewportRef.current : scrollContainerRef.current);
    if (!currentChapter || !root || !viewport) return;
    let timer: number;
    const measure = () => {
      const bounds = viewport.getBoundingClientRect();
      const indices: number[] = [];
      for (const { element } of visibleTextBlocks(root, bounds, isPaginatedMode, 2, 6)) {
        // A merged video cue renders one row for several blocks; translate
        // all of them so the row has a translation for every sentence.
        const list = element.dataset.blockIdxList;
        if (list) {
          for (const part of list.split(',')) {
            const index = Number(part);
            if (Number.isFinite(index) && !indices.includes(index)) indices.push(index);
          }
          continue;
        }
        const index = Number(element.dataset.blockIdx);
        if (Number.isFinite(index) && !indices.includes(index)) indices.push(index);
      }
      setTranslationViewport(previous => previous?.chapterId === currentChapter.id &&
        previous.indices.length === indices.length && previous.indices.every((index, i) => index === indices[i])
        ? previous : { chapterId: currentChapter.id, indices });
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 110);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    observer.observe(root);
    viewport.addEventListener('scroll', schedule, { passive: true });
    root.addEventListener('transitionend', schedule);
    schedule();
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      viewport.removeEventListener('scroll', schedule);
      root.removeEventListener('transitionend', schedule);
    };
  }, [canTranslate, currentChapter, inlineParagraphs, isPaginatedMode, pageIndex, translation.autoTranslate]);

  useLayoutEffect(() => {
    if (!isPaginatedMode) return;
    const vp = pagedViewportRef.current;
    if (!vp) return;
    setIsViewportResizing(false);
    let width = vp.clientWidth;
    let height = vp.clientHeight;
    setViewportMetrics((previous) =>
      previous.width === width && previous.height === height ? previous : { width, height }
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

  useLayoutEffect(() => {
    recalculatePages();
  }, [
    isPaginatedMode,
    settings.readingMode,
    settings.pageWidth,
    settings.fontSize,
    settings.lineHeight,
    settings.letterSpacing,
    settings.fontFamily,
    settings.paragraphSpacing,
    settings.textIndent,
    settings.zhConvert,
    chapterIndex,
    currentChapter,
    inlineParagraphs,
    viewportMetrics,
    recalculatePages,
  ]);

  const recalculatePagesAfterLoad = useEffectEvent(recalculatePages);
  useLayoutEffect(() => {
    const viewport = pagedViewportRef.current;
    if (!isPaginatedMode || imagePages || pdfOriginalOpen || !viewport) return;
    let frame = 0;
    const queueMeasurement = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        recalculatePagesAfterLoad();
      });
    };
    const onLoad = ({ target }: Event) => {
      if (target instanceof HTMLImageElement && !target.hasAttribute('data-sized-reader-image')) queueMeasurement();
    };
    viewport.addEventListener('load', onLoad, true);
    document.fonts.addEventListener('loadingdone', queueMeasurement);
    return () => {
      viewport.removeEventListener('load', onLoad, true);
      document.fonts.removeEventListener('loadingdone', queueMeasurement);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [isPaginatedMode, pdfOriginalOpen, imagePages]);

  useLayoutEffect(() => {
    const anchor = translationAnchor.current;
    const viewport = scrollContainerRef.current;
    if (isPaginatedMode || !anchor || !viewport || inlineParagraphs !== translation.paragraphs) return;
    translationAnchor.current = null;
    if (anchor.chapterId !== currentChapter?.id) return;
    const block = readerContentRef.current?.querySelector(`[data-block-idx="${anchor.blockIndex}"]`);
    if (block) viewport.scrollTop += block.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset;
  }, [currentChapter, inlineParagraphs, isPaginatedMode, translation.paragraphs]);

  useLayoutEffect(() => {
    const jump = pendingJumpRef.current;
    if (!isPaginatedMode && currentChapter && jump && scrollToJump(jump)) {
      pendingJumpRef.current = null;
      setFlashingBlock(jump.blockIndex);
      const timer = window.setTimeout(() => setFlashingBlock(null), 1900);
      return () => window.clearTimeout(timer);
    }
  }, [chapterIndex, currentChapter, isPaginatedMode, scrollToJump]);

  useLayoutEffect(() => {
    const jump = pendingTranslatedJump.current;
    if (!jump || jump.chapterIndex !== chapterIndex || !translation.ready) return;
    if (!translation.visible || jump.translationLanguage !== translation.language || !canTranslate) {
      pendingTranslatedJump.current = null;
      return;
    }
    // The corresponding source paragraph is already in view while we read the cached translation.
    if (!inlineParagraphs || inlineParagraphs !== translation.paragraphs) return;
    pendingTranslatedJump.current = null;
    if (!inlineParagraphs[jump.blockIndex]) return;
    if (isPaginatedMode) {
      const page = pageForBlock(jump.blockIndex, pageStepPx, jump.textOffset, jump.translationLanguage);
      if (page === undefined) return;
      const target = Math.max(0, Math.min(totalPages - 1, page));
      pageRatioRef.current = totalPages <= 1 ? 0 : target / (totalPages - 1);
      setPageIndex(target);
    } else {
      scrollToJump(jump);
    }
  }, [
    canTranslate, chapterIndex, inlineParagraphs, isPaginatedMode, pageForBlock, pageStepPx, scrollToJump,
    totalPages, translation.language, translation.paragraphs, translation.ready, translation.visible,
  ]);

  // The scroll save reads a few helpers that change on every render, but the
  // save itself must only run when the page turns. `useEffectEvent` keeps the
  // latest helpers without making the effect fire again.
  const savePagedProgress = useEffectEvent(() => {
    if (comicEnabled || !isPaginatedMode || pendingPositionRef.current || pageIndex >= totalPages) return;
    const ratio = totalPages <= 1 ? 0 : pageIndex / (totalPages - 1);
    pageRatioRef.current = ratio;
    const saveRatio = totalPages <= 1 ? 1 : ratio;
    const targetChapter = chapterIndex;
    const targetPage = pageIndex;
    finishScrollSave();
    // Defer persistence until after the 540ms page-turn animation completes so
    // DB writes and App-level book updates never drop frames mid-curl.
    pendingScrollSaveRef.current = {
      timer: window.setTimeout(() => finishScrollSave(true), 620),
      save: () => {
        const blockIndex = findVisibleNarrationPosition()?.blockIndex
          ?? imagePages?.[targetPage * pagesPerSpread]?.blockIndex;
        persistProgress(targetChapter, saveRatio, blockIndex, targetPage);
      },
    };
  });

  useEffect(() => {
    savePagedProgress();
  }, [pageIndex, totalPages, isPaginatedMode, comicEnabled, savePagedProgress]);

  const turnComic = useCallback((direction: 'next' | 'prev', clientY?: number, useDrag = false) => {
    const strip = comicViewportRef.current?.querySelector<HTMLElement>('.plip-comic-strip');
    if (strip) {
      strip.scrollBy({ top: (direction === 'next' ? 1 : -1) * strip.clientHeight * 0.85, behavior: 'smooth' });
      return;
    }
    moveComicPage?.(direction, target => {
      triggerPageTurn(pageDirection(direction), undefined, chapterIndex, clientY, useDrag, target);
    });
  }, [moveComicPage, chapterIndex, pageDirection, triggerPageTurn]);

  const nextPageOrChapter = useCallback((clientY?: number, useDrag = false) => {
    setActiveFootnote(null);
    if (comicEnabled) {
      turnComic('next', clientY, useDrag);
      return;
    }
    if (isPaginatedMode) {
      if (pageIndex < totalPages - 1) {
        triggerPageTurn('next', pageIndex + 1, chapterIndex, clientY, useDrag);
        setPageIndex((p) => p + 1);
      } else if (chapterIndex < allChapters.length - 1) {
        goToChapter(chapterIndex + 1, { keepPageDrag: useDrag });
        triggerPageTurn('next', undefined, chapterIndex + 1, clientY, useDrag);
      } else {
        markBookFinished();
      }
    } else if (scrollContainerRef.current) {
      const el = scrollContainerRef.current;
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
      if (atBottom && chapterIndex < allChapters.length - 1) goToChapter(chapterIndex + 1);
      else el.scrollBy({ top: el.clientHeight * 0.85, behavior: 'smooth' });
    }
  }, [
    allChapters.length,
    chapterIndex,
    comicEnabled,
    goToChapter,
    markBookFinished,
    isPaginatedMode,
    pageIndex,
    totalPages,
    triggerPageTurn,
    turnComic,
  ]);

  const prevPageOrChapter = useCallback((clientY?: number, useDrag = false) => {
    setActiveFootnote(null);
    if (comicEnabled) {
      turnComic('prev', clientY, useDrag);
      return;
    }
    if (isPaginatedMode) {
      if (pageIndex > 0) {
        triggerPageTurn('prev', pageIndex - 1, chapterIndex, clientY, useDrag);
        setPageIndex((p) => p - 1);
      } else if (chapterIndex > 0) {
        goToChapter(chapterIndex - 1, { openLastPage: true, keepPageDrag: useDrag });
        triggerPageTurn('prev', undefined, chapterIndex - 1, clientY, useDrag);
      } else {
        onToast(translate("已经是第一页了"));
      }
    } else if (scrollContainerRef.current) {
      const el = scrollContainerRef.current;
      if (el.scrollTop <= 16 && chapterIndex > 0) goToChapter(chapterIndex - 1);
      else el.scrollBy({ top: -el.clientHeight * 0.85, behavior: 'smooth' });
    }
  }, [chapterIndex, comicEnabled, goToChapter, isPaginatedMode, onToast, pageIndex, triggerPageTurn, turnComic]);

  // Smooth mouse wheel & Mac trackpad page-turning + Pull-down bookmark gesture!
  const handleToggleBookmark = useCallback(async () => {
    if (!currentChapter) return;
    const firstPara = currentChapter.blocks.find((b) => b.type === 'paragraph');
    const excerpt =
      firstPara && 'text' in firstPara ? firstPara.text.slice(0, 90) : currentChapter.title;
    const existing = bookmarks.find((b) => b.chapterIndex === chapterIndex && (!comic || b.blockIndex === comic.blockIndex));
    if (existing) {
      await deleteBookmark(existing.id);
      setBookmarks((prev) => prev.filter((b) => b.id !== existing.id));
      onToast(translate("已撕下本章书签"));
    } else {
      const bm: Bookmark = {
        id: uid('bm'),
        bookId: book.id,
        chapterIndex,
        chapterTitle: currentChapter.title,
        blockIndex: comic?.blockIndex ?? 0,
        excerpt,
        createdAt: Date.now(),
      };
      await saveBookmark(bm);
      setBookmarks((prev) => [bm, ...prev]);
      onToast(translate("已夹入红色丝带书签"));
    }
  }, [book.id, bookmarks, chapterIndex, comic?.blockIndex, currentChapter, onToast]);

  const handlePaginatedWheelNative = useEffectEvent((e: WheelEvent) => {
    if (!isPaginatedMode || activePanel !== 'none' || e.ctrlKey) return;
    const now = performance.now();
    const gesture = pagedWheelRef.current;
    const isHorizontalTrackpad = e.deltaMode === 0 && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.15;

    // Interactive follow-hand two-finger horizontal trackpad swipe
    if (isHorizontalTrackpad || gesture.paper) {
      e.preventDefault();
      const dx = e.deltaX;
      if (dx === 0) return;

      const finishWheelDrag = (commit: boolean, releaseVelocity = 0) => {
        if (gesture.idleTimer) {
          window.clearTimeout(gesture.idleTimer);
          gesture.idleTimer = 0;
        }
        const ctrl = gesture.paper;
        gesture.paper = undefined;
        const dir = gesture.dir;
        const clientY = gesture.clientY;
        const useDrag = ctrl?.release(commit, releaseVelocity) ?? false;
        gesture.rawX = 0;
        gesture.signedDelta = 0;
        gesture.peakVelocity = 0;
        gesture.decelCount = 0;
        gesture.lastStepAbs = 0;
        gesture.lastSignedStep = 0;
        if (commit) {
          gesture.turnedDirection = dir === 'next' ? 1 : -1;
          gesture.lastAt = performance.now();
          if (pageDirection(dir) === 'next') nextPageOrChapter(clientY, useDrag);
          else prevPageOrChapter(clientY, useDrag);
        } else {
          gesture.turnedDirection = 0;
        }
      };

      const dt = Math.max(4, now - gesture.lastAt);
      if (!gesture.paper) {
        if (now - gesture.lastAt > 180) {
          gesture.rawX = 0;
          gesture.turnedDirection = 0;
        }
        gesture.lastAt = now;
        const direction = Math.sign(dx);
        // Absorb the inertial tail of the gesture that just turned a page.
        if (direction === gesture.turnedDirection) {
          gesture.rawX = 0;
          return;
        }
        if (Math.sign(gesture.rawX) !== direction) gesture.rawX = 0;
        gesture.rawX += dx;
        if (Math.abs(gesture.rawX) < 5) return;

        const dir: 'next' | 'prev' = gesture.rawX > 0 ? 'next' : 'prev';
        if (isPageBoundary(dir)) {
          if (Math.abs(gesture.rawX) >= 24) {
            gesture.turnedDirection = direction;
            gesture.rawX = 0;
            bouncePaperBoundary(pagedSheetRef.current, dir);
          }
          return;
        }

        const paper = startInteractivePageDrag(dir, e.clientY);
        if (paper) {
          gesture.paper = paper;
          gesture.dir = dir;
          gesture.clientY = e.clientY;
          gesture.signedDelta = Math.abs(gesture.rawX);
          gesture.peakVelocity = Math.abs(dx) / dt;
          gesture.lastStepAbs = Math.abs(dx);
          gesture.lastSignedStep = Math.abs(dx);
          gesture.decelCount = 0;
        } else {
          // Chapter boundaries and image spreads use discrete turns.
          if (Math.abs(gesture.rawX) < 34) return;
          gesture.turnedDirection = direction;
          gesture.rawX = 0;
          if (pageDirection(dir) === 'next') nextPageOrChapter(e.clientY);
          else prevPageOrChapter(e.clientY);
          return;
        }
      } else {
        gesture.lastAt = now;
        const signedStep = gesture.dir === 'next' ? dx : -dx;
        const nextSigned = gesture.signedDelta + signedStep;
        if (nextSigned <= 0 && signedStep < -3) {
          // User pulled back past flat into the opposite direction — cancel cleanly so opposite peek can start.
          finishWheelDrag(false);
          gesture.rawX = dx;
          return;
        }
        gesture.signedDelta = Math.max(0, nextSigned);
        const stepAbs = Math.abs(dx);
        const vel = signedStep / dt;
        if (signedStep < -2) {
          gesture.peakVelocity = 0;
          gesture.decelCount = 0;
        } else {
          if (vel > gesture.peakVelocity) gesture.peakVelocity = vel;
          if (signedStep > 0 && stepAbs < gesture.lastStepAbs * 0.9) {
            gesture.decelCount += 1;
          } else if (stepAbs > gesture.lastStepAbs * 1.05) {
            gesture.decelCount = 0;
          }
        }
        gesture.lastStepAbs = stepAbs;
        gesture.lastSignedStep = signedStep;
      }

      const sheetWidth = viewportMetrics.width || pagedSheetRef.current?.clientWidth || 800;
      const dragSpan = Math.max(220, Math.min(sheetWidth * 0.5, 440));
      const progress = Math.min(0.95, gesture.signedDelta / dragSpan);
      gesture.paper?.move(progress, e.clientY);

      if (
        progress >= 0.68 ||
        (gesture.peakVelocity >= 0.52 && progress >= 0.14 && gesture.decelCount >= 2 && gesture.lastSignedStep > 0)
      ) {
        finishWheelDrag(true, gesture.peakVelocity);
        return;
      }

      if (gesture.idleTimer) window.clearTimeout(gesture.idleTimer);
      gesture.idleTimer = window.setTimeout(() => {
        if (!gesture.paper) return;
        const finalProgress = Math.max(progress, gesture.paper.progress());
        const shouldCommit =
          finalProgress >= 0.22 ||
          (finalProgress >= 0.08 && gesture.peakVelocity >= 0.38 && gesture.lastSignedStep >= 0);
        finishWheelDrag(shouldCommit, gesture.peakVelocity);
      }, 85);
      return;
    }

    // Discrete vertical wheel or mouse-wheel notches
    const primary = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (primary === 0) return;
    const direction = Math.sign(primary);
    if (now - gesture.lastAt > 150) {
      gesture.delta = 0;
      gesture.turnedDirection = 0;
    }
    gesture.lastAt = now;
    if (direction === gesture.turnedDirection) {
      gesture.delta = 0;
      return;
    }
    if (Math.sign(gesture.delta) !== direction) gesture.delta = 0;
    const units = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewportMetrics.height : 1;
    gesture.delta += primary * units;
    if (Math.abs(gesture.delta) < 32) return;
    gesture.turnedDirection = direction;
    gesture.delta = 0;
    if (direction > 0) nextPageOrChapter(e.clientY);
    else prevPageOrChapter(e.clientY);
  });

  useEffect(() => {
    const sheet = pagedSheetRef.current;
    if (!isPaginatedMode || !sheet) return;
    const onWheel = (event: WheelEvent) => handlePaginatedWheelNative(event);
    sheet.addEventListener('wheel', onWheel, { passive: false });
    return () => sheet.removeEventListener('wheel', onWheel);
  }, [isPaginatedMode]);

  const handleScrollWheel = useEffectEvent((e: WheelEvent) => {
    const container = scrollContainerRef.current;
    if (!container || activePanel !== 'none' || e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;

    // Pull-down bookmark gesture at the very start of the book.
    if (chapterIndex === 0 && container.scrollTop <= 0 && e.deltaY < -8) {
      pullWheelAccumRef.current = Math.min(95, pullWheelAccumRef.current + Math.abs(e.deltaY) * 0.45);
      setPullDownPx(pullWheelAccumRef.current);
      if (pullResetTimerRef.current) window.clearTimeout(pullResetTimerRef.current);
      pullResetTimerRef.current = window.setTimeout(() => {
        if (pullWheelAccumRef.current >= 76) {
          handleToggleBookmark();
        }
        pullWheelAccumRef.current = 0;
        setPullDownPx(0);
      }, 220);
    }
  });

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (isPaginatedMode || !container) return;
    const onWheel = (event: WheelEvent) => handleScrollWheel(event);
    container.addEventListener('wheel', onWheel, { passive: true });
    return () => container.removeEventListener('wheel', onWheel);
  }, [isPaginatedMode]);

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

  const cycleReadingMode = useCallback(() => {
    const order: ReadingMode[] = ['paged', 'dual', 'scroll'];
    const next = order[(order.indexOf(settings.readingMode) + 1) % order.length];
    updateReaderSettings({ readingMode: next });
    setAutoScrollActive(false);
    setShowHud(next === 'scroll');
    const label =
      next === 'scroll' ? translate("上下滚动模式") : next === 'paged' ? translate("单页沉浸翻页") : translate("桌面双栏书页");
    onToast(translate("已切换至 {label}", { label }));
  }, [onToast, settings.readingMode, updateReaderSettings]);

  const toggleAutoScroll = useCallback(() => {
    if (isPaginatedMode) {
      updateReaderSettings({ readingMode: 'scroll' });
      setAutoScrollActive(true);
      setAutoScrollPaused(false);
      onToast(translate("已切换至滚动模式并开启自动阅读"));
    } else {
      setAutoScrollActive((v) => !v);
      setAutoScrollPaused(false);
    }
  }, [isPaginatedMode, onToast, updateReaderSettings]);

  const handleReaderMouseUp = useCallback(() => {
    requestAnimationFrame(() => {
      const extracted = extractSelectionFromReader(readerContentRef.current);
      if (extracted) {
        setEditingAnnotation(null);
        setActiveFootnote(null);
        setSelectionState(extracted);
      } else {
        setSelectionState(null);
      }
    });
  }, []);

  useEffect(() => {
    if (!inTauri || !isIosDevice() || leavingScreen) return;
    let active = false;
    const syncNativeMenu = () => {
      const selection = document.getSelection();
      const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
      const start = range?.startContainer;
      const element = start instanceof Element ? start : start?.parentElement;
      const editable = document.activeElement?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
      let readerSelection = false;
      if (range && element && !editable && !document.hidden) {
        if (pdfOriginalOpen) {
          const textLayer = element.closest('.plip-pdf-text-layer');
          readerSelection = Boolean(textLayer && readerSurfaceRef.current?.contains(textLayer) &&
            textLayer.contains(range.commonAncestorContainer));
        } else {
          readerSelection = Boolean(getReaderSelectionBlocks(readerContentRef.current, range));
        }
      }
      if (readerSelection === active) return;
      active = readerSelection;
      setIosReaderSelection(active);
    };
    const releaseNativeMenu = () => {
      if (!active) return;
      active = false;
      setIosReaderSelection(false);
    };
    syncNativeMenu();
    document.addEventListener('selectionchange', syncNativeMenu);
    document.addEventListener('focusin', syncNativeMenu);
    document.addEventListener('visibilitychange', syncNativeMenu);
    window.addEventListener('pagehide', releaseNativeMenu);
    return () => {
      document.removeEventListener('selectionchange', syncNativeMenu);
      document.removeEventListener('focusin', syncNativeMenu);
      document.removeEventListener('visibilitychange', syncNativeMenu);
      window.removeEventListener('pagehide', releaseNativeMenu);
      releaseNativeMenu();
    };
  }, [inTauri, leavingScreen, pdfOriginalOpen]);

  useEffect(() => {
    if (pdfOriginalOpen || leavingScreen) return;
    let timer = 0;
    const onSelectionChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const root = readerContentRef.current;
        if (!root) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          setSelectionState((prev) => (prev ? null : prev));
          return;
        }
        if (!root.contains(sel.getRangeAt(0).commonAncestorContainer)) {
          setSelectionState(null);
          return;
        }
        const extracted = extractSelectionFromReader(root);
        if (extracted) {
          setEditingAnnotation(null);
          setActiveFootnote(null);
        }
        setSelectionState(extracted);
      }, 140);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [leavingScreen, pdfOriginalOpen]);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  }, []);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    if (leavingScreen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[data-app-drawer]')) return;
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setActivePanel('search');
        return;
      }

      if (e.key === 'Escape') {
        if (activeFootnote) setActiveFootnote(null);
        else if (activePanel !== 'none') setActivePanel('none');
        else if (autoScrollActive) setAutoScrollActive(false);
        else if (selectionState || editingAnnotation) {
          setSelectionState(null);
          setEditingAnnotation(null);
          window.getSelection()?.removeAllRanges();
        } else returnToBookshelf();
        return;
      }

      if (isTyping || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      const key = e.key.toLowerCase();
      const tocShortcut = tocTab !== null && (key === 't' || key === 'o');
      if (activePanel !== 'none' && !tocShortcut) return;

      switch (e.key) {
        case 'ArrowRight':
        case 'j':
        case 'J':
        case 'PageDown':
          e.preventDefault();
          if (pdfOriginalOpen) turnPdfPage(1);
          else if (e.key === 'ArrowRight' && comicOptions?.direction === 'rtl' && isPaginatedMode) prevPageOrChapter();
          else nextPageOrChapter();
          break;
        case 'ArrowLeft':
        case 'k':
        case 'K':
        case 'PageUp':
          e.preventDefault();
          if (pdfOriginalOpen) turnPdfPage(-1);
          else if (e.key === 'ArrowLeft' && comicOptions?.direction === 'rtl' && isPaginatedMode) nextPageOrChapter();
          else prevPageOrChapter();
          break;
        case ' ':
          if (target?.closest('button, a[href]')) return;
          e.preventDefault();
          if (pdfOriginalOpen) turnPdfPage(e.shiftKey ? -1 : 1);
          else if (autoScrollActive) setAutoScrollPaused((p) => !p);
          else if (e.shiftKey) prevPageOrChapter();
          else nextPageOrChapter();
          break;
        case '[':
          if (chapterIndex > 0) jumpToReaderPosition(chapterIndex - 1);
          break;
        case ']':
          if (chapterIndex < allChapters.length - 1) jumpToReaderPosition(chapterIndex + 1);
          break;
        case 'h':
        case 'H':
          setShowHud((v) => !v);
          break;
        case 'g':
        case 'G':
          if (!pdfOriginalOpen) toggleAutoScroll();
          break;
        case 't':
        case 'T':
          setActivePanel((p) => (p === 'toc' ? 'none' : 'toc'));
          break;
        case 'n':
        case 'N':
          setActivePanel((p) => (p === 'notes' ? 'none' : 'notes'));
          break;
        case 'a':
        case 'A':
          setActivePanel((p) => (p === 'appearance' ? 'none' : 'appearance'));
          break;
        case 'd':
        case 'D':
          onUpdateSettings({ theme: isDark ? 'light' : 'dark' });
          break;
        case 'm':
        case 'M':
          if (!pdfOriginalOpen) cycleReadingMode();
          break;
        case 'r':
        case 'R':
          if (!pdfOriginalOpen || hasOriginalPdfText) startAtReadingPosition();
          break;
        case 'i':
        case 'I':
          if (onOpenAgentDrawer) {
            onOpenAgentDrawer({ bookId: book.id });
          } else {
            setActivePanel((p) => (p === 'ai' ? 'none' : 'ai'));
          }
          break;
        case 'o':
        case 'O':
          setActivePanel((p) => (p === 'mindmap' ? 'none' : 'mindmap'));
          break;
        case 'b':
        case 'B':
          handleToggleBookmark();
          break;
        case 'f':
        case 'F':
          toggleFullscreen();
          break;
        case '?':
          setActivePanel((p) => (p === 'shortcuts' ? 'none' : 'shortcuts'));
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeFootnote,
    activePanel,
    allChapters.length,
    autoScrollActive,
    chapterIndex,
    comicOptions?.direction,
    hasOriginalPdfText,
    cycleReadingMode,
    editingAnnotation,
    jumpToReaderPosition,
    handleToggleBookmark,
    isDark,
    isPaginatedMode,
    leavingScreen,
    nextPageOrChapter,
    returnToBookshelf,
    startAtReadingPosition,
    onUpdateSettings,
    prevPageOrChapter,
    pdfOriginalOpen,
    selectionState,
    toggleAutoScroll,
    toggleFullscreen,
    tocTab,
    turnPdfPage,
  ]);

  const findSelectedMark = () => {
    if (!selectionState) return undefined;
    const targetChapter = selectionState.chapterIndex ?? chapterIndex;
    return annotations.find((item) =>
      item.chapterIndex === targetChapter &&
      item.blockIndex === selectionState.blockIndex &&
      item.translationLanguage === selectionState.translationLanguage &&
      (!selectionState.translationLanguage || item.quote === selectionState.quote) &&
      item.startOffset === selectionState.startOffset &&
      item.endOffset === selectionState.endOffset
    );
  };

  const createMarkFromSelection = (style: HighlightStyle, color: HighlightColor): Annotation | null => {
    if (!selectionState) return null;
    const targetChapterIdx = selectionState.chapterIndex ?? chapterIndex;
    const targetChapter = allChapters[targetChapterIdx] ?? currentChapter;
    if (!targetChapter) return null;
    const now = Date.now();
    return {
      id: uid('anno'),
      bookId: book.id,
      chapterIndex: targetChapterIdx,
      chapterTitle: targetChapter.title,
      blockIndex: selectionState.blockIndex,
      startOffset: selectionState.startOffset,
      endOffset: selectionState.endOffset,
      quote: selectionState.quote,
      ...(selectionState.translationLanguage && { translationLanguage: selectionState.translationLanguage }),
      style,
      color,
      thoughts: [],
      createdAt: now,
      updatedAt: now,
    };
  };

  const clearReaderSelection = () => {
    setSelectionState(null);
    window.getSelection()?.removeAllRanges();
  };

  const handleApplyMark = async (style: HighlightStyle, color: HighlightColor) => {
    if (markingSelection.current) return;
    const existing = editingAnnotation?.annotation ?? findSelectedMark();
    const updated = existing
      ? { ...existing, style, color, updatedAt: Date.now() }
      : createMarkFromSelection(style, color);
    if (!updated) return;
    markingSelection.current = true;
    try {
      await handleUpdateAnnotation(updated);
      setPreferredStyle(style);
      setPreferredColor(color);
      if (editingAnnotation) {
        setEditingAnnotation((current) =>
          current?.annotation.id === updated.id ? { ...current, annotation: updated } : current
        );
      } else {
        clearReaderSelection();
        if (!existing) {
          onToast(style === 'wavy' ? translate("已添加波浪线") : style === 'highlight' ? translate("已添加马克笔高亮") : translate("已添加划线"));
        }
      }
    } catch {
      onToast(translate("笔记保存失败，请重试。"));
    } finally {
      markingSelection.current = false;
    }
  };

  const handleSnapToSentence = () => {
    if (!selectionState || selectionState.spansBlocks) return;
    const snapped = snapOffsetsToSentence(
      selectionState.fullBlockText,
      selectionState.startOffset,
      selectionState.endOffset
    );
    const range = getReaderTextRange(
      readerContentRef.current,
      selectionState.blockIndex,
      snapped.startOffset,
      snapped.endOffset,
      selectionState.translationLanguage,
    );
    const selection = window.getSelection();
    if (!range || !selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
    setSelectionState({
      ...selectionState,
      ...snapped,
      rect: range.getBoundingClientRect(),
    });
    onToast(translate("已智能吸附整句（{length} 字）", { length: snapped.quote.length }));
  };

  const handleOpenWriteThoughtFromToolbar = () => {
    if (markingSelection.current) return;
    const existing = editingAnnotation?.annotation ?? findSelectedMark();
    if (existing) {
      setThoughtDrawerAnnoId(existing.id);
    } else {
      const draft = createMarkFromSelection(preferredStyle, preferredColor);
      if (!draft) return;
      setThoughtDraft(draft);
    }
    setEditingAnnotation(null);
    clearReaderSelection();
  };

  const handleUpdateAnnotation = async (updated: Annotation) => {
    await saveAnnotation(updated);
    setAnnotations((prev) =>
      prev.some((item) => item.id === updated.id)
        ? prev.map((item) => (item.id === updated.id ? updated : item))
        : [...prev, updated]
    );
  };

  const handleSaveLookupTranslation = async (text: string) => {
    if (!lookup?.annotation) return;
    const original = lookup.annotation;
    const annotation = annotations.find(item => item.id === original.id) ?? original;
    // A highlight is anchored to one block. Keep the full quote in the note when the selection spans blocks.
    const content = annotation.quote === lookup.text ? text : `${lookup.text}\n\n${text}`;
    if (annotation.thoughts.some(thought => thought.content === content)) return;
    const now = Date.now();
    await handleUpdateAnnotation({
      ...annotation,
      updatedAt: now,
      thoughts: [...annotation.thoughts, { id: uid('th'), content, createdAt: now, updatedAt: now }],
    });
  };

  const handleDeleteAnnotation = async (id: string) => {
    await deleteAnnotation(id);
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
    setEditingAnnotation(null);
    onToast(translate("已删除划线与想法"));
  };

  const handleSaveAiAsThought = async (content: string, quote?: string, blockIdx?: number) => {
    if (!currentChapter) return;
    const targetBlockIdx =
      blockIdx ?? currentChapter.blocks.findIndex((b) => 'text' in b && b.text.length > 10);
    const targetBlock = currentChapter.blocks[Math.max(0, targetBlockIdx)];
    const fallbackQuote =
      quote ||
      (targetBlock && 'text' in targetBlock ? targetBlock.text.slice(0, 60) : currentChapter.title);
    const now = Date.now();
    const fullText = targetBlock && 'text' in targetBlock ? targetBlock.text : fallbackQuote;
    const start = Math.max(0, fullText.indexOf(fallbackQuote));
    const created: Annotation = {
      id: uid('anno'),
      bookId: book.id,
      chapterIndex,
      chapterTitle: currentChapter.title,
      blockIndex: Math.max(0, targetBlockIdx),
      startOffset: start,
      endOffset: Math.min(fullText.length, start + fallbackQuote.length),
      quote: fallbackQuote,
      style: 'wavy',
      color: 'purple',
      thoughts: [{ id: uid('th'), content, createdAt: now, updatedAt: now, isAi: true }],
      createdAt: now,
      updatedAt: now,
    };
    await saveAnnotation(created);
    setAnnotations((prev) => [...prev, created]);
    onToast(translate("已将 AI 伴读内容存为本书想法"));
  };

  const handleExportBookMarkdown = async () => {
    const md = formatNotesAsMarkdown(book, annotations, bookmarks);
    const result = await saveNativeTextFile(translate("{title}-读书笔记.md", { title: book.title }), md, ['md']);
    if (result === 'cancelled') return;
    if (result === 'unavailable') downloadTextFile(translate("{title}-读书笔记.md", { title: book.title }), md, 'text/markdown;charset=utf-8');
    onToast(translate("已导出 Markdown 读书笔记"));
  };

  const handleScrollFrame = useEffectEvent(() => {
    const container = scrollContainerRef.current;
    if (isPaginatedMode || !container) return;
    if (activeFootnote) setActiveFootnote(null);

    // Seamless continuous chapter promotion as viewport naturally glides across chapter seams.
    if (!pendingJumpRef.current && !pendingPositionRef.current && promotingChapterRef.current === null) {
      const nextEl = nextChapterElRef.current;
      const prevEl = prevChapterElRef.current;
      const article = readerContentRef.current;
      const vpRect = (nextEl || prevEl) ? container.getBoundingClientRect() : undefined;
      if (vpRect && nextEl && chapterIndex < allChapters.length - 1) {
        const nextTop = nextEl.getBoundingClientRect().top;
        if (
          nextTop <= vpRect.top + vpRect.height * 0.35 ||
          (isAtScrollEnd(container) && nextTop < vpRect.bottom - 120)
        ) {
          scrollAnchorRef.current = {
            chapterIndex: chapterIndex + 1,
            offsetFromViewportTop: nextTop - vpRect.top,
          };
          promoteScrollChapter(chapterIndex + 1);
          return;
        }
      }
      if (vpRect && prevEl && article && chapterIndex > 0) {
        const articleTop = article.getBoundingClientRect().top;
        const prevRect = prevEl.getBoundingClientRect();
        if (
          (articleTop >= vpRect.top + vpRect.height * 0.65 && prevRect.bottom > vpRect.top) ||
          isAtScrollStart(container)
        ) {
          scrollAnchorRef.current = {
            chapterIndex: chapterIndex - 1,
            offsetFromViewportTop: prevRect.top - vpRect.top,
          };
          promoteScrollChapter(chapterIndex - 1);
          return;
        }
      }
    }

    finishScrollSave();
    const targetChapter = chapterIndex;
    pendingScrollSaveRef.current = {
      timer: window.setTimeout(() => finishScrollSave(true), 350),
      save: () => {
        const el = scrollContainerRef.current;
        if (el) {
          persistProgress(targetChapter, getScrollRatio(el, readerContentRef.current), findVisibleNarrationPosition()?.blockIndex);
          // Detect whether the user manually scrolled away from or back to the active narration highlight.
          if (
            isAudioPlayingForThisBook &&
            audioChapterIndex === targetChapter &&
            performance.now() - lastAutoFollowScrollAtRef.current > 850
          ) {
            const root = readerContentRef.current;
            const activeRange = activeTtsRangeRef.current?.startContainer.isConnected ? activeTtsRangeRef.current : null;
            const mark = root?.querySelector<HTMLElement>('[data-tts-highlight="true"]') ??
              activeRange ??
              (audioActiveBlockIndex !== null ? root?.querySelector<HTMLElement>(`[data-block-idx="${audioActiveBlockIndex}"]`) : null);
            if (mark) {
              const vpRect = el.getBoundingClientRect();
              const mRect = mark.getBoundingClientRect();
              const visible = mRect.bottom > vpRect.top - 80 && mRect.top < vpRect.bottom + 80;
              audioFollowActiveRef.current = visible;
            }
          }
        }
      },
    };
  });

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (isPaginatedMode || pdfOriginalOpen || !container) return;
    let frame = 0;
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(() => {
        frame = 0;
        handleScrollFrame();
      });
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [isPaginatedMode, pdfOriginalOpen]);

  const handleScrollSurfaceClick = useCallback((event: React.MouseEvent) => {
    if (isReadingSurfaceTap(event.target)) setShowHud(visible => !visible);
  }, []);

  // The reading surface keeps the same tap zones while narration is active.
  const handleReadingSurfaceClick = (e: React.MouseEvent<HTMLDivElement>) => {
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
  };

  const isPointOverTextGlyph = (clientX: number, clientY: number): boolean => {
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    let node: Node | null = null;
    let offset = 0;
    if (typeof doc.caretRangeFromPoint === 'function') {
      const range = doc.caretRangeFromPoint(clientX, clientY);
      if (range) {
        node = range.startContainer;
        offset = range.startOffset;
      }
    } else if (typeof doc.caretPositionFromPoint === 'function') {
      const pos = doc.caretPositionFromPoint(clientX, clientY);
      if (pos) {
        node = pos.offsetNode;
        offset = pos.offset;
      }
    }
    if (!node || node.nodeType !== Node.TEXT_NODE) return false;
    const text = node.textContent ?? '';
    if (!text.trim()) return false;
    const len = text.length;
    const probes = [
      Math.max(0, Math.min(len - 1, offset)),
      Math.max(0, Math.min(len - 1, offset - 1)),
    ];
    for (const idx of probes) {
      const charRange = document.createRange();
      charRange.setStart(node, idx);
      charRange.setEnd(node, Math.min(len, idx + 1));
      const r = charRange.getBoundingClientRect();
      if (
        r.width > 0 &&
        r.height > 0 &&
        clientX >= r.left - 4 &&
        clientX <= r.right + 4 &&
        clientY >= r.top - 4 &&
        clientY <= r.bottom + 4
      ) {
        return true;
      }
    }
    return false;
  };

  const shouldArmMousePageDrag = (clientX: number, clientY: number, target: HTMLElement, shiftKey: boolean) => {
    if (!isPaginatedMode || activePanel !== 'none' || shiftKey) return false;
    if (target.closest('button, a, input, select, textarea, [data-annotation-id], [data-footnote-idx]') ||
      (!comicEnabled && target.closest('img'))) return false;
    if (isPointOverTextGlyph(clientX, clientY)) return false;
    const sheet = pagedSheetRef.current;
    if (!sheet) return false;
    const rect = sheet.getBoundingClientRect();
    if (!rect.width) return false;
    const relX = (clientX - rect.left) / rect.width;
    if (relX < 0.24 || relX > 0.76) return true;
    if (isTwoColumnSpread && Math.abs(relX - 0.5) < 0.045) return true;
    return true;
  };

  const cancelPointerDrag = () => {
    pointerDragRef.current?.cleanup?.();
    pointerDragRef.current?.paper?.release(false);
    pointerDragRef.current = null;
    document.documentElement.classList.remove('plip-paper-dragging');
  };

  const computePhysicalDragWidth = (sheetWidth: number) => Math.max(220, sheetWidth);

  const handlePagedMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (shouldArmMousePageDrag(e.clientX, e.clientY, e.target as HTMLElement, e.shiftKey)) {
      // Prevent WebKit/Chromium native text selection from hijacking page drag while keeping click events intact.
      e.preventDefault();
    }
  };

  const handlePagedPointerMoveNative = useEffectEvent((e: PointerEvent) => {
    const start = pointerDragRef.current;
    if (!start || e.pointerId !== start.id) return;
    if (activePanel !== 'none' || !(e.buttons & 1)) {
      cancelPointerDrag();
      return;
    }
    const now = performance.now();
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    const horizontal = Math.abs(dx);
    const vertical = Math.abs(dy);
    if (!start.axis && Math.max(horizontal, vertical) >= 4) {
      if (vertical > horizontal * 1.35) {
        start.axis = 'vertical';
        start.cleanup?.();
        pointerDragRef.current = null;
        return;
      }
      start.axis = 'horizontal';
      start.direction = dx < 0 ? 'next' : 'prev';
      document.documentElement.classList.add('plip-paper-dragging');
      window.getSelection()?.removeAllRanges();
      start.paper = startInteractivePageDrag(start.direction, e.clientY);
    }
    if (start.axis === 'horizontal') {
      const dt = Math.max(4, now - start.lastTime);
      const stepSigned = start.direction === 'next' ? -(e.clientX - start.lastX) : (e.clientX - start.lastX);
      start.velocity = start.velocity * 0.45 + (stepSigned / dt) * 0.55;
      start.lastX = e.clientX;
      start.lastTime = now;
      const dragWidth = computePhysicalDragWidth(start.sheetWidth);
      const signed = start.direction === 'next' ? -dx : dx;
      start.paper?.move(Math.max(0, signed / dragWidth), e.clientY);
    }
  });

  const handlePagedPointerUpNative = useEffectEvent((e: PointerEvent) => {
    const start = pointerDragRef.current;
    if (!start || e.pointerId !== start.id) return;
    start.cleanup?.();
    pointerDragRef.current = null;
    document.documentElement.classList.remove('plip-paper-dragging');
    if (start.axis !== 'horizontal' || activePanel !== 'none') {
      start.paper?.release(false);
      return;
    }
    const dx = e.clientX - start.x;
    const dir: 'next' | 'prev' = dx < 0 ? 'next' : 'prev';
    const dragWidth = computePhysicalDragWidth(start.sheetWidth);
    const progress = Math.max(0, (start.direction === 'next' ? -dx : dx) / dragWidth);
    const releaseVel = Math.max(0, start.velocity);
    const fastFlick = Math.abs(dx) >= 20 && (releaseVel > 0.32 || Math.abs(dx) / Math.max(1, performance.now() - start.time) > 0.42);
    const commit = (!start.direction || start.direction === dir) && (progress >= 0.16 || (fastFlick && start.velocity >= -0.05));
    start.paper?.move(start.direction === dir ? progress : 0, e.clientY);
    const useDrag = start.paper?.release(commit, releaseVel) ?? false;
    swipeClickUntil.current = performance.now() + 300;
    if (commit) {
      if (isPageBoundary(dir)) {
        bouncePaperBoundary(pagedSheetRef.current, dir);
      } else if (pageDirection(dir) === 'next') {
        nextPageOrChapter(e.clientY, useDrag);
      } else {
        prevPageOrChapter(e.clientY, useDrag);
      }
    }
  });

  const handlePagedPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    const sheet = pagedSheetRef.current;
    if (!sheet) return;
    if (!shouldArmMousePageDrag(e.clientX, e.clientY, e.target as HTMLElement, e.shiftKey)) return;
    const rect = sheet.getBoundingClientRect();
    if (!rect.width) return;
    cancelPointerDrag();
    const now = performance.now();
    const onMove = (ev: PointerEvent) => handlePagedPointerMoveNative(ev);
    const onUp = (ev: PointerEvent) => handlePagedPointerUpNative(ev);
    const onCancel = () => cancelPointerDrag();
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
    };
    pointerDragRef.current = {
      x: e.clientX,
      y: e.clientY,
      lastX: e.clientX,
      lastTime: now,
      velocity: 0,
      id: e.pointerId,
      time: now,
      sheetWidth: rect.width,
      cleanup,
    };
  };

  const cancelTouch = () => {
    touchStartRef.current?.paper?.release(false);
    touchStartRef.current = null;
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    cancelTouch();
    swipeClickUntil.current = 0;
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (isPaginatedMode && (isIosReaderBackEdge(touch.clientX) ||
      (e.target as HTMLElement).closest('button, input, select, textarea'))) return;
    touchStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      id: touch.identifier,
      time: performance.now(),
    };
  };

  const handlePagedTouchMove = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    if (!start) return;
    const touch = e.touches[0];
    if (e.touches.length !== 1 || touch.identifier !== start.id || activePanel !== 'none') {
      cancelTouch();
      return;
    }
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      cancelTouch();
      return;
    }
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (!start.direction) {
      const direction = readerSwipeDirection(dx, dy);
      if (!direction) return;
      start.direction = direction;
      start.paper = startInteractivePageDrag(direction, start.y);
    }
    if (!start.paper) return;
    const sheetWidth = viewportMetrics.width || pagedSheetRef.current?.clientWidth || 400;
    const dragWidth = computePhysicalDragWidth(sheetWidth);
    start.paper.move((start.direction === 'next' ? -dx : dx) / dragWidth, touch.clientY);
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start) return;
    const touch = Array.from(e.changedTouches).find(touch => touch.identifier === start.id);
    if (!touch || e.touches.length > 0 || activePanel !== 'none') {
      start.paper?.release(false);
      return;
    }
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const container = scrollContainerRef.current;

    if (!start.direction && Math.abs(dy) > Math.abs(dx) * 1.6) {
      // In scroll mode, pull-to-bookmark is available at the beginning of the book.
      if (dy > 80 && (isPaginatedMode || (chapterIndex === 0 && isAtScrollStart(container)))) {
        handleToggleBookmark();
        return;
      }
    }

    const elapsed = performance.now() - start.time;
    const dir = isPaginatedMode ? completedReaderSwipe(dx, dy, elapsed) : undefined;
    const commit = dir !== undefined && (!start.direction || start.direction === dir) &&
      (window.getSelection()?.isCollapsed ?? true);
    const sheetWidth = viewportMetrics.width || pagedSheetRef.current?.clientWidth || 400;
    const dragWidth = computePhysicalDragWidth(sheetWidth);
    const touchVelocity = Math.abs(dx) / Math.max(1, elapsed);
    const progress = Math.max(0, start.direction === 'next' ? -dx : dx) / dragWidth;
    start.paper?.move(progress, touch.clientY);
    const useDrag = start.paper?.release(commit, touchVelocity) ?? false;
    if (commit || start.direction) {
      swipeClickUntil.current = performance.now() + 300;
    }
    if (commit) {
      if (isPageBoundary(dir)) bouncePaperBoundary(pagedSheetRef.current, dir);
      else if (pageDirection(dir) === 'next') nextPageOrChapter(touch.clientY, useDrag);
      else prevPageOrChapter(touch.clientY, useDrag);
    }
  };

  const fontClass = `plip-font-${settings.fontFamily}`;

  const hasCurrentChapterBookmark = bookmarks.some((b) => b.chapterIndex === chapterIndex && (!comic || b.blockIndex === comic.blockIndex));
  const activeToolbarRect = selectionState?.rect ?? editingAnnotation?.rect ?? null;
  const activeQuoteText = selectionState?.quote ?? editingAnnotation?.annotation.quote ?? '';
  const activeTranslationLanguage = selectionState?.translationLanguage ?? editingAnnotation?.annotation.translationLanguage;
  const activeBlockIndexForSelection =
    selectionState?.blockIndex ?? editingAnnotation?.annotation.blockIndex ?? 0;
  const activeSelection = selectionState ?? editingAnnotation?.annotation;

  useEffect(() => {
    if (!activeSelection?.translationLanguage) return;
    if (activeSelection.translationLanguage !== translation.language ||
      inlineParagraphs?.[activeSelection.blockIndex]?.slice(activeSelection.startOffset, activeSelection.endOffset) !== activeSelection.quote) {
      setSelectionState(null);
      setEditingAnnotation(null);
    }
  }, [activeSelection, inlineParagraphs, translation.language]);

  const getLiveSelectionRect = useCallback((): DOMRect | null => {
    if (editingAnnotation) {
      const marks = readerContentRef.current?.querySelectorAll<HTMLElement>(
        `[data-annotation-id="${editingAnnotation.annotation.id}"]`
      );
      if (marks && marks.length > 0) {
        let top = Infinity;
        let left = Infinity;
        let right = -Infinity;
        let bottom = -Infinity;
        marks.forEach((mark) => {
          const r = mark.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return;
          top = Math.min(top, r.top);
          left = Math.min(left, r.left);
          right = Math.max(right, r.right);
          bottom = Math.max(bottom, r.bottom);
        });
        if (Number.isFinite(top)) {
          return new DOMRect(left, top, right - left, bottom - top);
        }
      }
      return null;
    }
    if (selectionState) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        if (readerContentRef.current?.contains(range.commonAncestorContainer)) {
          const r = range.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) return r;
        }
      }
      const blockEl = getReaderTextBlock(readerContentRef.current, selectionState.blockIndex, selectionState.translationLanguage);
      if (blockEl) return blockEl.getBoundingClientRect();
    }
    return null;
  }, [editingAnnotation, selectionState]);

  const handleClickAnnotation = useCallback((anno: Annotation, rect: DOMRect) => {
    setSelectionState(null);
    setActiveFootnote(null);
    setEditingAnnotation({ annotation: anno, rect });
  }, []);

  const handleOpenThought = useCallback((anno: Annotation) => {
    setSelectionState(null);
    setEditingAnnotation(null);
    setThoughtDrawerAnnoId(anno.id);
  }, []);

  const handleClickFootnote = useCallback((note: InlineFootnote, rect: DOMRect) => {
    setSelectionState(null);
    setEditingAnnotation(null);
    setActiveFootnote({ note, rect });
  }, []);

  const { zhConvert, showInlineThoughts, paragraphSpacing, letterSpacing, textIndent, justify } = settings;
  const blockFormatting = useMemo<BlockFormatting>(() => ({
    zhConvert, showInlineThoughts, paragraphSpacing, letterSpacing, textIndent, justify,
  }), [zhConvert, showInlineThoughts, paragraphSpacing, letterSpacing, textIndent, justify]);
  const locale = useLocale();
  const blockLabels = useMemo<ReaderBlockLabels>(() => ({
    previewImage: translate('双击查看或保存图片'),
    openFootnote: translate('点击查看注释浮窗'),
    footnote: translate('注'),
    viewThoughts: (length) => translate('查看 {length} 条想法', { length }),
  }), [locale]);

  const useNativeHighlights = supportsCustomHighlightApi();
  const fallbackSearchQuery = useNativeHighlights ? '' : searchQuery;

  const renderBlock = useCallback((
    block: BookBlock,
    bIdx: number,
    isFlashing = false,
    narration?: { language: TranslationLanguage | null; sentence: string | null; startOffset: number | null },
    collapseNewlines = false,
    textOverride?: string,
    skipTranslation = false,
    extraBlockIndices?: number[],
  ) => {
    if (textOverride !== undefined && 'text' in block) block = { ...block, text: textOverride } as BookBlock;
    const key = `${chapterIndex}-${bIdx}`;
    if (block.type === 'image') return (
      <ReaderImage
        key={key}
        block={block}
        blockIndex={bIdx}
        isFlashing={isFlashing}
        previewLabel={blockLabels.previewImage}
        onClickImage={openImagePreview}
      />
    );
    const translatedParagraph = skipTranslation ? undefined : inlineParagraphs?.[bIdx];
    const highlightsSource = Boolean(narration && !narration.language);
    const highlightsTranslation = narration?.language === translation.language;
    return (
      <React.Fragment key={key}>
        <BlockRenderer
          block={block}
          blockIndex={bIdx}
          annotations={chapterAnnotationsByBlock.get(bIdx) ?? EMPTY_ANNOTATIONS}
          settings={blockFormatting}
          labels={blockLabels}
          isTtsActive={highlightsSource && !useNativeHighlights}
          ttsActiveSentenceText={highlightsSource && !useNativeHighlights ? narration?.sentence ?? null : null}
          ttsActiveSentenceOffset={highlightsSource && !useNativeHighlights ? narration?.startOffset ?? null : null}
          isFlashing={isFlashing}
          hasTranslation={skipTranslation || Boolean(translatedParagraph)}
          forceLeftAlign={skipTranslation}
          searchHighlight={fallbackSearchQuery}
          extraBlockIndices={extraBlockIndices}
          onClickAnnotation={handleClickAnnotation}
          onOpenThought={handleOpenThought}
          onClickFootnote={handleClickFootnote}
        />
        {translatedParagraph && (
          <TranslatedParagraph
            text={translatedParagraph}
            blockIndex={bIdx}
            language={translation.language}
            annotations={chapterAnnotationsByBlock.get(annotationBlockKey(bIdx, translation.language)) ?? EMPTY_ANNOTATIONS}
            paragraphSpacing={blockFormatting.paragraphSpacing}
            showInlineThoughts={blockFormatting.showInlineThoughts}
            collapseNewlines={collapseNewlines}
            isNarrated={highlightsTranslation && !useNativeHighlights}
            ttsActiveSentenceText={highlightsTranslation && !useNativeHighlights ? narration?.sentence ?? null : null}
            ttsActiveSentenceOffset={highlightsTranslation && !useNativeHighlights ? narration?.startOffset ?? null : null}
            labels={blockLabels}
            onClickAnnotation={handleClickAnnotation}
            onOpenThought={handleOpenThought}
          />
        )}
      </React.Fragment>
    );
  }, [
    chapterIndex, chapterAnnotationsByBlock, blockFormatting, blockLabels, fallbackSearchQuery, useNativeHighlights, openImagePreview, translation.language, inlineParagraphs,
    handleClickAnnotation, handleOpenThought, handleClickFootnote,
  ]);
  const chapterBlocks = currentChapter?.blocks;
  const baseBlocks = useMemo(() => chapterBlocks?.map((block, index) => renderBlock(block, index)), [chapterBlocks, renderBlock]);
  const narratedBlock = audioChapterIndex === chapterIndex && (isAudioPlayingForThisBook || isAudioPausedForThisBook)
    ? audioActiveBlockIndex : null;
  const renderedBlocks = useMemo(() => {
    const activeDomNarrationBlock = useNativeHighlights ? null : narratedBlock;
    if (!baseBlocks || !chapterBlocks || (activeDomNarrationBlock === null && flashingBlock === null)) return baseBlocks;
    const blocks = baseBlocks.slice();
    // Reuse the other React elements when narration or a jump changes one paragraph.
    for (const index of new Set([activeDomNarrationBlock, flashingBlock])) {
      if (index === null || !chapterBlocks[index]) continue;
      const narration = index === activeDomNarrationBlock
        ? { language: audioTranslationLanguage ?? null, sentence: audioSentenceText, startOffset: audioSentenceStartOffset }
        : undefined;
      blocks[index] = renderBlock(chapterBlocks[index], index, index === flashingBlock, narration);
    }
    return blocks;
  }, [audioSentenceStartOffset, audioSentenceText, audioTranslationLanguage, baseBlocks, chapterBlocks, flashingBlock, narratedBlock, renderBlock, useNativeHighlights]);

  // Group long scroll-mode chapters into content-visibility chunks (skipping the first fold and active blocks).
  const scrollBlocks = useMemo(() => {
    if (!renderedBlocks || isPaginatedMode || renderedBlocks.length <= 48) return renderedBlocks;
    const CHUNK_SIZE = 24;
    const out: React.ReactNode[] = [];
    for (let start = 0; start < renderedBlocks.length; start += CHUNK_SIZE) {
      const end = Math.min(renderedBlocks.length, start + CHUNK_SIZE);
      const chunkIdx = start / CHUNK_SIZE;
      const hasActive =
        (narratedBlock !== null && narratedBlock >= start && narratedBlock < end) ||
        (flashingBlock !== null && flashingBlock >= start && flashingBlock < end);
      const slice = renderedBlocks.slice(start, end);
      if (chunkIdx < 2 || hasActive) {
        out.push(<React.Fragment key={`eager-${chapterIndex}-${chunkIdx}`}>{slice}</React.Fragment>);
      } else {
        out.push(
          <div key={`chunk-${chapterIndex}-${chunkIdx}`} className="plip-reader-chunk">
            {slice}
          </div>
        );
      }
    }
    return out;
  }, [renderedBlocks, isPaginatedMode, narratedBlock, flashingBlock, chapterIndex]);

  // Native CSS Custom Highlight API: zero-DOM-mutation search highlights.
  useEffect(() => {
    if (!useNativeHighlights) return;
    const query = searchQuery.trim();
    const root = readerContentRef.current;
    if (!query || !root) {
      clearCustomHighlight('plip-search');
      return;
    }
    const foldedQuery = foldSearchText(query);
    if (!foldedQuery) {
      clearCustomHighlight('plip-search');
      return;
    }
    const ranges: Range[] = [];
    const blockEls = root.querySelectorAll<HTMLElement>('[data-block-idx][data-plain-text]');
    for (const el of blockEls) {
      const plain = el.dataset.plainText;
      if (!plain) continue;
      const matches = Array.from(findSearchRanges(plain, foldedQuery));
      if (matches.length > 0) {
        ranges.push(...buildRangesInBlock(el, matches));
      }
    }
    setCustomHighlight('plip-search', ranges);
    return () => clearCustomHighlight('plip-search');
  }, [useNativeHighlights, searchQuery, chapterIndex, renderedBlocks]);

  // Native CSS Custom Highlight API: zero-DOM-mutation TTS sentence follow highlight.
  useEffect(() => {
    if (!useNativeHighlights) return;
    const root = readerContentRef.current;
    if (narratedBlock === null || !audioSentenceText || !root) {
      activeTtsRangeRef.current = null;
      clearCustomHighlight('plip-tts-sentence');
      return;
    }
    const targetEl = getReaderTextBlock(root, narratedBlock, audioTranslationLanguage ?? undefined);
    const plain = targetEl?.dataset.plainText;
    if (!targetEl || !plain) {
      activeTtsRangeRef.current = null;
      clearCustomHighlight('plip-tts-sentence');
      return;
    }
    const sentenceToMatch = audioTranslationLanguage
      ? audioSentenceText
      : convertZhText(audioSentenceText, settings.zhConvert);
    const match = findTtsSentenceRange(plain, sentenceToMatch, audioSentenceStartOffset);
    if (!match) {
      activeTtsRangeRef.current = null;
      clearCustomHighlight('plip-tts-sentence');
      return;
    }
    const ranges = buildRangesInBlock(targetEl, [match]);
    activeTtsRangeRef.current = ranges[0] ?? null;
    setCustomHighlight('plip-tts-sentence', ranges);
    return () => {
      activeTtsRangeRef.current = null;
      clearCustomHighlight('plip-tts-sentence');
    };
  }, [useNativeHighlights, narratedBlock, audioSentenceText, audioSentenceStartOffset, audioTranslationLanguage, settings.zhConvert, chapterIndex, renderedBlocks]);

  // Preload & async-decode upcoming illustrations/comic pages to prevent white flashes on turn.
  useEffect(() => {
    if (!chapterBlocks?.length) return;
    const srcs: string[] = [];
    for (const b of chapterBlocks) {
      if (b.type === 'image' && b.src) {
        srcs.push(b.src);
        if (srcs.length >= 3) break;
      }
    }
    const nextCh = allChapters[chapterIndex + 1];
    if (nextCh) {
      const firstImg = nextCh.blocks.find((b) => b.type === 'image');
      if (firstImg && firstImg.type === 'image' && firstImg.src) {
        srcs.push(firstImg.src);
      }
    }
    if (!srcs.length) return;
    const preloaded: HTMLImageElement[] = [];
    for (const src of srcs) {
      const img = new Image();
      img.decoding = 'async';
      img.src = src;
      void img.decode?.().catch(() => {});
      preloaded.push(img);
    }
    return () => {
      preloaded.length = 0;
    };
  }, [chapterBlocks, allChapters, chapterIndex]);

  // Language-aware reading speed (CJK ~380 chars/min, Latin ~1,150 chars/min ≈ 210 wpm).
  const chapterReadingMinutes = useMemo(() => {
    if (!currentChapter || currentChapter.charCount <= 0) return 0;
    let cjk = 0;
    let total = 0;
    for (const block of currentChapter.blocks) {
      if (!('text' in block) || !block.text) continue;
      for (const ch of block.text) {
        if (ch >= '\u4e00' && ch <= '\u9fff') cjk++;
        total++;
        if (total >= 600) break;
      }
      if (total >= 600) break;
    }
    const cjkRatio = total > 0 ? cjk / total : 0.5;
    const charsPerMin = cjkRatio * 380 + (1 - cjkRatio) * 1150;
    return currentChapter.charCount / Math.max(300, charsPerMin);
  }, [currentChapter]);

  const modeIcon =
    settings.readingMode === 'dual'
      ? Columns2
      : settings.readingMode === 'paged'
      ? BookOpen
      : ScrollText;

  const dockButtons = [
    {
      id: 'toc',
      label: translate("目录"),
      icon: List,
      active: tocTab !== null,
      onClick: () => setActivePanel(tocTab ? 'none' : 'toc'),
    },
    {
      id: 'notes',
      label: translate("笔记与想法"),
      icon: Highlighter,
      badge: annotations.length > 0 ? annotations.length : undefined,
      active: activePanel === 'notes',
      onClick: () => setActivePanel((p) => (p === 'notes' ? 'none' : 'notes')),
    },
    {
      id: 'appearance',
      label: translate("排版、亮度、翻页与繁简"),
      icon: Type,
      active: activePanel === 'appearance',
      onClick: () => setActivePanel((p) => (p === 'appearance' ? 'none' : 'appearance')),
    },
    {
      id: 'theme',
      label: isDark ? translate("切换日间模式") : translate("切换深色模式"),
      icon: isDark ? Sun : Moon,
      active: false,
      onClick: () =>
        onUpdateSettings({ theme: isDark ? 'light' : 'dark' }),
    },
    {
      id: 'mode',
      label: translate("切换 单页 / 双栏 / 滚动"),
      icon: modeIcon,
      active: settings.readingMode !== 'scroll',
      onClick: cycleReadingMode,
    },
    {
      id: 'autoscroll',
      label: autoScrollActive ? translate("停止自动翻页") : translate("开启自动翻页"),
      icon: autoScrollActive ? Pause : AutoPageTurn,
      active: autoScrollActive,
      onClick: toggleAutoScroll,
    },
    {
      id: 'tts',
      label: translate("AI 听书"),
      icon: Headphones,
      active: isAudioPlayingForThisBook,
      onClick: handleListenButton,
    },
    {
      id: 'ai',
      label: translate("AI 问书"),
      icon: Sparkles,
      active: activePanel === 'ai',
      onClick: () => {
        if (onOpenAgentDrawer) {
          onOpenAgentDrawer({ bookId: book.id });
        } else {
          setActivePanel((p) => (p === 'ai' ? 'none' : 'ai'));
        }
      },
    },
    {
      id: 'search',
      label: translate("全书搜索"),
      icon: Search,
      active: activePanel === 'search',
      onClick: () => setActivePanel((p) => (p === 'search' ? 'none' : 'search')),
    },
    {
      id: 'bookmark',
      label: hasCurrentChapterBookmark ? translate("撕下本章书签") : translate("夹入本章书签"),
      icon: BookmarkIcon,
      active: hasCurrentChapterBookmark,
      onClick: handleToggleBookmark,
    },
    {
      id: 'fullscreen',
      label: isFullscreen ? translate("退出全屏") : translate("沉浸全屏"),
      icon: isFullscreen ? Minimize2 : Maximize2,
      active: isFullscreen,
      onClick: toggleFullscreen,
    },
    {
      id: 'shortcuts',
      label: translate("快捷键说明"),
      icon: Keyboard,
      active: activePanel === 'shortcuts',
      onClick: () => setActivePanel((p) => (p === 'shortcuts' ? 'none' : 'shortcuts')),
    },
  ].filter(button => !pdfOriginalOpen || (
    button.id !== 'mode' && button.id !== 'autoscroll' && (button.id !== 'tts' || hasOriginalPdfText)
  ));

  const navIndex = pdfOriginalOpen ? (pdfPageInfo?.page ?? 1) - 1 : comic?.pageIndex ?? chapterIndex;
  const navCount = pdfOriginalOpen ? pdfPageInfo?.count ?? 0 : comic?.pageCount ?? allChapters.length;
  const isPageNavigation = pdfOriginalOpen || Boolean(comic);
  const bottomPopoverPosition = showHud
    ? (hasMiniPlayer ? 'bottom-36 pointer-fine:md:bottom-36' : 'bottom-28 pointer-fine:md:bottom-20')
    : 'bottom-12';
  const undoJumpBottom = showHud && bottomHudHeight > 0
    ? bottomHudHeight + 12
    : 'max(48px, calc(var(--plip-safe-bottom) + 16px))';
  const navPreview = scrubPreviewChapter ?? navIndex;
  const pageLabel = translate("第 {page} / {total} 页", { page: navPreview + 1, total: navCount });
  const setNavIndex = (next: number, recordUndo = false) => {
    if (pdfOriginalOpen) setPdfPageRequest(() => () => next + 1);
    else if (comic) {
      const previous = recordUndo ? comic.getPosition() : undefined;
      comic.jumpToPage(next);
      rememberComicJump(previous);
    } else goToChapter(next, { recordUndo });
  };
  const stepNav = (step: number) => {
    if (pdfOriginalOpen) turnPdfPage(step);
    else if (comic?.mode === 'strip') comic.movePage(step > 0 ? 'next' : 'prev');
    else if (comic) {
      if (step > 0) nextPageOrChapter();
      else prevPageOrChapter();
    } else setNavIndex(navIndex + step);
  };
  const atNavStart = (pdfOriginalOpen ? navIndex : comic?.firstPageIndex ?? navIndex) <= 0;
  const atNavEnd = (pdfOriginalOpen ? navIndex : comic?.lastPageIndex ?? navIndex) >= navCount - 1;
  const pagedEdgeArrows = (
    <>
      <button
        onClick={() => comicRtl ? nextPageOrChapter() : prevPageOrChapter()}
        title={translate(comicRtl ? "下一页" : "上一页")}
        disabled={Boolean(comic) && (comicRtl ? atNavEnd : atNavStart)}
        className="hidden pointer-fine:lg:flex absolute left-[max(0.625rem,env(safe-area-inset-left,0px))] lg:left-[max(0.75rem,env(safe-area-inset-left,0px))] top-1/2 z-30 -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)]/80 text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
      >
        <ChevronLeft className="h-5 w-5" />
      </button>
      <button
        onClick={() => comicRtl ? prevPageOrChapter() : nextPageOrChapter()}
        title={translate(comicRtl ? "上一页" : "下一页")}
        disabled={Boolean(comic) && (comicRtl ? atNavStart : atNavEnd)}
        className="hidden pointer-fine:lg:flex absolute right-[max(3.5rem,calc(env(safe-area-inset-right,0px)+3.5rem))] lg:right-[max(3.75rem,calc(env(safe-area-inset-right,0px)+3.75rem))] top-1/2 z-30 -translate-y-1/2 h-10 w-10 items-center justify-center rounded-full bg-[var(--plip-surface)]/80 text-[var(--plip-ink-soft)] opacity-25 hover:opacity-100 shadow-[var(--plip-shadow)] transition hover:scale-105 hover:text-[var(--plip-accent)] cursor-pointer disabled:invisible"
      >
        <ChevronRight className="h-5 w-5" />
      </button>
    </>
  );

  const fullHeightComic = Boolean(comic) && isIosDevice();
  const pagedPadding = fullHeightComic
    ? ''
    : `pt-[max(calc(env(safe-area-inset-top,0px)+34px),36px)] sm:pt-[max(calc(env(safe-area-inset-top,0px)+40px),44px)] ${
        macOverlayTitlebar ? 'pointer-fine:pt-14' : ''
      } pb-[max(calc(var(--plip-safe-bottom)+30px),34px)] sm:pb-[max(calc(var(--plip-safe-bottom)+34px),38px)]`;

  const renderComicSurface = () => comic && (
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
        onToggleControls={() => setShowHud(value => !value)}
        onPreview={(image) => openImagePreview(image.src, image.caption)}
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
  );

  const comicStatus = comic && !showHud && (
    <div className="pointer-events-none absolute inset-x-0 bottom-[max(8px,var(--plip-safe-bottom))] z-20 flex items-center justify-between gap-2 pl-[max(20px,env(safe-area-inset-left,0px))] pr-[max(20px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)] select-none">
      <span className="flex items-center gap-2">
        <ReaderClock />
        <span aria-hidden="true">·</span>
        {translate("第 {page} / {total} 页", { page: comic.pageIndex + 1, total: comic.pageCount })}
      </span>
      <span className="tabular-nums">{book.progress.percent.toFixed(1)}%</span>
    </div>
  );

  const brightnessOpacity = Math.max(0, Math.min(0.65, 1 - (settings.brightness ?? 1)));
  const pdfLoading = (
    <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-[var(--plip-ink-soft)]" role="status">
      <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
      {translate("正在打开 PDF 原文件…")}
    </div>
  );

  const resolvedTranslationColor = resolveTranslationTextColor(settings.translationTextColor, settings.theme);
  const readerSurfaceStyle = useMemo(
    () => (resolvedTranslationColor ? { '--plip-translation-color': resolvedTranslationColor } as React.CSSProperties : undefined),
    [resolvedTranslationColor],
  );

  return (
    <div
      ref={readerSurfaceRef}
      style={readerSurfaceStyle}
      className="plip-paper-surface relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-paper)] text-[var(--plip-ink)] transition-colors duration-200"
      onClick={() => {
        if (editingAnnotation) setEditingAnnotation(null);
        if (activeFootnote) setActiveFootnote(null);
      }}
    >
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

      {/* Pull-Down Bookmark Ribbon Feedback */}
      {pullDownPx > 8 && (
        <div
          style={{ transform: `translateY(${Math.min(54, pullDownPx - 20)}px)` }}
          className="plip-safe-x pointer-events-none fixed inset-x-0 top-[env(safe-area-inset-top,0px)] z-40 flex justify-center transition-transform"
        >
          <div className="flex items-center gap-1.5 rounded-full bg-[var(--plip-popover-bg)] px-3.5 py-1.5 text-xs text-white shadow-lg">
            <BookmarkIcon
              className={`h-3.5 w-3.5 ${pullDownPx >= 76 ? 'text-red-400 fill-red-400' : 'text-white/70'}`}
            />
            <span>
              {pullDownPx >= 76
                ? hasCurrentChapterBookmark
                  ? translate("松开撕下本章书签")
                  : translate("松开夹入书签")
                : translate("继续下拉添加书签")}
            </span>
          </div>
        </div>
      )}

      {/* Subtle macOS Drag Strip even when HUD is hidden (so window is always draggable!) */}
      {!showHud && macOverlayTitlebar && !fullHeightComic && (
        <div
          data-tauri-drag-region
          onDoubleClick={() => setShowHud(true)}
          className="absolute top-0 left-0 right-0 z-20 h-7 cursor-default"
        />
      )}

      {/* Immersive Auto-Hide Top Header (iOS Liquid-Glass Blur + Safe-Area Seamless) */}
      <header
        ref={readerHeaderRef}
        data-tauri-drag-region
        inert={!showHud}
        aria-hidden={showHud ? undefined : true}
        className={`plip-reader-chrome absolute top-0 left-0 z-30 border-b border-[var(--plip-border)]/75 bg-[var(--plip-paper)]/88 backdrop-blur-xl backdrop-saturate-150 ${
          foldable.isDuoRightRail
            ? 'right-[env(safe-area-inset-right,84px)] pt-1.5 pl-[max(10px,env(safe-area-inset-left,0px))] sm:pl-[max(20px,env(safe-area-inset-left,0px))]'
            : 'right-0 pt-[env(safe-area-inset-top,0px)] plip-safe-x'
        } ${
          showHud ? 'translate-y-0 opacity-100' : '-translate-y-full opacity-0 pointer-events-none'
        }`}
      >
        <div
          data-tauri-drag-region
          className={`flex h-11 w-full items-center justify-between gap-2 sm:gap-3 px-2.5 sm:px-6 ${
            macOverlayTitlebar ? 'pointer-fine:h-9 pointer-fine:pl-20' : ''
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
            <button
              onClick={returnToBookshelf}
              title={translate("返回书架")}
              aria-label={translate("返回书架")}
              className="flex h-8 shrink-0 items-center gap-1 rounded-full px-2 sm:px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
            >
              <ChevronLeft aria-hidden="true" className="size-3.5" />
              <span className="hidden sm:inline">{translate("书架")}</span>
            </button>
            <div className="h-3.5 w-px bg-[var(--plip-border)] hidden sm:block shrink-0" />
            <span className="text-[12.5px] sm:text-[13px] font-semibold text-[var(--plip-ink)] truncate">
              {book.title}
            </span>
          </div>

          {currentChapter?.title && currentChapter.title.trim() !== book.title.trim() && (
            <div
              data-tauri-drag-region
              className="hidden md:block truncate max-w-md text-xs text-[var(--plip-ink-muted)]"
            >
              {currentChapter.title}
            </div>
          )}

          <div className="flex items-center gap-1.5 sm:gap-2 text-xs text-[var(--plip-ink-muted)] shrink-0">
            {book.format === 'pdf' && (
              <button
                ref={pdfToggleRef}
                type="button"
                aria-label={translate(pdfOriginalOpen ? "切换到电子书" : "切换到 PDF 原文件")}
                disabled={openingPdfOriginal}
                aria-busy={openingPdfOriginal || undefined}
                onClick={pdfOriginalOpen ? closePdfOriginal : () => { void openPdfOriginal(); }}
                className={`shrink-0 cursor-pointer rounded-full px-2.5 py-1.5 text-[11px] font-semibold sm:text-xs ${pdfOriginalOpen
                  ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                  : 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)]'}`}
              >
                {openingPdfOriginal ? <LoaderCircle aria-hidden="true" className="size-3 motion-safe:animate-spin" />
                  : pdfOriginalOpen ? translate("电子书") : "PDF"}
              </button>
            )}
            {canTranslateBook && (!pdfOriginalOpen || hasOriginalPdfText) && (
              <button
                type="button"
                onClick={() => setActivePanel(panel => panel === 'translation' ? 'none' : 'translation')}
                title={translate("阅读翻译")}
                aria-label={translate("阅读翻译")}
                className={`flex h-6 shrink-0 items-center rounded-full px-2.5 text-[11px] font-semibold sm:text-xs cursor-pointer ${
                  translation.visible || activePanel === 'translation'
                    ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
                }`}
              >
                {translate("翻译")}
              </button>
            )}
            {media && mediaEnabled && (
              <>
                <input
                  ref={headerSubtitleInputRef}
                  type="file"
                  accept=".srt,.vtt,.ass,.ssa,text/*"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    void handleHeaderSubtitlePicked(file);
                  }}
                />
                <button
                  type="button"
                  aria-pressed={videoCollapsed}
                  onClick={() => setVideoCollapsed(!videoCollapsed)}
                  className="hidden md:flex h-6 shrink-0 items-center rounded-full px-2.5 text-[11px] font-semibold sm:text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                >
                  {videoCollapsed ? translate("显示视频") : translate("收起视频")}
                </button>
              </>
            )}
            {book.readingSeconds >= 60 && (
              <span className="hidden lg:inline text-[11px]">
                {translate("已读 {duration}", { duration: formatDuration(book.readingSeconds) })}
              </span>
            )}
          </div>
        </div>
      </header>

      {pdfOriginalOpen && (
        <Suspense fallback={pdfLoading}>
          <OriginalPdfView
            book={book}
            allChapters={allChapters}
            annotations={originalPdfAnnotations}
            chapterTitle={currentChapter?.title}
            showHud={showHud}
            inTauri={inTauri}
            initialSource={resumeOriginalOnOpen.current ? initialData.pdfOriginal?.source : undefined}
            getInitialPage={getInitialPdfPage}
            requestedPage={pdfPageRequest}
            onPageChange={handleOriginalPageChange}
            onTurnPage={turnPdfPage}
            onToggleHud={() => setShowHud(value => !value)}
            onClearPage={() => setPdfPageInfo(null)}
            onSelectQuote={(sel) => {
              if (sel) {
                setEditingAnnotation(null);
                setActiveFootnote(null);
                setSelectionState(sel);
              } else {
                setSelectionState(null);
              }
            }}
            onClickAnnotation={handleClickAnnotation}
          />
        </Suspense>
      )}

      <div className={pdfOriginalOpen ? 'invisible absolute inset-0 flex flex-col' : 'contents'} inert={pdfOriginalOpen}>
      {/* Main Reading Stage */}
      {media && mediaEnabled ? (
        <VideoReadingSurface
          controller={media}
          bookTitle={book.title}
          onToggleControls={() => setShowHud(value => !value)}
          controlsVisible={showHud || activePanel !== 'none'}
          collapsed={videoCollapsed}
          onPlaybackStart={onVideoPlaybackStart}
          bookId={book.id}
          onDownloaded={async () => {
            onUpdateBook(book.id, { downloadedVideo: true });
            // The imported transcript is often incomplete; the downloaded
            // video gives us a stable source, so refresh the captions now.
            if (!book.youtubeVideoId) return;
            try {
              const count = await refetchYoutubeSubtitles(book.youtubeVideoId);
              if (count > 0) onToast(translate('字幕已更新：{count} 句', { count }));
            } catch (error) {
              console.warn('post-download subtitle refresh failed', error);
            }
          }}
          onUpdateBook={onUpdateBook}
          onPickSubtitleFile={() => headerSubtitleInputRef.current?.click()}
          addingSubtitle={headerSubtitleParsing}
          contentRef={readerContentRef}
          fontSize={settings.fontSize}
          fontClass={fontClass}
          lineHeight={settings.lineHeight}
          macOverlayTitlebar={macOverlayTitlebar}
          ttsActiveCue={
            audioChapterIndex !== null && audioActiveBlockIndex !== null
              ? { chapterIndex: audioChapterIndex, blockIndex: audioActiveBlockIndex }
              : null
          }
          audioNarrationPlaying={isAudioPlayingForThisBook}
          renderCue={(chapterIdx, blockIdx, mergedText, _isFlashing, blockIndices) => {
            const indices = blockIndices?.length ? blockIndices : [blockIdx];
            const cueBlock = allChapters[chapterIdx]?.blocks[blockIdx];
            if (!cueBlock) return null;
            const narrating = audioChapterIndex === chapterIdx && (isAudioPlayingForThisBook || isAudioPausedForThisBook)
              && indices.includes(audioActiveBlockIndex ?? -1);
            const narration = narrating
              ? { language: audioTranslationLanguage ?? null, sentence: audioSentenceText, startOffset: audioSentenceStartOffset }
              : undefined;
            const cueChapter = allChapters[chapterIdx];
            const chapterTranslation = cueChapter?.id === currentChapter?.id
              ? inlineParagraphs
              : translation.getChapterParagraphs(chapterIdx);
            // Cue translations are single sentences — collapse any hard line
            // breaks from the translation engine so they flow as one line.
            // The ">>" speaker marker is dropped from both sides.
            const rawTranslation = indices
              .map((idx) => chapterTranslation?.[idx])
              .filter((value): value is string => Boolean(value))
              .map((value) => stripSpeakerMarker(value))
              .join(' ')
              .replace(/\s*[\r\n]+\s*/g, ' ')
              .trim();
            // Keep the reader's BlockRenderer pipeline (typography, selection,
            // annotations) but feed it the merged source text.
            return (
              <>
                {renderBlock(cueBlock, blockIdx, false, narration, true, mergedText, true, indices)}
                {rawTranslation && (
                  <p
                    lang={translation.language}
                    dir="auto"
                    data-translation-for={blockIdx}
                    data-ignore-offset="true"
                    className="plip-paragraph-translation"
                  >
                    {rawTranslation}
                  </p>
                )}
              </>
            );
          }}
        />
      ) : comic?.mode === 'strip' ? (
        <div
          data-comic-mode="strip"
          className={`relative flex min-h-0 flex-1 flex-col overflow-hidden ${fullHeightComic ? '' : 'plip-safe-top plip-safe-bottom'}`}
        >
          <div ref={comicViewportRef} className="plip-safe-x relative flex min-h-0 flex-1 overflow-hidden">
            {renderComicSurface()}
          </div>
          {comicStatus}
        </div>
      ) : !isPaginatedMode ? (
        <>
        {/* ==================== FULL-VIEWPORT CONTINUOUS SEAMLESS SCROLL READING MODE ==================== */}
        <div
          ref={scrollContainerRef}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={cancelTouch}
          style={{
            paddingBottom: `calc(var(--plip-safe-bottom) + ${scrollBottomPad}px)`,
            overflowAnchor: 'none',
          }}
          className="plip-page-gutter plip-gutter w-full max-w-full min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none overscroll-y-none touch-pan-y pt-[calc(env(safe-area-inset-top,0px)+52px)]"
        >
          {prevScrollChapter && (
            <section ref={prevChapterElRef} data-scroll-chapter={chapterIndex - 1} aria-label={prevScrollChapter.title} className="w-full max-w-full overflow-x-hidden">
              <AdjacentChapterSection
                chapter={prevScrollChapter}
                chapterIndex={chapterIndex - 1}
                totalChapters={allChapters.length}
                pageWidth={settings.pageWidth}
                fontSize={settings.fontSize}
                lineHeight={settings.lineHeight}
                blockFormatting={blockFormatting}
                labels={blockLabels}
                fontClass={fontClass}
                isNext={false}
                translations={translation.getChapterParagraphs(chapterIndex - 1)}
                translationLanguage={translation.language}
                onClickImage={openImagePreview}
                onClickSurface={handleScrollSurfaceClick}
              />
            </section>
          )}

          <article
            ref={readerContentRef}
            data-scroll-chapter={chapterIndex}
            data-page-width={settings.pageWidth}
            onMouseUp={handleReaderMouseUp}
            onTouchEnd={handleReaderMouseUp}
            onClick={handleScrollSurfaceClick}
            style={{ fontSize: `${settings.fontSize}px`, lineHeight: settings.lineHeight }}
            className={`plip-content plip-reading-width ${fontClass} relative mx-auto min-h-[calc(100dvh-260px)] w-full max-w-full min-w-0 overflow-x-clip py-4 sm:py-6`}
          >
            {chapterIndex > 0 && (
              <span ref={previousChapterBoundaryRef} aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-px" />
            )}
            {/* Refined Silk Swallowtail Bookmark Ribbon (anchored cleanly at top-right with zero overlap) */}
            {hasCurrentChapterBookmark && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleBookmark();
                }}
                aria-label={translate("撕下本章书签")}
                className="group absolute top-0 right-0 z-20 flex flex-col items-end cursor-pointer transition-transform duration-200 hover:translate-y-0.5 focus:outline-none"
              >
                <svg
                  width="20"
                  height="34"
                  viewBox="0 0 20 34"
                  fill="none"
                  aria-hidden="true"
                  className="drop-shadow-[0_3px_6px_rgba(189,39,33,0.32)]"
                >
                  <defs>
                    <linearGradient
                      id="plip-silk-ribbon-scroll"
                      x1="0"
                      y1="0"
                      x2="20"
                      y2="34"
                      gradientUnits="userSpaceOnUse"
                    >
                      <stop offset="0%" stopColor="#F0564C" />
                      <stop offset="58%" stopColor="#DC3A31" />
                      <stop offset="100%" stopColor="#BA2620" />
                    </linearGradient>
                  </defs>
                  <path d="M0 0 H20 V33 L10 25.5 L0 33 Z" fill="url(#plip-silk-ribbon-scroll)" />
                  <path
                    d="M2.5 0 V30.2 M17.5 0 V30.2"
                    stroke="rgba(255,255,255,0.26)"
                    strokeWidth="0.9"
                  />
                  <path d="M10 0 V24.5" stroke="rgba(255,255,255,0.14)" strokeWidth="1.2" />
                </svg>
                <span className="pointer-events-none absolute top-full right-0 mt-1.5 whitespace-nowrap rounded-lg bg-[var(--plip-popover-bg)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--plip-popover-text)] opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100">
                  {translate("点击撕下书签")}
                </span>
              </button>
            )}

            {!showHud && !pdfOriginalOpen && (
              <div
                aria-hidden="true"
                className="pointer-events-none fixed inset-x-0 top-0 z-20 h-[1.5px] bg-transparent"
              >
                <div
                  className="h-full origin-left bg-[var(--plip-accent)]/45 transition-transform duration-150 will-change-transform"
                  style={{ transform: `scaleX(${Math.min(1, Math.max(0, book.progress.percent / 100))})` }}
                />
              </div>
            )}

            <div
              className={`mb-5 flex items-center justify-between gap-2 text-[11px] text-[var(--plip-ink-muted)] font-sans ${
                hasCurrentChapterBookmark ? 'pr-8' : ''
              }`}
            >
              <span className="truncate">{currentChapter?.title}</span>
              <span className="shrink-0 tabular-nums">
                {translate("第 {chapter} / {total} 章 · {percent}%", { chapter: chapterIndex + 1, total: allChapters.length, percent: Math.round(book.progress.percent) })}
                {chapterReadingMinutes >= 1 && (
                  <span className="hidden sm:inline opacity-80">
                    {' · '}
                    {translate("本章余约 {minutes} 分钟", { minutes: Math.max(1, Math.round(chapterReadingMinutes)) })}
                  </span>
                )}
              </span>
            </div>

            {scrollBlocks}

            {chapterIndex < allChapters.length - 1 && (
              <span ref={nextChapterBoundaryRef} aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-px" />
            )}
            {chapterIndex === allChapters.length - 1 && !book.finished && (
              <button
                onClick={markBookFinished}
                className="mx-auto mt-8 flex items-center gap-1.5 rounded-full bg-emerald-500 px-3.5 py-2 font-sans text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-600 cursor-pointer sm:px-5 sm:py-2.5 sm:text-sm"
              >
                <Award className="h-4 w-4" />
                <span>{translate("读完全书")}</span>
              </button>
            )}
          </article>

          {nextScrollChapter && (
            <section ref={nextChapterElRef} data-scroll-chapter={chapterIndex + 1} aria-label={nextScrollChapter.title} className="w-full max-w-full overflow-x-hidden">
              <AdjacentChapterSection
                chapter={nextScrollChapter}
                chapterIndex={chapterIndex + 1}
                totalChapters={allChapters.length}
                pageWidth={settings.pageWidth}
                fontSize={settings.fontSize}
                lineHeight={settings.lineHeight}
                blockFormatting={blockFormatting}
                labels={blockLabels}
                fontClass={fontClass}
                isNext={true}
                translations={translation.getChapterParagraphs(chapterIndex + 1)}
                translationLanguage={translation.language}
                onClickImage={openImagePreview}
                onClickSurface={handleScrollSurfaceClick}
              />
            </section>
          )}
        </div>
        {!showHud && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex items-center justify-between gap-2 bg-gradient-to-t from-[var(--plip-paper)] via-[var(--plip-paper)]/88 to-transparent pt-3 pb-[max(8px,var(--plip-safe-bottom))] pl-[max(16px,env(safe-area-inset-left,0px))] pr-[max(16px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)]/85 select-none sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))]">
            <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
              <ReaderClock />
              <span className="shrink-0 opacity-45">·</span>
              <span className="truncate">{currentChapter?.title}</span>
            </div>
            <span className="shrink-0 font-medium tabular-nums">
              {Math.max(0, Math.min(100, book.progress.percent)).toFixed(1)}%
            </span>
          </div>
        )}
        </>
      ) : (
        /* ==================== FULL-VIEWPORT ADAPTIVE PAGED / DUAL-COLUMN PAPER MODE ==================== */
        <div
          data-comic-mode={comic?.mode}
          className={`relative flex min-h-0 flex-1 flex-col overflow-hidden [touch-action:pinch-zoom] ${imagePages || comic ? 'plip-image-spread-viewport' : ''}`}
          onMouseDown={handlePagedMouseDown}
          onPointerDown={handlePagedPointerDown}
          onTouchStart={handleTouchStart}
          onTouchMove={handlePagedTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={cancelTouch}
          onClickCapture={(event) => {
            if (!event.detail || performance.now() >= swipeClickUntil.current) return;
            swipeClickUntil.current = 0;
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <div
            ref={pagedSheetRef}
            onClick={handleReadingSurfaceClick}
            className="relative flex h-full w-full flex-col overflow-hidden"
          >
            <div
              data-paper-live=""
              className="plip-page-gutter plip-gutter plip-paged-gutter relative flex h-full w-full flex-col overflow-hidden"
            >
              <div
                data-page-width={settings.pageWidth}
                className={`plip-reading-width relative mx-auto flex h-full w-full flex-col ${pagedPadding}`}
              >
                {turnsAsSpread && (
                  <div className="plip-book-spine" aria-hidden="true" />
                )}
                <div className="relative flex min-h-0 flex-1 flex-col">
                  {/* Refined Silk Swallowtail Bookmark Ribbon */}
                  {hasCurrentChapterBookmark && (
                    <button
                      type="button"
                      data-paper-chrome="bookmark"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleBookmark();
                      }}
                      aria-label={translate("撕下本章书签")}
                      className={`group absolute right-0 z-20 flex flex-col items-end cursor-pointer transition-transform duration-200 hover:translate-y-0.5 focus:outline-none ${fullHeightComic ? 'top-[env(safe-area-inset-top,0px)]' : 'top-0'}`}
                    >
                      <svg
                        width="20"
                        height="32"
                        viewBox="0 0 20 34"
                        fill="none"
                        aria-hidden="true"
                        className="drop-shadow-[0_3px_6px_rgba(189,39,33,0.32)]"
                      >
                        <defs>
                          <linearGradient
                            id="plip-silk-ribbon-paged"
                            x1="0"
                            y1="0"
                            x2="20"
                            y2="34"
                            gradientUnits="userSpaceOnUse"
                          >
                            <stop offset="0%" stopColor="#F0564C" />
                            <stop offset="58%" stopColor="#DC3A31" />
                            <stop offset="100%" stopColor="#BA2620" />
                          </linearGradient>
                        </defs>
                        <path d="M0 0 H20 V33 L10 25.5 L0 33 Z" fill="url(#plip-silk-ribbon-paged)" />
                        <path
                          d="M2.5 0 V30.2 M17.5 0 V30.2"
                          stroke="rgba(255,255,255,0.26)"
                          strokeWidth="0.9"
                        />
                        <path d="M10 0 V24.5" stroke="rgba(255,255,255,0.14)" strokeWidth="1.2" />
                      </svg>
                      <span className="pointer-events-none absolute top-full right-0 mt-1.5 whitespace-nowrap rounded-lg bg-[var(--plip-popover-bg)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--plip-popover-text)] opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100">
                        {translate("点击撕下书签")}
                      </span>
                    </button>
                  )}

                  {/* Paginated Content Viewport */}
                  <div
                    ref={pagedViewportRef}
                    style={{ '--plip-page-h': `${viewportMetrics.height}px` } as React.CSSProperties}
                    className={`plip-dual-viewport flex-1 w-full min-h-0 ${comic ? 'flex' : ''}`}
                  >
                    {comic ? renderComicSurface() : imagePages && currentChapter ? (
                      <div ref={readerContentRef} className="plip-content h-full">
                        <ImagePageSpread
                          chapterId={currentChapter.id}
                          pages={imagePages}
                          pageIndex={pageIndex}
                          pagesPerSpread={pagesPerSpread}
                          gap={pageColumnGap}
                          turn={currentPageTurn}
                          flipStyle="curl"
                          flashingBlock={flashingBlock}
                          onPreview={openImagePreview}
                        />
                      </div>
                    ) : (
                      <div
                        ref={(node) => {
                          pagedTrackRef.current = node;
                          readerContentRef.current = node;
                        }}
                        onMouseUp={handleReaderMouseUp}
                        onTouchEnd={handleReaderMouseUp}
                        style={{
                          fontSize: `${settings.fontSize}px`,
                          lineHeight: settings.lineHeight,
                          columnCount: isTwoColumnSpread ? 2 : 1,
                          columnGap: `${pageColumnGap}px`,
                          columnWidth: isTwoColumnSpread
                            ? `${Math.max(200, (viewportMetrics.width - pageColumnGap) / 2)}px`
                            : `${viewportMetrics.width}px`,
                          transform: `translateX(-${pageIndex * pageStepPx}px)`,
                        }}
                        className={`plip-dual-track plip-content ${fontClass} ${
                          animatePageTrack ? '' : 'plip-no-page-transition'
                        }`}
                      >
                        {renderedBlocks}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
            <div ref={paperTurnHostRef} className="plip-paper-turn-host" aria-hidden="true" inert />
          </div>

          {/* Floating Paper Running Header (matches floating chrome; hides when HUD opens) */}
          {!comic && !showHud && (
            <div
              className={`pointer-events-none absolute inset-x-0 top-0 z-[26] flex items-center justify-between gap-4 ${
                foldable.isDuoRightRail
                  ? 'pt-3.5 pl-4 sm:pt-4 sm:pl-7 pr-[calc(env(safe-area-inset-right,84px)+16px)] sm:pr-[calc(env(safe-area-inset-right,84px)+20px)]'
                  : `pt-[max(10px,env(safe-area-inset-top,0px))] ${
                      macOverlayTitlebar ? 'pointer-fine:pt-9' : ''
                    } pl-[max(16px,env(safe-area-inset-left,0px))] pr-[max(16px,env(safe-area-inset-right,0px))] sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))]`
              } text-[11px] text-[var(--plip-ink-muted)]/85 select-none`}
            >
              <span className="min-w-0 flex-1 truncate">{currentChapter?.title}</span>
              {currentChapter?.title?.trim() !== book.title.trim() && (
                <span className="hidden sm:inline max-w-[44%] truncate opacity-75">
                  {book.title}
                </span>
              )}
            </div>
          )}

          {/* Floating Paper Running Footer (matches single-page scroll status bar; hides when HUD opens) */}
          {!comic && !showHud && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 z-[26] flex items-center justify-between gap-2 pb-[max(8px,var(--plip-safe-bottom))] pl-[max(16px,env(safe-area-inset-left,0px))] pr-[max(16px,env(safe-area-inset-right,0px))] sm:pl-[max(24px,env(safe-area-inset-left,0px))] sm:pr-[max(24px,env(safe-area-inset-right,0px))] text-[11px] text-[var(--plip-ink-muted)]/85 select-none"
            >
              <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
                <ReaderClock />
                <span className="opacity-45 shrink-0">·</span>
                <span className="shrink-0">
                  {translate("第 {page}/{total} 页", { page: pageIndex + 1, total: totalPages })}
                </span>
                {currentChapter && chapterReadingMinutes > 0 && (
                  <>
                    <span className="hidden md:inline opacity-45 shrink-0">·</span>
                    <span className="hidden md:inline truncate">
                      {translate("本章余约 {minutes} 分钟", {
                        minutes: Math.max(
                          1,
                          Math.round(
                            chapterReadingMinutes *
                              Math.max(0.1, 1 - pageIndex / Math.max(1, totalPages))
                          )
                        ),
                      })}
                    </span>
                  </>
                )}
              </div>

              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setShowHud((v) => !v);
                }}
                className="pointer-events-auto hidden sm:inline shrink-0 text-[10.5px] opacity-60 hover:opacity-100 hover:text-[var(--plip-accent)] cursor-pointer"
              >
                {translate("点击页面中央呼出菜单")}
              </button>

              <span className="shrink-0 font-medium tabular-nums">
                {computeOverallPercent(
                  chapterIndex,
                  totalPages <= 1 ? 1 : pageIndex / (totalPages - 1)
                ).toFixed(1)}%
              </span>
            </div>
          )}

          {comicStatus}
          {pagedEdgeArrows}
        </div>
      )}

      {/* Floating Hint Pill: only shown if MiniPlayerBar is not already visible (prevents double overlays!) */}
      {(isAudioPlayingForThisBook || isAudioPausedForThisBook) &&
        !hasMiniPlayer &&
        audioChapterIndex === chapterIndex &&
        !undoJumpTarget && (
          <div
            className={`plip-safe-x pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3 transition-[bottom,opacity,transform] duration-200 ${
              showHud ? 'bottom-16' : 'bottom-12'
            }`}
          >
            <button
              onClick={() => onToggleAudioPlay?.()}
              className="pointer-events-auto truncate max-w-full rounded-full bg-[#5c6169]/82 px-4 py-1.5 text-xs font-medium text-white shadow-md backdrop-blur-md hover:bg-[#494e56] transition cursor-pointer"
            >
              {isAudioPlayingForThisBook
                ? translate("暂停听书")
                : translate("继续听书")}
            </button>
          </div>
        )}

      {/* Auto-Read Floating Controller Pill */}
      {autoScrollActive && (
        <div
          className={`absolute right-[max(0.75rem,calc(env(safe-area-inset-right,0px)+0.75rem))] pointer-fine:md:right-18 z-30 flex max-w-[calc(100%-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)-24px)] items-center gap-1.5 sm:gap-2 rounded-full bg-[var(--plip-surface)]/95 px-3 sm:px-3.5 py-2 text-xs shadow-xl backdrop-blur-md transition-[bottom,opacity,transform] duration-200 ${bottomPopoverPosition}`}
        >
          <span className="font-semibold text-[var(--plip-accent)] shrink-0">{translate("自动阅读")}</span>
          <button
            onClick={() => setAutoScrollPaused((p) => !p)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--plip-accent)] text-white cursor-pointer"
          >
            {autoScrollPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </button>
          <div className="flex items-center gap-0.5 sm:gap-1">
            {[1, 2, 3, 4, 5].map((sp) => (
              <button
                key={sp}
                onClick={() => setAutoScrollSpeed(sp)}
                className={`h-6 w-6 rounded-full text-[11px] font-semibold cursor-pointer ${
                  autoScrollSpeed === sp
                    ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)]'
                }`}
              >
                {sp}
              </button>
            ))}
          </div>
          <button
            onClick={() => setAutoScrollActive(false)}
            className="rounded-full p-1 text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      </div>

      {/* Undo Jump Pill (返回跳转前位置) */}
      {undoJumpTarget && (
        <div
          className="plip-safe-x pointer-events-none absolute inset-x-0 z-30 flex justify-center px-3 transition-[bottom] duration-200"
          style={{ bottom: undoJumpBottom }}
        >
          <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-full bg-[var(--plip-popover-bg)] py-1 pl-3.5 pr-2 text-xs text-[var(--plip-popover-text)] shadow-xl">
            <RotateCcw className="h-3.5 w-3.5 shrink-0 text-[#52aeff]" />
            <button
              type="button"
              onClick={() => {
                if ('comicPage' in undoJumpTarget) {
                  setPageTurn(null);
                  comic?.jumpToPage(undoJumpTarget.comicPage.index, undoJumpTarget.comicPage.offset);
                } else jumpToReaderPosition(undoJumpTarget.chapterIndex);
                setUndoJumpTarget(null);
              }}
              className="min-h-8 min-w-0 truncate font-medium hover:underline cursor-pointer"
            >
              {translate("返回 {position}", { position: 'comicPage' in undoJumpTarget
                ? translate("第 {page} 页", { page: undoJumpTarget.comicPage.index + 1 })
                : undoJumpTarget.chapterTitle })}
            </button>
            <button
              type="button"
              aria-label={translate("关闭")}
              onClick={() => setUndoJumpTarget(null)}
              className="grid size-8 shrink-0 place-items-center rounded-full opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Desktop reader toolbar (fine pointer only; touch tablets / iPhone Duo use touch bottom HUD) */}
      <nav
        aria-label={translate("阅读工具栏")}
        className={`hidden pointer-fine:md:flex absolute right-[max(0.75rem,env(safe-area-inset-right,0px))] lg:right-[max(1rem,env(safe-area-inset-right,0px))] top-1/2 z-30 -translate-y-1/2 flex-col items-center plip-dock transition-opacity duration-200 ${
          showHud || activePanel !== 'none' ? 'opacity-100' : 'opacity-25 hover:opacity-100'
        }`}
      >
        {dockButtons.map((btn) => {
          const Icon = btn.icon;
          return (
            <button
              key={btn.id}
              onClick={btn.onClick}
              aria-label={btn.label}
              className={`plip-dock-btn group relative flex items-center justify-center rounded-full shadow-[var(--plip-shadow)] transition hover:scale-105 cursor-pointer ${
                btn.active
                  ? 'bg-[var(--plip-accent)] text-white'
                  : 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)]'
              }`}
            >
              <Icon className="size-[18px]" />
              {btn.badge !== undefined && !btn.active && (
                <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--plip-accent)] px-1 text-[9px] font-bold text-white">
                  {btn.badge > 99 ? '99+' : btn.badge}
                </span>
              )}
              <span className="pointer-events-none absolute right-11 whitespace-nowrap rounded-lg bg-[var(--plip-popover-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--plip-popover-text)] opacity-0 translate-x-1 shadow-lg transition-[opacity,transform] duration-150 group-hover:opacity-100 group-hover:translate-x-0">
                {btn.label}
              </span>
            </button>
          );
        })}
      </nav>

      {/* Desktop floating bottom HUD: chapter/page scrubber + floating audiobook player (overlays page without repaginating; toggles with top bar) */}
      {(navCount > 1 || (isPageNavigation && navCount === 1) || hasMiniPlayer) && (
        <div
          ref={desktopBottomHudRef}
          inert={!showBottomHud}
          aria-hidden={showBottomHud ? undefined : true}
          className={`plip-reader-chrome plip-reader-chrome-bottom pointer-events-none absolute inset-x-0 bottom-0 z-30 hidden pointer-fine:md:flex flex-col items-center gap-3 pl-[max(24px,env(safe-area-inset-left,0px))] pr-[max(24px,env(safe-area-inset-right,0px))] pb-[max(16px,var(--plip-safe-bottom))] ${
            showBottomHud ? 'translate-y-0 opacity-100' : 'translate-y-5 opacity-0 [&_*]:!pointer-events-none'
          }`}
        >
          {(navCount > 1 || (isPageNavigation && navCount === 1)) && (
            <div
              className={`${
                showBottomHud ? 'pointer-events-auto' : 'pointer-events-none'
              } relative z-30 flex w-full max-w-xl items-center gap-3 rounded-full bg-[var(--plip-surface)]/92 px-5 py-2.5 text-[11px] text-[var(--plip-ink-muted)] shadow-[0_10px_28px_rgba(15,23,42,0.12)] backdrop-blur-xl`}
            >
              <button
                onClick={() => stepNav(-1)}
                disabled={atNavStart}
                className="shrink-0 hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
              >
                {translate(isPageNavigation ? "上一页" : "上一章")}
              </button>
              <div className="relative flex-1 flex items-center">
                {scrubPreviewChapter !== null && (
                  <div className="absolute -top-10 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-[var(--plip-popover-bg)] px-3 py-1 text-[11px] text-[var(--plip-popover-text)] shadow-lg">
                    {isPageNavigation
                      ? pageLabel
                      : `${book.toc[scrubPreviewChapter]?.title ?? chapterTitle(scrubPreviewChapter)}（${scrubPreviewChapter + 1}/${allChapters.length}）`}
                  </div>
                )}
                <input
                  type="range"
                  aria-label={isPageNavigation ? pageLabel : translate("章节")}
                  min={0}
                  max={Math.max(0, navCount - 1)}
                  disabled={navCount <= 1}
                  value={navPreview}
                  onPointerDown={() => { desktopChapterScrubbingRef.current = true; }}
                  onChange={(e) => {
                    const next = e.currentTarget.valueAsNumber;
                    if (desktopChapterScrubbingRef.current) setScrubPreviewChapter(next);
                    else if (next !== navIndex) setNavIndex(next, true);
                  }}
                  onPointerUp={(e) => {
                    desktopChapterScrubbingRef.current = false;
                    const next = e.currentTarget.valueAsNumber;
                    setScrubPreviewChapter(null);
                    if (next !== navIndex) setNavIndex(next, true);
                  }}
                  onPointerCancel={() => {
                    desktopChapterScrubbingRef.current = false;
                    setScrubPreviewChapter(null);
                  }}
                  className="w-full accent-[var(--plip-accent)] cursor-pointer h-1"
                />
              </div>
              <button
                onClick={() => stepNav(1)}
                disabled={atNavEnd}
                className="shrink-0 hover:text-[var(--plip-ink)] disabled:opacity-35 cursor-pointer"
              >
                {translate(isPageNavigation ? "下一页" : "下一章")}
              </button>
            </div>
          )}
          <FloatingPlayerSlot />
        </div>
      )}

      {/* Touch & mobile reader controls overlay the page (including iPhone Duo outer & unfolded) so toggling them never repaginates. */}
        <div
          ref={mobileBottomHudRef}
          inert={!showHud}
          aria-hidden={showHud ? undefined : true}
          className={`plip-reader-chrome plip-reader-chrome-bottom pointer-events-none absolute inset-x-0 bottom-0 z-30 flex pointer-fine:md:hidden flex-col items-center gap-3 pl-[max(14px,env(safe-area-inset-left,0px))] pr-[max(14px,env(safe-area-inset-right,0px))] ${
            fullHeightComic ? 'pb-[max(10px,var(--plip-safe-bottom))]' : 'pb-[max(10px,calc(env(safe-area-inset-bottom,0px)-6px),var(--plip-android-safe-bottom,0px))]'
          } ${
            showHud ? 'translate-y-0 opacity-100' : 'translate-y-6 opacity-0 [&_*]:!pointer-events-none'
          }`}
        >
          <FloatingPlayerSlot />
          <nav
            aria-label={translate("移动端阅读工具栏")}
            className={`${
              showHud ? 'pointer-events-auto' : 'pointer-events-none'
            } ${
              foldable.isDuoRightRail && !(navCount > 1 || (isPageNavigation && navCount === 1))
                ? 'hidden'
                : ''
            } plip-reader-toolbar relative z-30 w-full max-w-[430px] md:max-w-[520px] rounded-2xl backdrop-blur-xl backdrop-saturate-150`}
          >
            {(navCount > 1 || (isPageNavigation && navCount === 1)) && (
              <div className={`relative grid grid-cols-[minmax(3.25rem,1fr)_minmax(0,3.6fr)_minmax(3.25rem,1fr)] items-center gap-x-3 px-3 text-[11px] font-medium text-[var(--plip-ink-soft)] ${
                foldable.isDuoRightRail
                  ? 'py-1'
                  : 'after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-[var(--plip-border)]/70'
              }`}>
                <button
                  type="button"
                  onClick={() => stepNav(-1)}
                  disabled={atNavStart}
                  className="flex min-h-9 items-center justify-center gap-1 rounded-xl leading-tight enabled:cursor-pointer enabled:hover:text-[var(--plip-accent)] disabled:opacity-40"
                >
                  <ChevronLeft aria-hidden="true" className="size-3 shrink-0" />
                  <span>{translate(isPageNavigation ? "上一页" : "上一章")}</span>
                </button>
                <div className="relative flex min-w-0 flex-col items-center">
                  {pdfOriginalOpen && <span className="text-[10px] leading-tight tabular-nums">{pageLabel}</span>}
                  <input
                    type="range"
                    aria-label={isPageNavigation ? pageLabel : translate("章节")}
                    aria-valuetext={isPageNavigation ? pageLabel : undefined}
                    min={0}
                    max={navCount - 1}
                    disabled={navCount <= 1}
                    value={navPreview}
                    style={{ '--plip-chapter-fraction': `${100 * navPreview / Math.max(1, navCount - 1)}%` } as React.CSSProperties}
                    onPointerDown={() => { mobileChapterScrubbing.current = true; }}
                    onChange={(event) => {
                      const next = event.currentTarget.valueAsNumber;
                      if (mobileChapterScrubbing.current) setScrubPreviewChapter(next);
                      else if (next !== navIndex) setNavIndex(next, true);
                    }}
                    onPointerUp={(event) => {
                      mobileChapterScrubbing.current = false;
                      const next = event.currentTarget.valueAsNumber;
                      setScrubPreviewChapter(null);
                      if (next !== navIndex) setNavIndex(next, true);
                    }}
                    onPointerCancel={() => {
                      mobileChapterScrubbing.current = false;
                      setScrubPreviewChapter(null);
                    }}
                    className="plip-mobile-chapter-range min-w-0"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => stepNav(1)}
                  disabled={atNavEnd}
                  className="flex min-h-9 items-center justify-center gap-1 rounded-xl leading-tight enabled:cursor-pointer enabled:hover:text-[var(--plip-accent)] disabled:opacity-40"
                >
                  <span>{translate(isPageNavigation ? "下一页" : "下一章")}</span>
                  <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
                </button>
              </div>
            )}
            {!foldable.isDuoRightRail && (
            <div className="plip-reader-tool-actions grid grid-cols-5 px-1 pb-0.5 text-[10px] font-medium text-[var(--plip-ink-soft)]">
              <button
                onClick={() => setActivePanel('toc')}
                className="flex flex-col items-center gap-1 rounded-[16px] py-1.5 cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
              >
                <List className="size-5" />
                <span>{translate("目录")}</span>
              </button>
              <button
                onClick={() => setActivePanel('notes')}
                className="flex flex-col items-center gap-1 rounded-[16px] py-1.5 cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
              >
                <Highlighter className="size-5" />
                <span>{translate("笔记")}</span>
              </button>
              <button
                onClick={() => setActivePanel('appearance')}
                className="flex flex-col items-center gap-1 rounded-[16px] py-1.5 cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
              >
                <Type className="size-5" />
                <span>{translate("排版")}</span>
              </button>
              <button
                onClick={handleListenButton}
                disabled={pdfOriginalOpen && !hasOriginalPdfText}
                className="flex flex-col items-center gap-1 rounded-[16px] py-1.5 text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] enabled:active:scale-95 disabled:opacity-40 transition"
              >
                <Headphones className="size-5" />
                <span>{translate("听书")}</span>
              </button>
              <button
                onClick={() => {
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
                  } else setActivePanel('ai');
                }}
                className="flex flex-col items-center gap-1 rounded-[16px] py-1.5 cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
              >
                <Sparkles className="size-5" />
                <span>{translate("AI 问书")}</span>
              </button>
            </div>
            )}
          </nav>
        </div>

      {/* iPhone Duo (both folded outer & unfolded inner): vertical floating reader tool rail in the dedicated right-side column below the status ring */}
      {foldable.isDuoRightRail && (
        <div
          inert={!showHud}
          aria-hidden={showHud ? undefined : true}
          className={`plip-reader-chrome pointer-events-none absolute right-0 top-[184px] bottom-[max(20px,env(safe-area-inset-bottom,0px))] z-30 flex w-[env(safe-area-inset-right,84px)] flex-col items-center justify-center transition-all duration-200 ${
            showHud ? 'translate-x-0 opacity-100' : 'translate-x-4 opacity-0 [&_*]:!pointer-events-none'
          }`}
        >
          <nav
            aria-label={translate("移动端阅读工具栏")}
            className={`${
              showHud ? 'pointer-events-auto' : 'pointer-events-none'
            } plip-reader-toolbar plip-reader-tool-actions flex w-[62px] flex-col items-center gap-1 rounded-[26px] p-1 text-[10px] font-medium text-[var(--plip-ink-soft)] backdrop-blur-xl backdrop-saturate-150`}
          >
            <button
              onClick={() => setActivePanel('toc')}
              className="flex h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[18px] cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
            >
              <List className="size-[18px]" />
              <span>{translate("目录")}</span>
            </button>
            <button
              onClick={() => setActivePanel('notes')}
              className="flex h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[18px] cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
            >
              <Highlighter className="size-[18px]" />
              <span>{translate("笔记")}</span>
            </button>
            <button
              onClick={() => setActivePanel('appearance')}
              className="flex h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[18px] cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
            >
              <Type className="size-[18px]" />
              <span>{translate("排版")}</span>
            </button>
            <button
              onClick={handleListenButton}
              disabled={pdfOriginalOpen && !hasOriginalPdfText}
              className="flex h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[18px] text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] enabled:active:scale-95 disabled:opacity-40 transition"
            >
              <Headphones className="size-[18px]" />
              <span>{translate("听书")}</span>
            </button>
            <button
              onClick={() => {
                if (onOpenAgentDrawer) onOpenAgentDrawer({ bookId: book.id });
                else setActivePanel('ai');
              }}
              className="flex h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[18px] cursor-pointer hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] active:scale-95 transition"
            >
              <Sparkles className="size-[18px]" />
              <span>{translate("AI 问书")}</span>
            </button>
          </nav>
        </div>
      )}

      {/* Inline footnote popover, constrained to the safe viewport */}
      <PopoverPresence>{activeFootnote && (() => {
        const safe = readSafeAreaInsets();
        const minLeft = safe.left + 12;
        const maxWidth = Math.max(180, window.innerWidth - safe.left - safe.right - 24);
        const popW = Math.min(320, maxWidth);
        const maxLeft = Math.max(minLeft, window.innerWidth - safe.right - popW - 12);
        return (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: `${popW}px`,
              left: `${Math.max(minLeft, Math.min(maxLeft, activeFootnote.rect.left - 80))}px`,
              top: `${
                activeFootnote.rect.bottom + 140 > window.innerHeight - safe.bottom
                  ? Math.max(safe.top + 12, activeFootnote.rect.top - 130)
                  : activeFootnote.rect.bottom + 8
              }px`,
            }}
            className="fixed z-50 rounded-2xl bg-[var(--plip-surface)] p-4 shadow-2xl text-xs"
          >
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-bold text-[var(--plip-accent)]">
                {translate("注释 ·")} {activeFootnote.note.label}
              </span>
              <button
                onClick={() => setActiveFootnote(null)}
                className="rounded-full p-0.5 text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="leading-relaxed text-[var(--plip-ink-soft)]">{activeFootnote.note.content}</p>
          </div>
        );
      })()}</PopoverPresence>

      <MotionPresence>{!leavingScreen && previewImage && (
        <Drawer label={translate("插图预览")} width="sm:max-w-[min(76vw,880px)]" onClose={() => setPreviewImage(null)}>
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--plip-border)] px-4 py-3">
            <h2 className="min-w-0 flex-1 truncate text-sm font-bold" title={previewImage.caption}>
              {previewImage.caption || translate("插图预览")}
            </h2>
            {!book.isPrivate && onOpenAgentDrawer && (
              <button
                type="button"
                onClick={() => {
                  const src = previewImage.src;
                  void imageSrcToJpegDataUrl(src)
                    .then((imageDataUrl) => {
                      setPreviewImage(null);
                      onOpenAgentDrawer({
                        bookId: book.id,
                        imageDataUrl,
                        prompt: translate("请结合当前章节，帮我解读这张图中的核心内容、图表或公式。"),
                        autoSend: true,
                      });
                    })
                    .catch(() => onToast(translate("读取图片失败")));
                }}
                className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--plip-accent)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 cursor-pointer"
              >
                <Sparkles className="size-3.5" />
                {translate("识图解读")}
              </button>
            )}
            <button
              onClick={() => {
                const filename = translate("{title}-插图.png", { title: book.title });
                void saveComicArchivePage(previewImage.src, filename).then(async (result) => {
                  if (result === 'cancelled') return;
                  if (result === 'unhandled' && !await saveNativePngDataUrl(filename, previewImage.src)) {
                    const a = document.createElement('a');
                    a.href = previewImage.src;
                    a.download = filename;
                    a.click();
                  }
                  onToast(translate("已保存插图"));
                }).catch(() => onToast(translate("插图保存失败")));
              }}
              className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--plip-accent-soft)] px-3 py-2 text-xs font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
            >
              <Download className="size-3.5" />
              {translate("保存原图")}
            </button>
            <DrawerCloseButton onClose={() => setPreviewImage(null)} />
          </div>
          <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-[var(--plip-surface-muted)] p-3 sm:p-5">
            <img src={previewImage.src} alt={previewImage.caption || translate("书中插图")} decoding="async" className="mx-auto h-auto max-w-full rounded-lg" />
          </div>
        </Drawer>
      )}</MotionPresence>

      {/* Selection Toolbar with Smart Snap-to-Sentence & Live Scroll Following */}
      <MotionPresence>{!leavingScreen && activeToolbarRect && !!activeQuoteText && (
        <SelectionToolbar
          rect={activeToolbarRect}
          getLiveRect={getLiveSelectionRect}
          activeStyle={editingAnnotation?.annotation.style ?? preferredStyle}
          activeColor={editingAnnotation?.annotation.color ?? preferredColor}
          isEditingExisting={Boolean(editingAnnotation)}
          canSnapSentence={Boolean(selectionState && !selectionState.spansBlocks)}
          onSnapToSentence={handleSnapToSentence}
          onCopy={async () => {
            try {
              await navigator.clipboard.writeText(activeQuoteText);
              onToast(translate("已复制选中文字"));
            } catch {
              onToast(translate("复制失败"));
            }
            setSelectionState(null);
            setEditingAnnotation(null);
            window.getSelection()?.removeAllRanges();
          }}
          onApplyMark={handleApplyMark}
          onWriteThought={handleOpenWriteThoughtFromToolbar}
          onLookupWord={() => {
            const quote = selectionState?.multiBlockQuote ?? activeQuoteText;
            setLookup({
              text: quote,
              sourceLanguage: suggestStudyLanguage(quote, activeTranslationLanguage ?? book.language),
              annotation: editingAnnotation?.annotation ?? findSelectedMark() ?? createMarkFromSelection(preferredStyle, preferredColor),
            });
            setSelectionState(null);
            setEditingAnnotation(null);
            window.getSelection()?.removeAllRanges();
          }}
          onAskAi={() => {
            const quoteText = activeQuoteText;
            const translatedQuotePrompt = activeTranslationLanguage ? translate("请结合上下文解释这段译文。") : undefined;
            setSelectionState(null);
            setEditingAnnotation(null);
            window.getSelection()?.removeAllRanges();
            if (onOpenAgentDrawer) {
              onOpenAgentDrawer({
                bookId: book.id,
                quote: quoteText,
                prompt: translatedQuotePrompt ?? translate("请结合全书上下文与原著相关段落，为我深度解读并赏析这段原文。"),
                autoSend: true,
              });
            } else {
              setPendingAiQuote({
                text: quoteText,
                blockIndex: activeBlockIndexForSelection,
                autoTrigger: true,
                prompt: translatedQuotePrompt,
              });
              setActivePanel('ai');
            }
          }}
          onSpeakHere={() => {
            const targetChapter = selectionState?.chapterIndex ?? editingAnnotation?.annotation.chapterIndex ?? chapterIndex;
            const surface = targetChapter === chapterIndex ? readerContentRef.current
              : targetChapter < chapterIndex ? prevChapterElRef.current : nextChapterElRef.current;
            const sourceBlock = allChapters[targetChapter]?.blocks[activeBlockIndexForSelection];
            const text = pdfOriginalOpen
              ? (sourceBlock && 'text' in sourceBlock ? sourceBlock.text : undefined)
              : getReaderTextBlock(surface, activeBlockIndexForSelection, activeTranslationLanguage)?.dataset.plainText;
            const textOffset = activeSelection && text?.slice(activeSelection.startOffset, activeSelection.endOffset) === activeSelection.quote
              ? activeSelection.startOffset : undefined;
            onStartListening(targetChapter, activeBlockIndexForSelection, activeTranslationLanguage ?? null, textOffset);
            setSelectionState(null);
            setEditingAnnotation(null);
            window.getSelection()?.removeAllRanges();
            onToast(translate("已从此处开始朗读"));
          }}
          onDelete={
            editingAnnotation
              ? () => void handleDeleteAnnotation(editingAnnotation.annotation.id)
                .catch(() => onToast(translate("笔记删除失败，请重试。")))
              : undefined
          }
        />
      )}</MotionPresence>

      {/* Reader Drawers */}
      <MotionPresence>{!leavingScreen && activePanel !== 'none' && <>
      {tocTab && (
        <TocDrawer
          book={book}
          currentChapterIndex={chapterIndex}
          bookmarks={bookmarks}
          chapters={allChapters}
          tab={tocTab}
          onTabChange={setActivePanel}
          onClose={() => setActivePanel('none')}
          onSelectChapter={(idx) => jumpToReaderPosition(idx, { recordUndo: true })}
          onJumpBookmark={(bm) =>
            jumpToReaderPosition(bm.chapterIndex, { jumpBlock: bm.blockIndex, recordUndo: true })
          }
          onDeleteBookmark={async (id) => {
            await deleteBookmark(id);
            setBookmarks((prev) => prev.filter((b) => b.id !== id));
          }}
          onToast={onToast}
        />
      )}

      {activePanel === 'notes' && (
        <NotesDrawer
          book={book}
          annotations={annotations}
          onClose={() => setActivePanel('none')}
          onJumpToAnnotation={(anno) =>
            jumpToReaderPosition(anno.chapterIndex, {
              jumpBlock: anno.blockIndex, jumpTextOffset: anno.startOffset,
              jumpTranslationLanguage: anno.translationLanguage, recordUndo: true,
            })
          }
          onOpenThoughtDrawer={(anno) => {
            setActivePanel('none');
            setThoughtDrawerAnnoId(anno.id);
          }}
          onDeleteAnnotation={(id) => void handleDeleteAnnotation(id)
            .catch(() => onToast(translate("笔记删除失败，请重试。")))}
          onExportMarkdown={handleExportBookMarkdown}
          onCopyMarkdown={async () => {
            const md = formatNotesAsMarkdown(book, annotations, bookmarks);
            try {
              await navigator.clipboard.writeText(md);
              onToast(translate("已复制全部 Markdown 笔记"));
              return true;
            } catch {
              onToast(translate("复制失败"));
              return false;
            }
          }}
        />
      )}

      {activePanel === 'appearance' && (
        <AppearancePanel
          settings={settings}
          fixedLayout={pdfOriginalOpen}
          comicDirection={comicOptions?.direction}
          onComicDirectionChange={(direction) => updateComicOptions({ direction })}
          toggleKey="a"
          onChange={updateReaderSettings}
          onClose={() => setActivePanel('none')}
        />
      )}

      {activePanel === 'translation' && (
        <ReaderTranslationPanel
          bookId={book.id}
          bookTitle={book.title}
          totalChapters={book.totalChapters}
          translation={pdfOriginalOpen ? {
            ...translation,
            setVisible: (next: boolean) => {
              if (next) {
                closePdfOriginal();
                onToast(translate("已切换至电子书模式以显示对照译文"));
              }
              translation.setVisible(next);
            },
            setShowSavedTranslations: (next: boolean) => {
              if (next) closePdfOriginal();
              translation.setShowSavedTranslations(next);
            },
          } : translation}
          wholeBook={translation.wholeBook}
          onTranslateBook={() => {
            if (pdfOriginalOpen) closePdfOriginal();
            translation.translateBook();
          }}
          onStopBookTranslation={translation.pauseWholeBook}
          narrationLanguage={audioChapterIndex === null ? undefined : audioTranslationLanguage ?? null}
          canListenToTranslation={translation.hasChapterTranslation || (audioChapterIndex !== null && audioChapterIndex !== chapterIndex)}
          onListen={(lang) => {
            if (pdfOriginalOpen && lang) closePdfOriginal();
            chooseNarrationLanguage(lang);
          }}
          translationColor={settings.translationTextColor ?? 'default'}
          readerTheme={settings.theme}
          onChangeTranslationColor={(translationTextColor) => onUpdateSettings({ translationTextColor })}
          onClose={() => setActivePanel('none')}
        />
      )}

      {activePanel === 'search' && (
        <SearchDrawer
          allChapters={allChapters}
          initialQuery={searchQuery}
          onQueryChange={setSearchQuery}
          onJump={(chIdx, bIdx, textOffset) => jumpToReaderPosition(chIdx, { jumpBlock: bIdx, jumpTextOffset: textOffset, recordUndo: true })}
          onClose={() => setActivePanel('none')}
        />
      )}

      {activePanel === 'ai' && currentChapter && (
        <AiCompanionDrawer
          book={book}
          currentChapter={currentChapter}
          messages={aiMessages}
          aiSettings={aiSettings}
          onOpenAiSettings={onOpenAiSettings}
          pendingQuote={pendingAiQuote}
          onClearPendingQuote={() => setPendingAiQuote(null)}
          onUpdateMessages={(next) => {
            setAiMessages(next);
            saveAiChat(book.id, next);
          }}
          onJumpToReference={(chIdx, bIdx) =>
            jumpToReaderPosition(chIdx, { jumpBlock: bIdx, recordUndo: true })
          }
          onSaveAsThought={handleSaveAiAsThought}
          onClose={() => setActivePanel('none')}
        />
      )}

      {activePanel === 'shortcuts' && <ShortcutsDrawer onClose={() => setActivePanel('none')} />}
      </>}</MotionPresence>

      <MotionPresence>{!leavingScreen && lookup && (
        <WordLookupDrawer
          key={lookup.text}
          text={lookup.text}
          sourceLanguage={lookup.sourceLanguage}
          defaultTargetLanguage={translation.language}
          translationReady={translation.ready}
          engine={translation.engine}
          aiSettings={aiSettings}
          privateBook={Boolean(book.isPrivate)}
          onPauseListening={isAudioPlayingForThisBook ? onToggleAudioPlay : undefined}
          onToast={onToast}
          allChapters={allChapters}
          onJump={(chIdx, bIdx) => jumpToReaderPosition(chIdx, { jumpBlock: bIdx, recordUndo: true })}
          onSaveNote={lookup.annotation ? handleSaveLookupTranslation : undefined}
          onAskAi={book.isPrivate ? undefined : () => {
            const prompt = translate("请解释选中文字「{w}」的含义和用法，再用{language}给一个例句。", {
              w: lookup.text, language: studyLanguages[lookup.sourceLanguage],
            });
            if (onOpenAgentDrawer) {
              onOpenAgentDrawer({
                bookId: book.id,
                quote: lookup.text,
                prompt,
                autoSend: true,
              });
            } else {
              setPendingAiQuote({
                text: lookup.text,
                blockIndex: lookup.annotation?.blockIndex ?? activeBlockIndexForSelection,
                autoTrigger: true,
                prompt,
              });
              setActivePanel('ai');
            }
          }}
          onTraceInBook={book.isPrivate || !onOpenAgentDrawer ? undefined : () => {
            onOpenAgentDrawer({
              bookId: book.id,
              prompt: translate("请调用 trace_term_in_book 帮我按章节时间线梳理「{term}」在这本书中的出场、定义与演变脉络，并标注出处。", {
                term: lookup.text.trim(),
              }),
              autoSend: true,
            });
          }}
          onClose={() => setLookup(null)}
        />
      )}</MotionPresence>

      <MotionPresence>{!leavingScreen && thoughtDrawerAnno && (
        <ThoughtDrawer
          key={thoughtDrawerAnno.id}
          annotation={thoughtDrawerAnno}
          isDraft={Boolean(thoughtDraft)}
          onClose={() => {
            setThoughtDrawerAnnoId(null);
            setThoughtDraft(null);
          }}
          onUpdateAnnotation={async (updated) => {
            await handleUpdateAnnotation(updated);
            if (thoughtDraft?.id === updated.id) {
              setThoughtDrawerAnnoId(updated.id);
              setThoughtDraft(null);
            }
          }}
          onDeleteAnnotation={handleDeleteAnnotation}
          onAskAiAboutQuote={(quote, bIdx) => {
            if (onOpenAgentDrawer) {
              onOpenAgentDrawer({
                bookId: book.id,
                quote,
                prompt: translate("请结合前后文和全书内容，帮我理解这句话的含义与启发。"),
                autoSend: true,
              });
            } else {
              setPendingAiQuote({ text: quote, blockIndex: bIdx, autoTrigger: true });
              setActivePanel('ai');
            }
          }}
        />
      )}</MotionPresence>
    </div>
  );
});
