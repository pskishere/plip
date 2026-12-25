import { useEffect, useEffectEvent, type Dispatch, type SetStateAction } from 'react';
import { DismissStack } from '../../../lib/reader/dismissStack';
import { resolveHostCommands, type PluginEnabledPredicate } from '../../../core/plugins/hostSlots';
import type { BookMeta, ReaderSettings } from '../../../types/book';
import type { ActivePanel } from '../readerParts';
import type { TocTab } from '../ReaderDrawers';

export interface UseReaderKeyboardOptions {
  leavingScreen: boolean;
  book: BookMeta;
  chapterIndex: number;
  totalChapters: number;
  activePanel: ActivePanel;
  tocTab: TocTab | null;
  hasSelectionOrEditing: boolean;
  hasActiveFootnote: boolean;
  autoScrollActive: boolean;
  searchBarOpen: boolean;
  searchHitCount: number;
  pdfOriginalOpen: boolean;
  hasOriginalPdfText: boolean;
  isPaginatedMode: boolean;
  comicDirection?: 'ltr' | 'rtl';
  mediaToggle?: () => void;
  mediaSkip?: (delta: number) => void;
  isDark: boolean;
  notesEnabled: boolean;
  isPluginEnabled: PluginEnabledPredicate;
  setActivePanel: Dispatch<SetStateAction<ActivePanel>>;
  setShowHud: Dispatch<SetStateAction<boolean>>;
  setAutoScrollActive: Dispatch<SetStateAction<boolean>>;
  setAutoScrollPaused: Dispatch<SetStateAction<boolean>>;
  clearSelectionAndEditing: () => void;
  clearActiveFootnote: () => void;
  dismissSearch: () => void;
  stepSearchHit: (delta: 1 | -1) => void;
  returnToBookshelf: () => void;
  turnPdfPage: (step: number) => void;
  nextPageOrChapter: () => void;
  prevPageOrChapter: () => void;
  jumpToChapter: (index: number) => void;
  toggleAutoScroll: () => void;
  onUpdateSettings: (patch: Partial<ReaderSettings>) => void;
  cycleReadingMode: () => void;
  startAtReadingPosition: () => void;
  openAiForBook: () => void;
  handleToggleBookmark: () => void;
  toggleFullscreen: () => void;
  onToast: (message: string) => void;
}

/**
 * Single-mount global keyboard shortcut handler for the reader (uses React 19
 * `useEffectEvent` so `window.addEventListener('keydown')` attaches once instead
 * of tearing down on every selection, panel, or chapter change).
 */
export function useReaderKeyboard(opts: UseReaderKeyboardOptions): void {
  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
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
      opts.setActivePanel('search');
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'g' && opts.searchBarOpen && opts.searchHitCount > 0) {
      e.preventDefault();
      opts.stepSearchHit(e.shiftKey ? -1 : 1);
      return;
    }

    if (e.key === 'Escape') {
      const stack = new DismissStack();
      stack.push(opts.returnToBookshelf, 'exit');
      if (opts.hasSelectionOrEditing) {
        stack.push(opts.clearSelectionAndEditing, 'mode');
      }
      if (opts.autoScrollActive) stack.push(() => opts.setAutoScrollActive(false), 15);
      if (opts.searchBarOpen) stack.push(opts.dismissSearch, 'drawer');
      if (opts.activePanel !== 'none') stack.push(() => opts.setActivePanel('none'), 25);
      if (opts.hasActiveFootnote) stack.push(opts.clearActiveFootnote, 'popover');
      stack.dismissTop();
      return;
    }

    if (isTyping || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const key = e.key.toLowerCase();
    const tocShortcut = opts.tocTab !== null && (key === 't' || key === 'o');
    if (opts.activePanel !== 'none' && !tocShortcut) return;

    switch (e.key) {
      case 'ArrowRight':
      case 'j':
      case 'J':
      case 'PageDown':
        e.preventDefault();
        if (e.key === 'ArrowRight' && opts.mediaSkip) opts.mediaSkip(5);
        else if (opts.pdfOriginalOpen) opts.turnPdfPage(1);
        else if (e.key === 'ArrowRight' && opts.comicDirection === 'rtl' && opts.isPaginatedMode) opts.prevPageOrChapter();
        else opts.nextPageOrChapter();
        break;
      case 'ArrowLeft':
      case 'k':
      case 'K':
      case 'PageUp':
        e.preventDefault();
        if (e.key === 'ArrowLeft' && opts.mediaSkip) opts.mediaSkip(-5);
        else if (opts.pdfOriginalOpen) opts.turnPdfPage(-1);
        else if (e.key === 'ArrowLeft' && opts.comicDirection === 'rtl' && opts.isPaginatedMode) opts.nextPageOrChapter();
        else opts.prevPageOrChapter();
        break;
      case ' ':
        if (target?.closest('button, a[href]')) return;
        e.preventDefault();
        if (opts.mediaToggle) opts.mediaToggle();
        else if (opts.pdfOriginalOpen) opts.turnPdfPage(e.shiftKey ? -1 : 1);
        else if (opts.autoScrollActive) opts.setAutoScrollPaused((p) => !p);
        else if (e.shiftKey) opts.prevPageOrChapter();
        else opts.nextPageOrChapter();
        break;
      case '[':
        if (opts.chapterIndex > 0) opts.jumpToChapter(opts.chapterIndex - 1);
        break;
      case ']':
        if (opts.chapterIndex < opts.totalChapters - 1) opts.jumpToChapter(opts.chapterIndex + 1);
        break;
      case 'h':
      case 'H':
        opts.setShowHud((v) => !v);
        break;
      case 'g':
      case 'G':
        if (!opts.pdfOriginalOpen) opts.toggleAutoScroll();
        break;
      case 't':
      case 'T':
        opts.setActivePanel((p) => (p === 'toc' ? 'none' : 'toc'));
        break;
      case 'n':
      case 'N':
        if (opts.notesEnabled) opts.setActivePanel((p) => (p === 'notes' ? 'none' : 'notes'));
        break;
      case 'a':
      case 'A':
        opts.setActivePanel((p) => (p === 'appearance' ? 'none' : 'appearance'));
        break;
      case 'd':
      case 'D':
        opts.onUpdateSettings({ theme: opts.isDark ? 'light' : 'dark' });
        break;
      case 'm':
      case 'M':
        opts.cycleReadingMode();
        break;
      case 'r':
      case 'R':
        if (!opts.pdfOriginalOpen || opts.hasOriginalPdfText) opts.startAtReadingPosition();
        break;
      case 'i':
      case 'I':
        opts.openAiForBook();
        break;
      case 'o':
      case 'O':
        opts.setActivePanel((p) => (p === 'mindmap' ? 'none' : 'mindmap'));
        break;
      case 'b':
      case 'B':
        opts.handleToggleBookmark();
        break;
      case 'f':
      case 'F':
        opts.toggleFullscreen();
        break;
      case '?':
        opts.setActivePanel((p) => (p === 'shortcuts' ? 'none' : 'shortcuts'));
        break;
      default: {
        if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) break;
        const lowerKey = e.key.toLowerCase();
        const cmdCtx = {
          scope: 'reader' as const,
          isPrivate: Boolean(opts.book.isPrivate),
          activeBook: opts.book,
          activePanel: opts.activePanel,
          openPanel: (panel: ActivePanel) => opts.setActivePanel(panel),
          togglePanel: (panel: ActivePanel) => opts.setActivePanel((p) => (p === panel ? 'none' : panel)),
          toast: opts.onToast,
        };
        const matched = resolveHostCommands(cmdCtx, opts.isPluginEnabled).find(
          (cmd) => cmd.shortcut?.toLowerCase() === lowerKey,
        );
        if (matched) {
          e.preventDefault();
          void matched.execute(cmdCtx);
        }
        break;
      }
    }
  });

  useEffect(() => {
    if (opts.leavingScreen) return;
    const listener = (e: KeyboardEvent) => onKeyDown(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [opts.leavingScreen]);
}
