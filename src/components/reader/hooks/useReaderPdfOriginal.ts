import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { translate } from '../../../lib/i18n';
import type { BookMeta, BookMetaUpdate, ChapterData, ReadingProgress } from '../../../types/book';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import { pdfPageForPosition, pdfPositionForPage } from '../pdfPageLocations';
import type { ActivePanel } from '../readerParts';

export interface UseReaderPdfOriginalOptions {
  book: BookMeta;
  leavingScreen: boolean;
  pdfOriginalOpen: boolean;
  setPdfOriginalOpen: Dispatch<SetStateAction<boolean>>;
  pdfSpread: boolean;
  allChapters: ChapterData[];
  chapterIndex: number;
  currentChapter: ChapterData | undefined;
  initialChapterIndex?: number;
  initialBlockIndex?: number;
  isPaginatedMode: boolean;
  pageIndex: number;
  pageStepPx: number;
  pageForBlock: (
    blockIndex: number,
    step: number,
    textOffset?: number,
    translationLanguage?: TranslationLanguage,
  ) => number | undefined;
  chaptersFullyLoadedRef: MutableRefObject<boolean>;
  lastSavedProgressRef: MutableRefObject<Omit<ReadingProgress, 'pageIndex'> & { pageIndex?: number | null }>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  readerContentRef: RefObject<HTMLDivElement | null>;
  stopAutoScrollRef: MutableRefObject<() => void>;
  ensureAllChaptersLoaded: () => Promise<boolean>;
  finishScrollSave: (save?: boolean) => void;
  goToChapter: (
    nextIndex: number,
    options?: {
      openLastPage?: boolean;
      jumpBlock?: number;
      jumpTextOffset?: number;
      jumpTranslationLanguage?: TranslationLanguage;
      recordUndo?: boolean;
      keepPageDrag?: boolean;
    },
  ) => void;
  setActivePanel: Dispatch<SetStateAction<ActivePanel>>;
  setSelectionState: (value: null) => void;
  setEditingAnnotation: (value: null) => void;
  setActiveFootnote: (value: null) => void;
  setScrubPreviewChapter: Dispatch<SetStateAction<number | null>>;
  setShowHud: Dispatch<SetStateAction<boolean>>;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
  onToast: (message: string) => void;
}

export function useReaderPdfOriginal({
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
}: UseReaderPdfOriginalOptions) {
  const [openingPdfOriginal, setOpeningPdfOriginal] = useState(false);
  const pendingPdfOpen = useRef<Promise<boolean> | null>(null);
  const resumeOriginalOnOpen = useRef(pdfOriginalOpen);
  const initialPdfProgress = useRef(book.progress);
  const [pdfPageRequest, setPdfPageRequest] = useState<((pageCount: number) => number) | null>(null);
  const [pdfPageInfo, setPdfPageInfo] = useState<{ page: number; count: number } | null>(null);
  const pdfToggleRef = useRef<HTMLButtonElement>(null);
  const lastOriginalPage = useRef<{ page: number; chapterIndex: number; blockIndex: number } | null>(null);

  useEffect(() => {
    if (leavingScreen) {
      pendingPdfOpen.current = null;
      setOpeningPdfOriginal(false);
    }
    return () => {
      pendingPdfOpen.current = null;
    };
  }, [leavingScreen]);

  const cancelPendingPdfOpen = useCallback(() => {
    if (pendingPdfOpen.current) {
      pendingPdfOpen.current = null;
      setOpeningPdfOriginal(false);
    }
  }, []);

  const hasOriginalPdfText = useMemo(
    () =>
      pdfOriginalOpen &&
      allChapters.some(
        (chapter) =>
          chapter.blocks.some(
            (block, index) =>
              'text' in block && (index > 0 || block.type !== 'heading' || block.text !== chapter.title),
          ) || chapter.blocks.every((block) => block.type !== 'image'),
      ),
    [pdfOriginalOpen, allChapters],
  );

  const getInitialPdfPage = useCallback(
    (pageCount: number) => {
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
      const savedPage = lastSavedProgressRef.current.pdfSourcePage;
      if (!lastPage && savedPage !== undefined && savedPage > 0 && savedPage <= pageCount) {
        const savedPosition = pdfPositionForPage(allChapters, pageCount, savedPage);
        if (savedPosition) lastPage = { ...savedPosition, page: savedPage };
      }
      const currentViewport = scrollContainerRef.current?.getBoundingClientRect();
      const getBlockRect = (index: number) =>
        readerContentRef.current?.querySelector(`[data-block-idx="${index}"]`)?.getBoundingClientRect();
      if (lastPage?.chapterIndex === chapterIndex) {
        const rect = getBlockRect(lastPage.blockIndex);
        const stillVisible = isPaginatedMode
          ? pageForBlock(lastPage.blockIndex, pageStepPx) === pageIndex
          : rect && currentViewport && rect.bottom > currentViewport.top + 52 && rect.top < currentViewport.bottom;
        if (stillVisible) return lastPage.page;
      }

      let blockIndex = lastSavedProgressRef.current.blockIndex;
      if (currentChapter && isPaginatedMode) {
        for (const index of currentChapter.blocks.keys()) {
          const textPage = pageForBlock(index, pageStepPx);
          if (textPage !== undefined && textPage <= pageIndex) blockIndex = index;
          if (textPage === pageIndex) break;
        }
      } else if (currentViewport) {
        const blocks = readerContentRef.current?.querySelectorAll('[data-block-idx]');
        const firstVisible = Array.from(blocks ?? []).find(
          (block) => block.getBoundingClientRect().bottom > currentViewport.top + 52,
        );
        if (firstVisible) blockIndex = Number(firstVisible.getAttribute('data-block-idx'));
      }
      return pdfPageForPosition(allChapters, pageCount, chapterIndex, blockIndex);
    },
    [
      allChapters, chapterIndex, currentChapter, initialBlockIndex, initialChapterIndex, isPaginatedMode,
      lastSavedProgressRef, pageForBlock, pageIndex, pageStepPx, readerContentRef, scrollContainerRef,
    ],
  );

  const turnPdfPage = useCallback(
    (step: number) => {
      if (!pdfPageInfo) return;
      setPdfPageRequest((previous: ((pageCount: number) => number) | null) => {
        const { count, page } = pdfPageInfo;
        // A spread shows two pages, so one turn moves past both of them.
        const stride = pdfSpread ? 2 : 1;
        const current = previous?.(count) ?? page;
        const next = Math.min(count, Math.max(1, current + step * stride));
        return () => next;
      });
    },
    [pdfPageInfo, pdfSpread],
  );

  const handleOriginalPageChange = useCallback(
    (page: number, pageCount: number, initial: boolean) => {
      setPdfPageInfo({ page, count: pageCount });
      const target = pdfPositionForPage(allChapters, pageCount, page);
      const alignEbook = !initial || resumeOriginalOnOpen.current;
      resumeOriginalOnOpen.current = false;
      if (target) {
        lastOriginalPage.current = { ...target, page };
        if (alignEbook) goToChapter(target.chapterIndex, { jumpBlock: target.blockIndex });
      }
      onUpdateBook(book.id, { lastReadAt: Date.now(), progress: { pdfSourcePage: page } });
    },
    [allChapters, book.id, goToChapter, onUpdateBook],
  );

  const closePdfOriginal = useCallback(() => {
    setPdfOriginalOpen(false);
    setScrubPreviewChapter(null);
    setShowHud(true);
    onUpdateBook(book.id, { lastReadAt: Date.now(), progress: { pdfLayout: 'reflow' } });
    window.requestAnimationFrame(() => pdfToggleRef.current?.focus());
  }, [book.id, onUpdateBook, setPdfOriginalOpen, setScrubPreviewChapter, setShowHud]);

  const openPdfOriginal = useCallback(async () => {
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
        onToast(translate('无法加载书籍正文。'));
        return;
      }
    }
    finishScrollSave(true);
    stopAutoScrollRef.current();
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
  }, [
    book.id, chaptersFullyLoadedRef, ensureAllChaptersLoaded, finishScrollSave, onToast, onUpdateBook,
    setActiveFootnote, setActivePanel, setEditingAnnotation, setPdfOriginalOpen, setScrubPreviewChapter,
    setSelectionState, setShowHud, stopAutoScrollRef,
  ]);

  const handleTogglePdfOriginal = useCallback(() => {
    if (pdfOriginalOpen) closePdfOriginal();
    else void openPdfOriginal();
  }, [closePdfOriginal, openPdfOriginal, pdfOriginalOpen]);

  const handleClearPdfPage = useCallback(() => setPdfPageInfo(null), []);

  return {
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
    openPdfOriginal,
    handleTogglePdfOriginal,
    handleClearPdfPage,
  };
}
