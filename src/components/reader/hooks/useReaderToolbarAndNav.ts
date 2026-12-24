import { useCallback, useMemo, type Dispatch, type SetStateAction } from 'react';
import { translate } from '../../../lib/i18n';
import {
  AutoPageTurn,
  Bookmark as BookmarkIcon,
  BookOpen,
  Columns2,
  Headphones,
  Highlighter,
  Keyboard,
  List,
  Maximize2,
  Minimize2,
  Moon,
  Pause,
  ScrollText,
  Search,
  Sparkles,
  Sun,
  Type,
} from '../../icons/IconfontIcons';
import type { BookMeta, ChapterData, ReaderSettings } from '../../../types/book';
import {
  useReaderToolbarItems,
  type ReaderToolbarContext,
} from '../../../core/plugins/hostSlots';
import type { ComicPosition, useComicReading } from '../../../hooks/useComicReading';
import type { useMediaPlayback } from '../../../hooks/useMediaPlayback';
import type { ActivePanel } from '../readerParts';
import type { TocTab } from '../ReaderDrawers';
import type { UndoJumpTarget } from '../ReaderFloatingPills';
import { buildMobileToolActions } from '../ReaderHudBars';
import { estimateChapterReadingMinutes } from '../../../lib/reader/readingTime';

export { estimateChapterReadingMinutes };

export interface UseReaderToolbarAndNavOptions {
  book: BookMeta;
  allChapters: ChapterData[];
  chapterIndex: number;
  currentChapter: ChapterData | undefined;
  settings: ReaderSettings;
  locale: string;
  activePanel: ActivePanel;
  tocTab: TocTab | null;
  isDark: boolean;
  notesEnabled: boolean;
  canUseAi: boolean;
  isPluginEnabled: (pluginId: string) => boolean;
  annotationsCount: number;
  hasCurrentChapterBookmark: boolean;
  isFullscreen: boolean;
  autoScrollActive: boolean;
  isAudioPlayingForThisBook: boolean;
  pdfOriginalOpen: boolean;
  hasOriginalPdfText: boolean;
  pdfPageInfo: { page: number; count: number } | null;
  comic: ReturnType<typeof useComicReading>;
  media: ReturnType<typeof useMediaPlayback>;
  mediaEnabled: boolean;
  showHud: boolean;
  hasMiniPlayer: boolean;
  bottomHudHeight: number;
  scrubPreviewChapter: number | null;
  setActivePanel: Dispatch<SetStateAction<ActivePanel>>;
  setPdfPageRequest: Dispatch<SetStateAction<((pageCount: number) => number) | null>>;
  setUndoJumpTarget: Dispatch<SetStateAction<UndoJumpTarget | null>>;
  onUpdateSettings: (patch: Partial<ReaderSettings>) => void;
  cycleReadingMode: () => void;
  toggleAutoScroll: () => void;
  handleListenButton: () => void;
  openAiForBook: () => void;
  handleToggleBookmark: () => void;
  toggleFullscreen: () => void;
  turnPdfPage: (step: number) => void;
  nextPageOrChapter: (clientY?: number, useDrag?: boolean) => void;
  prevPageOrChapter: (clientY?: number, useDrag?: boolean) => void;
  goToChapter: (nextIndex: number, options?: { recordUndo?: boolean }) => void;
  rememberComicJump: (previous: ComicPosition | undefined) => void;
  onToast: (message: string) => void;
}

export function useReaderToolbarAndNav({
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
  annotationsCount,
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
}: UseReaderToolbarAndNavOptions) {
  const chapterReadingMinutes = useMemo(
    () => estimateChapterReadingMinutes(currentChapter),
    [currentChapter],
  );

  const pdfShowsSinglePage = pdfOriginalOpen && settings.readingMode !== 'dual';
  const modeIcon =
    settings.readingMode === 'dual'
      ? Columns2
      : pdfShowsSinglePage || settings.readingMode === 'paged'
        ? BookOpen
        : ScrollText;

  const readerToolbarContext = useMemo<ReaderToolbarContext>(
    () => ({
      book,
      isPrivate: Boolean(book.isPrivate),
      activePanel,
      settings,
      pdfOriginalOpen,
      openPanel: (panel) => setActivePanel(panel),
      togglePanel: (panel) => setActivePanel((p) => (p === panel ? 'none' : panel)),
      closePanel: () => setActivePanel('none'),
      toast: onToast,
    }),
    [activePanel, book, onToast, pdfOriginalOpen, setActivePanel, settings],
  );
  const pluginDockToolbarItems = useReaderToolbarItems(readerToolbarContext, isPluginEnabled, 'dock');
  const pluginMobileToolbarItems = useReaderToolbarItems(readerToolbarContext, isPluginEnabled, 'mobile');

  const dockButtons = useMemo(
    () =>
      [
        {
          id: 'toc',
          label: translate('目录'),
          icon: List,
          active: tocTab !== null,
          onClick: () => setActivePanel(tocTab ? 'none' : 'toc'),
        },
        ...(notesEnabled
          ? [
              {
                id: 'notes',
                label: translate('笔记与想法'),
                icon: Highlighter,
                badge: annotationsCount > 0 ? annotationsCount : undefined,
                active: activePanel === 'notes',
                onClick: () => setActivePanel((p) => (p === 'notes' ? 'none' : 'notes')),
              },
            ]
          : []),
        {
          id: 'appearance',
          label: translate('排版、亮度、翻页与繁简'),
          icon: Type,
          active: activePanel === 'appearance',
          onClick: () => setActivePanel((p) => (p === 'appearance' ? 'none' : 'appearance')),
        },
        {
          id: 'theme',
          label: isDark ? translate('切换日间模式') : translate('切换深色模式'),
          icon: isDark ? Sun : Moon,
          active: false,
          onClick: () => onUpdateSettings({ theme: isDark ? 'light' : 'dark' }),
        },
        {
          id: 'mode',
          label: pdfOriginalOpen ? translate('切换 单页 / 双页') : translate('切换 单页 / 双栏 / 滚动'),
          icon: modeIcon,
          active: pdfOriginalOpen ? settings.readingMode === 'dual' : settings.readingMode !== 'scroll',
          onClick: cycleReadingMode,
        },
        {
          id: 'autoscroll',
          label: autoScrollActive ? translate('停止自动翻页') : translate('开启自动翻页'),
          icon: autoScrollActive ? Pause : AutoPageTurn,
          active: autoScrollActive,
          onClick: toggleAutoScroll,
        },
        {
          id: 'tts',
          label: translate('AI 听书'),
          icon: Headphones,
          active: isAudioPlayingForThisBook,
          onClick: handleListenButton,
        },
        ...(canUseAi
          ? [
              {
                id: 'ai',
                label: translate('AI 问书'),
                icon: Sparkles,
                active: activePanel === 'ai',
                onClick: openAiForBook,
              },
            ]
          : []),
        ...pluginDockToolbarItems.map((item) => ({
          id: `plugin-tool:${item.id}`,
          label: typeof item.label === 'function' ? item.label() : item.label,
          icon: item.icon,
          badge: item.badge?.(readerToolbarContext),
          active: item.isActive
            ? item.isActive(readerToolbarContext)
            : Boolean(item.panelId && activePanel === item.panelId),
          onClick: () => item.onSelect(readerToolbarContext),
        })),
        {
          id: 'search',
          label: translate('全书搜索'),
          icon: Search,
          active: activePanel === 'search',
          onClick: () => setActivePanel((p) => (p === 'search' ? 'none' : 'search')),
        },
        {
          id: 'bookmark',
          label: hasCurrentChapterBookmark ? translate('撕下本章书签') : translate('夹入本章书签'),
          icon: BookmarkIcon,
          active: hasCurrentChapterBookmark,
          onClick: handleToggleBookmark,
        },
        {
          id: 'fullscreen',
          label: isFullscreen ? translate('退出全屏') : translate('沉浸全屏'),
          icon: isFullscreen ? Minimize2 : Maximize2,
          active: isFullscreen,
          onClick: toggleFullscreen,
        },
        {
          id: 'shortcuts',
          label: translate('快捷键说明'),
          icon: Keyboard,
          active: activePanel === 'shortcuts',
          onClick: () => setActivePanel((p) => (p === 'shortcuts' ? 'none' : 'shortcuts')),
        },
      ].filter(
        (button) => !pdfOriginalOpen || (button.id !== 'autoscroll' && (button.id !== 'tts' || hasOriginalPdfText)),
      ),
    [
      activePanel, annotationsCount, autoScrollActive, canUseAi, cycleReadingMode, handleListenButton,
      handleToggleBookmark, hasCurrentChapterBookmark, hasOriginalPdfText, isAudioPlayingForThisBook,
      isDark, isFullscreen, locale, modeIcon, notesEnabled, onUpdateSettings, openAiForBook,
      pdfOriginalOpen, pluginDockToolbarItems, readerToolbarContext, setActivePanel, settings.readingMode,
      tocTab, toggleAutoScroll, toggleFullscreen,
    ],
  );

  const navIndex = pdfOriginalOpen ? (pdfPageInfo?.page ?? 1) - 1 : comic?.pageIndex ?? chapterIndex;
  const navCount = pdfOriginalOpen ? pdfPageInfo?.count ?? 0 : comic?.pageCount ?? allChapters.length;
  const isPageNavigation = pdfOriginalOpen || Boolean(comic);
  const bottomPopoverPosition = showHud
    ? hasMiniPlayer
      ? 'bottom-36 pointer-fine:md:bottom-36'
      : 'bottom-28 pointer-fine:md:bottom-20'
    : 'bottom-12';
  const undoJumpBottom =
    showHud && bottomHudHeight > 0
      ? bottomHudHeight + 12
      : 'max(48px, calc(var(--plip-safe-bottom) + 16px))';
  const navPreview = scrubPreviewChapter ?? navIndex;
  const pageLabel = translate('第 {page} / {total} 页', { page: navPreview + 1, total: navCount });

  const setNavIndex = useCallback(
    (next: number, recordUndo = false) => {
      if (pdfOriginalOpen) setPdfPageRequest(() => () => next + 1);
      else if (media && mediaEnabled) {
        // Video chapters are transcript sections: moving the scrubber must seek
        // the player, otherwise the playback clock snaps the chapter back.
        const cue =
          media.chapters[next]?.cues.find((entry) => !entry.isPlaceholder) ?? media.chapters[next]?.cues[0];
        if (recordUndo && next !== chapterIndex && currentChapter) {
          setUndoJumpTarget({ chapterIndex, chapterTitle: currentChapter.title });
        }
        if (cue) media.seek(cue.cueStart + 0.01);
        else goToChapter(next, { recordUndo });
      } else if (comic) {
        const previous = recordUndo ? comic.getPosition() : undefined;
        comic.jumpToPage(next);
        rememberComicJump(previous);
      } else goToChapter(next, { recordUndo });
    },
    [
      chapterIndex, comic, currentChapter, goToChapter, media, mediaEnabled,
      pdfOriginalOpen, rememberComicJump, setPdfPageRequest, setUndoJumpTarget,
    ],
  );

  const stepNav = useCallback(
    (step: number) => {
      if (pdfOriginalOpen) turnPdfPage(step);
      else if (comic?.mode === 'strip') comic.movePage(step > 0 ? 'next' : 'prev');
      else if (comic) {
        if (step > 0) nextPageOrChapter();
        else prevPageOrChapter();
      } else setNavIndex(navIndex + step);
    },
    [comic, navIndex, nextPageOrChapter, pdfOriginalOpen, prevPageOrChapter, setNavIndex, turnPdfPage],
  );

  const atNavStart = (pdfOriginalOpen ? navIndex : comic?.firstPageIndex ?? navIndex) <= 0;
  const atNavEnd = (pdfOriginalOpen ? navIndex : comic?.lastPageIndex ?? navIndex) >= navCount - 1;

  const mobileToolActions = useMemo(
    () =>
      buildMobileToolActions({
        notesEnabled,
        canUseAi,
        pdfOriginalOpen,
        hasOriginalPdfText,
        pluginItems: pluginMobileToolbarItems,
        toolbarContext: readerToolbarContext,
        onOpenToc: () => setActivePanel('toc'),
        onOpenNotes: () => setActivePanel('notes'),
        onOpenAppearance: () => setActivePanel('appearance'),
        onListen: handleListenButton,
        onOpenAi: openAiForBook,
      }),
    [
      canUseAi, handleListenButton, hasOriginalPdfText, locale, notesEnabled, openAiForBook,
      pdfOriginalOpen, pluginMobileToolbarItems, readerToolbarContext, setActivePanel,
    ],
  );

  return {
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
  };
}
