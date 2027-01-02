import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { translate } from '../../../lib/i18n';
import { uid } from '../../../lib/utils';
import { deleteAnnotation, deleteBookmark, saveAnnotation, saveBookmark } from '../../../lib/storage/db';
import { setMobileReaderSelection } from '../../../lib/native/mobileNative';
import { isAndroidRuntime } from '../../../lib/native/tauriBridge';
import { isIosDevice } from '../../../lib/iosKeyboard';
import {
  extractSelectionFromReader,
  getReaderSelectionBlocks,
  getReaderTextBlock,
  getReaderTextRange,
  getWordRangeAtPoint,
  isOverSelectedInitialTouch,
  snapOffsetsToSentence,
  type SelectionExtraction,
} from '../../../lib/text/annotatedText';
import {
  captureSelectionSnapshot,
  type SelectionSnapshot,
  type SelectionSource,
} from '../../../lib/reader/selectionSnapshot';
import {
  buildBookAnnotationIndex,
  EMPTY_CHAPTER_ANNOTATIONS,
  type BookAnnotationIndex,
} from '../../../lib/reader/annotationIndex';
import { plipHostEvents } from '../../../core/plugins/hostEvents';
import type { StudyLanguage } from '../../../lib/text/selectionLanguage';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import type {
  Annotation,
  BookMeta,
  Bookmark,
  ChapterData,
  HighlightColor,
  HighlightStyle,
  InlineFootnote,
} from '../../../types/book';
import { EMPTY_ANNOTATIONS } from '../readerParts';

export interface LookupSession {
  snapshot: Readonly<SelectionSnapshot>;
  sourceLanguage: StudyLanguage;
  annotation: Annotation | null;
}

export interface UseReaderAnnotationsOptions {
  book: BookMeta;
  bookRef: RefObject<BookMeta>;
  initialAnnotations: Annotation[];
  initialBookmarks: Bookmark[];
  allChapters: ChapterData[];
  currentChapter: ChapterData | undefined;
  chapterIndex: number;
  notesEnabled: boolean;
  pdfOriginalOpen: boolean;
  mediaEnabled: boolean;
  inTauri: boolean;
  leavingScreen: boolean;
  comicBlockIndex?: number;
  hasComic: boolean;
  translationLanguage: TranslationLanguage;
  inlineParagraphs?: Record<number, string>;
  readerSurfaceRef: RefObject<HTMLDivElement | null>;
  readerContentRef: RefObject<HTMLDivElement | null>;
  prevChapterElRef?: RefObject<HTMLElement | null>;
  nextChapterElRef?: RefObject<HTMLElement | null>;
  onToast: (message: string) => void;
}

export function useReaderAnnotations({
  book,
  bookRef,
  initialAnnotations,
  initialBookmarks,
  allChapters,
  currentChapter,
  chapterIndex,
  notesEnabled,
  pdfOriginalOpen,
  mediaEnabled,
  inTauri,
  leavingScreen,
  comicBlockIndex,
  hasComic,
  translationLanguage,
  inlineParagraphs,
  readerSurfaceRef,
  readerContentRef,
  prevChapterElRef,
  nextChapterElRef,
  onToast,
}: UseReaderAnnotationsOptions) {
  const [annotations, setAnnotations] = useState(initialAnnotations);
  const [bookmarks, setBookmarks] = useState(initialBookmarks);
  const [selectionState, setSelectionState] = useState<(SelectionExtraction & { chapterIndex?: number }) | null>(null);
  const [editingAnnotation, setEditingAnnotation] = useState<{
    annotation: Annotation;
    rect: DOMRect;
  } | null>(null);
  const [thoughtDrawerAnnoId, setThoughtDrawerAnnoId] = useState<string | null>(null);
  const [thoughtDraft, setThoughtDraft] = useState<Annotation | null>(null);
  const [lookup, setLookup] = useState<LookupSession | null>(null);
  const [activeFootnote, setActiveFootnote] = useState<{
    note: InlineFootnote;
    rect: DOMRect;
  } | null>(null);
  const [preferredStyle, setPreferredStyle] = useState<HighlightStyle>('wavy');
  const [preferredColor, setPreferredColor] = useState<HighlightColor>('blue');
  const markingSelection = useRef(false);
  const initialIosTouchRef = useRef<{
    x: number;
    y: number;
    expiresAt: number;
    moved: boolean;
    tapCount: number;
    active: boolean;
    clampsRemaining: number;
  } | null>(null);
  const lastIosTapRef = useRef<{ x: number; y: number; time: number; count: number } | null>(null);

  const getSelectionRoots = useCallback(
    () => [readerContentRef.current, prevChapterElRef?.current ?? null, nextChapterElRef?.current ?? null] as const,
    [nextChapterElRef, prevChapterElRef, readerContentRef],
  );

  const resolveChapterRoot = useCallback(
    (targetChapterIndex?: number) => {
      if (targetChapterIndex === undefined || targetChapterIndex === chapterIndex) {
        return readerContentRef.current;
      }
      return targetChapterIndex < chapterIndex
        ? (prevChapterElRef?.current ?? readerContentRef.current)
        : (nextChapterElRef?.current ?? readerContentRef.current);
    },
    [chapterIndex, nextChapterElRef, prevChapterElRef, readerContentRef],
  );

  // Stabilized per-chapter / per-block annotation index (reuses untouched arrays for React.memo).
  const bookAnnotationIndexRef = useRef<BookAnnotationIndex | undefined>(undefined);
  const bookAnnotationIndex = useMemo(() => {
    const next = buildBookAnnotationIndex(annotations, notesEnabled, bookAnnotationIndexRef.current);
    bookAnnotationIndexRef.current = next;
    return next;
  }, [annotations, notesEnabled]);
  const chapterAnnotationsByBlock = bookAnnotationIndex.get(chapterIndex) ?? EMPTY_CHAPTER_ANNOTATIONS;
  const originalPdfAnnotations = useMemo(
    () => (notesEnabled && pdfOriginalOpen ? annotations.filter((a) => !a.translationLanguage) : EMPTY_ANNOTATIONS),
    [annotations, notesEnabled, pdfOriginalOpen],
  );
  const thoughtDrawerAnno = useMemo(
    () => thoughtDraft ?? annotations.find((a) => a.id === thoughtDrawerAnnoId) ?? null,
    [annotations, thoughtDrawerAnnoId, thoughtDraft],
  );

  // Clear note overlays if the Notes plugin is disabled while reading.
  useEffect(() => {
    if (!notesEnabled) {
      setEditingAnnotation(null);
      setThoughtDrawerAnnoId(null);
      setThoughtDraft(null);
    }
  }, [notesEnabled]);

  const handleReaderMouseUp = useCallback(() => {
    requestAnimationFrame(() => {
      const extracted = extractSelectionFromReader(getSelectionRoots());
      if (extracted) {
        setEditingAnnotation(null);
        setActiveFootnote(null);
        setSelectionState(extracted);
      } else {
        setSelectionState(null);
      }
    });
  }, [getSelectionRoots]);

  // Guard against iOS WebKit's aggressive block-selection misfire where a single
  // stationary long-press on CJK text grabs half a paragraph or spills into the
  // next translation block. Once the initial selection is clamped to the word
  // under the finger, handle dragging and triple-tap work without interference.
  useEffect(() => {
    if (!isIosDevice() || pdfOriginalOpen || leavingScreen) return;
    const surface = readerSurfaceRef.current;
    if (!surface) return;

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        initialIosTouchRef.current = null;
        return;
      }
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('button, a, input, select, textarea, [data-selection-toolbar], [data-app-drawer]')
      ) {
        initialIosTouchRef.current = null;
        return;
      }
      const touch = event.touches[0];
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        const pad = 44;
        const nearExistingSelection =
          touch.clientX >= rect.left - pad &&
          touch.clientX <= rect.right + pad &&
          touch.clientY >= rect.top - pad &&
          touch.clientY <= rect.bottom + pad;
        if (nearExistingSelection) {
          initialIosTouchRef.current = null;
          return;
        }
      }
      const now = performance.now();
      const prevTap = lastIosTapRef.current;
      const isConsecutiveTap =
        prevTap !== null &&
        now - prevTap.time < 420 &&
        Math.hypot(touch.clientX - prevTap.x, touch.clientY - prevTap.y) < 28;
      const tapCount = isConsecutiveTap ? prevTap.count + 1 : 1;
      lastIosTapRef.current = { x: touch.clientX, y: touch.clientY, time: now, count: tapCount };

      // Preserve intentional triple-tap paragraph selection.
      if (tapCount >= 3) {
        initialIosTouchRef.current = null;
        return;
      }

      initialIosTouchRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        expiresAt: now + 2200,
        moved: false,
        tapCount,
        active: true,
        clampsRemaining: 2,
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const gesture = initialIosTouchRef.current;
      if (!gesture || !gesture.active) return;
      if (event.touches.length !== 1) {
        gesture.moved = true;
        gesture.active = false;
        initialIosTouchRef.current = null;
        return;
      }
      const touch = event.touches[0];
      if (Math.hypot(touch.clientX - gesture.x, touch.clientY - gesture.y) >= 14) {
        gesture.moved = true;
        gesture.active = false;
        initialIosTouchRef.current = null;
      }
    };

    const onTouchEnd = () => {
      const gesture = initialIosTouchRef.current;
      if (!gesture) return;
      gesture.active = false;
      gesture.expiresAt = Math.min(gesture.expiresAt, performance.now() + 260);
    };

    const onTouchCancel = () => {
      const gesture = initialIosTouchRef.current;
      if (!gesture) return;
      // On iOS WKWebView, native long-press text selection fires `touchcancel`
      // right as UIKit claims the touch. Keep the touch point alive briefly so
      // the immediately following `selectionchange` can clamp an accidental block grab.
      gesture.active = false;
      if (gesture.moved) {
        initialIosTouchRef.current = null;
      } else {
        gesture.expiresAt = Math.min(gesture.expiresAt, performance.now() + 650);
      }
    };

    surface.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    surface.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
    surface.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
    surface.addEventListener('touchcancel', onTouchCancel, { capture: true, passive: true });
    return () => {
      initialIosTouchRef.current = null;
      surface.removeEventListener('touchstart', onTouchStart, true);
      surface.removeEventListener('touchmove', onTouchMove, true);
      surface.removeEventListener('touchend', onTouchEnd, true);
      surface.removeEventListener('touchcancel', onTouchCancel, true);
    };
  }, [leavingScreen, pdfOriginalOpen, readerSurfaceRef]);

  // Suppress native iOS/Android selection toolbars while a reader selection is active.
  useEffect(() => {
    if (!inTauri || (!isIosDevice() && !isAndroidRuntime()) || leavingScreen) return;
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
          readerSelection = Boolean(
            textLayer &&
              readerSurfaceRef.current?.contains(textLayer) &&
              textLayer.contains(range.commonAncestorContainer),
          );
        } else {
          readerSelection = Boolean(getReaderSelectionBlocks(getSelectionRoots(), range));
        }
      }
      if (readerSelection === active) return;
      active = readerSelection;
      setMobileReaderSelection(active);
    };
    const releaseNativeMenu = () => {
      if (!active) return;
      active = false;
      setMobileReaderSelection(false);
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
  }, [getSelectionRoots, inTauri, leavingScreen, pdfOriginalOpen, readerSurfaceRef]);

  // Track touch/keyboard selection changes inside the reader surface.
  useEffect(() => {
    if (pdfOriginalOpen || leavingScreen) return;
    let timer = 0;
    const onSelectionChange = () => {
      window.clearTimeout(timer);
      const roots = getSelectionRoots();
      const sel = window.getSelection();

      // Synchronously clamp an accidental giant initial long-press on iOS before
      // debouncing the toolbar update, so native selection handles snap immediately.
      const gesture = initialIosTouchRef.current;
      if (gesture) {
        const now = performance.now();
        if (now > gesture.expiresAt || gesture.moved || gesture.tapCount >= 3 || gesture.clampsRemaining <= 0) {
          initialIosTouchRef.current = null;
        } else if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
          const extracted = extractSelectionFromReader(roots);
          if (extracted) {
            const fullSelected = extracted.multiBlockQuote ?? extracted.quote;
            if (isOverSelectedInitialTouch(fullSelected, extracted.spansBlocks)) {
              const wordRange = getWordRangeAtPoint(roots, gesture.x, gesture.y);
              if (wordRange) {
                gesture.clampsRemaining -= 1;
                gesture.expiresAt = Math.min(gesture.expiresAt, now + 350);
                if (gesture.clampsRemaining <= 0) initialIosTouchRef.current = null;
                sel.removeAllRanges();
                sel.addRange(wordRange);
              } else {
                initialIosTouchRef.current = null;
              }
            }
          }
        }
      }

      timer = window.setTimeout(() => {
        const currentRoots = getSelectionRoots();
        const currentSel = window.getSelection();
        if (!currentSel || currentSel.isCollapsed || currentSel.rangeCount === 0) {
          setSelectionState((prev) => (prev ? null : prev));
          return;
        }
        // Once the selection settles cleanly, stop guarding so handle dragging is unrestricted.
        if (initialIosTouchRef.current && !initialIosTouchRef.current.active) {
          initialIosTouchRef.current = null;
        }
        const extracted = extractSelectionFromReader(currentRoots);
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
  }, [getSelectionRoots, leavingScreen, pdfOriginalOpen]);

  const activeSelection = selectionState ?? editingAnnotation?.annotation;
  useEffect(() => {
    if (!activeSelection?.translationLanguage) return;
    if (
      activeSelection.translationLanguage !== translationLanguage ||
      inlineParagraphs?.[activeSelection.blockIndex]?.slice(activeSelection.startOffset, activeSelection.endOffset) !==
        activeSelection.quote
    ) {
      setSelectionState(null);
      setEditingAnnotation(null);
    }
  }, [activeSelection, inlineParagraphs, translationLanguage]);

  const findSelectedMark = useCallback(() => {
    if (!selectionState) return undefined;
    const targetChapter = selectionState.chapterIndex ?? chapterIndex;
    return annotations.find(
      (item) =>
        item.chapterIndex === targetChapter &&
        item.blockIndex === selectionState.blockIndex &&
        item.translationLanguage === selectionState.translationLanguage &&
        (!selectionState.translationLanguage || item.quote === selectionState.quote) &&
        item.startOffset === selectionState.startOffset &&
        item.endOffset === selectionState.endOffset,
    );
  }, [annotations, chapterIndex, selectionState]);

  const createMarkFromSelection = useCallback(
    (style: HighlightStyle, color: HighlightColor): Annotation | null => {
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
    },
    [allChapters, book.id, chapterIndex, currentChapter, selectionState],
  );

  const clearReaderSelection = useCallback(() => {
    setSelectionState(null);
    window.getSelection()?.removeAllRanges();
  }, []);

  const handleUpdateAnnotation = useCallback(
    async (updated: Annotation) => {
      const existed = annotations.some((item) => item.id === updated.id);
      await saveAnnotation(updated);
      setAnnotations((prev) =>
        prev.some((item) => item.id === updated.id)
          ? prev.map((item) => (item.id === updated.id ? updated : item))
          : [...prev, updated],
      );
      plipHostEvents.emit(existed ? 'annotation:updated' : 'annotation:created', {
        bookId: updated.bookId,
        annotationId: updated.id,
        isPrivate: Boolean(bookRef.current.isPrivate),
      });
    },
    [annotations, bookRef],
  );

  const handleApplyMark = useCallback(
    async (style: HighlightStyle, color: HighlightColor) => {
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
            current?.annotation.id === updated.id ? { ...current, annotation: updated } : current,
          );
        } else {
          clearReaderSelection();
        }
      } catch {
        onToast(translate('笔记保存失败，请重试。'));
      } finally {
        markingSelection.current = false;
      }
    },
    [clearReaderSelection, createMarkFromSelection, editingAnnotation, findSelectedMark, handleUpdateAnnotation, onToast],
  );

  const handleSnapToSentence = useCallback(() => {
    if (!selectionState || selectionState.spansBlocks) return;
    const snapped = snapOffsetsToSentence(
      selectionState.fullBlockText,
      selectionState.startOffset,
      selectionState.endOffset,
    );
    const range = getReaderTextRange(
      resolveChapterRoot(selectionState.chapterIndex),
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
  }, [resolveChapterRoot, selectionState]);

  const handleOpenWriteThoughtFromToolbar = useCallback(() => {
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
  }, [clearReaderSelection, createMarkFromSelection, editingAnnotation, findSelectedMark, preferredColor, preferredStyle]);

  const handleSaveLookupTranslation = useCallback(
    async (text: string) => {
      if (!lookup?.annotation) return;
      const original = lookup.annotation;
      const annotation = annotations.find((item) => item.id === original.id) ?? original;
      const selectedText = lookup.snapshot.text;
      const content = annotation.quote === selectedText ? text : `${selectedText}\n\n${text}`;
      if (annotation.thoughts.some((thought) => thought.content === content)) return;
      const now = Date.now();
      await handleUpdateAnnotation({
        ...annotation,
        updatedAt: now,
        thoughts: [...annotation.thoughts, { id: uid('th'), content, createdAt: now, updatedAt: now }],
      });
    },
    [annotations, handleUpdateAnnotation, lookup],
  );

  const handleDeleteAnnotation = useCallback(
    async (id: string) => {
      await deleteAnnotation(id);
      setAnnotations((prev) => prev.filter((a) => a.id !== id));
      setEditingAnnotation(null);
      plipHostEvents.emit('annotation:deleted', {
        bookId: bookRef.current.id,
        annotationId: id,
        isPrivate: Boolean(bookRef.current.isPrivate),
      });
    },
    [bookRef],
  );

  const handleSaveAiAsThought = useCallback(
    async (content: string, quote?: string, blockIdx?: number) => {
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
      onToast(translate('已存为读书笔记'));
    },
    [book.id, chapterIndex, currentChapter, onToast],
  );

  const handleToggleBookmark = useCallback(async () => {
    if (!currentChapter) return;
    const firstPara = currentChapter.blocks.find((b) => b.type === 'paragraph');
    const excerpt =
      firstPara && 'text' in firstPara ? firstPara.text.slice(0, 90) : currentChapter.title;
    const existing = bookmarks.find(
      (b) => b.chapterIndex === chapterIndex && (!hasComic || b.blockIndex === comicBlockIndex),
    );
    if (existing) {
      await deleteBookmark(existing.id);
      setBookmarks((prev) => prev.filter((b) => b.id !== existing.id));
    } else {
      const bm: Bookmark = {
        id: uid('bm'),
        bookId: book.id,
        chapterIndex,
        chapterTitle: currentChapter.title,
        blockIndex: comicBlockIndex ?? 0,
        excerpt,
        createdAt: Date.now(),
      };
      await saveBookmark(bm);
      setBookmarks((prev) => [bm, ...prev]);
    }
  }, [book.id, bookmarks, chapterIndex, comicBlockIndex, currentChapter, hasComic]);

  const handleClickAnnotation = useCallback((anno: Annotation, rect: DOMRect) => {
    if (!notesEnabled) return;
    setSelectionState(null);
    setActiveFootnote(null);
    setEditingAnnotation({ annotation: anno, rect });
  }, [notesEnabled]);

  const handleOpenThought = useCallback((anno: Annotation) => {
    if (!notesEnabled) return;
    setSelectionState(null);
    setEditingAnnotation(null);
    setThoughtDrawerAnnoId(anno.id);
  }, [notesEnabled]);

  const handleClickFootnote = useCallback((note: InlineFootnote, rect: DOMRect) => {
    setSelectionState(null);
    setEditingAnnotation(null);
    setActiveFootnote({ note, rect });
  }, []);

  const activeToolbarRect = selectionState?.rect ?? editingAnnotation?.rect ?? null;
  const activeQuoteText = selectionState?.quote ?? editingAnnotation?.annotation.quote ?? '';
  const activeTranslationLanguage = selectionState?.translationLanguage ?? editingAnnotation?.annotation.translationLanguage;
  const activeBlockIndexForSelection =
    selectionState?.blockIndex ?? editingAnnotation?.annotation.blockIndex ?? 0;

  const selectionSource: SelectionSource = pdfOriginalOpen
    ? 'pdf'
    : mediaEnabled
      ? 'media-cue'
      : isIosDevice()
        ? 'ios-native'
        : 'reflow';

  const captureActiveSelectionSnapshot = useCallback(
    (options?: { preferMultiBlock?: boolean }): Readonly<SelectionSnapshot> | null => {
      const text = options?.preferMultiBlock
        ? (selectionState?.multiBlockQuote ?? activeQuoteText)
        : activeQuoteText;
      if (!text) return null;
      const targetChapter = selectionState?.chapterIndex ?? editingAnnotation?.annotation.chapterIndex ?? chapterIndex;
      const language =
        activeTranslationLanguage ??
        (typeof book.language === 'string' ? book.language : book.language?.[0]);
      return captureSelectionSnapshot({
        bookId: book.id,
        isPrivate: Boolean(book.isPrivate),
        chapterIndex: targetChapter,
        blockIndex: activeBlockIndexForSelection,
        text,
        startOffset: activeSelection?.startOffset ?? 0,
        endOffset: activeSelection?.endOffset ?? text.length,
        language,
        source: selectionSource,
      });
    },
    [
      activeBlockIndexForSelection,
      activeQuoteText,
      activeSelection?.endOffset,
      activeSelection?.startOffset,
      activeTranslationLanguage,
      book.id,
      book.isPrivate,
      book.language,
      chapterIndex,
      editingAnnotation?.annotation.chapterIndex,
      selectionSource,
      selectionState?.chapterIndex,
      selectionState?.multiBlockQuote,
    ],
  );

  const getLiveSelectionRect = useCallback((): DOMRect | null => {
    const roots = getSelectionRoots();
    if (editingAnnotation) {
      const targetRoot = resolveChapterRoot(editingAnnotation.annotation.chapterIndex);
      const marks = targetRoot?.querySelectorAll<HTMLElement>(
        `[data-annotation-id="${editingAnnotation.annotation.id}"]`,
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
        if (getReaderSelectionBlocks(roots, range)) {
          const r = range.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) return r;
        }
      }
      const blockEl = getReaderTextBlock(
        resolveChapterRoot(selectionState.chapterIndex),
        selectionState.blockIndex,
        selectionState.translationLanguage,
      );
      if (blockEl) return blockEl.getBoundingClientRect();
    }
    return null;
  }, [editingAnnotation, getSelectionRoots, resolveChapterRoot, selectionState]);

  const hasCurrentChapterBookmark = bookmarks.some(
    (b) => b.chapterIndex === chapterIndex && (!hasComic || b.blockIndex === comicBlockIndex),
  );

  return {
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
    clearReaderSelection,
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
  };
}
