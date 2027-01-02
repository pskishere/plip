import { useCallback, useMemo, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { translate } from '../../../lib/i18n';
import { getReaderTextBlock } from '../../../lib/text/annotatedText';
import { suggestStudyLanguage } from '../../../lib/text/selectionLanguage';
import type { TranslationLanguage } from '../../../lib/ai/bookTranslation';
import type { SelectionSnapshot } from '../../../lib/reader/selectionSnapshot';
import type {
  Annotation,
  BookMeta,
  ChapterData,
  HighlightColor,
  HighlightStyle,
} from '../../../types/book';
import type { ActivePanel } from '../readerParts';
import type { LookupSession } from './useReaderAnnotations';

export interface PendingAiQuotePayload {
  text: string;
  blockIndex: number;
  autoTrigger?: boolean;
  prompt?: string;
}

export interface UseReaderSelectionActionsOptions {
  book: BookMeta;
  allChapters: ChapterData[];
  chapterIndex: number;
  notesEnabled: boolean;
  aiEnabled: boolean;
  pdfOriginalOpen: boolean;
  activeQuoteText: string;
  activeCopyText?: string;
  activeTranslationLanguage?: TranslationLanguage;
  selectionBlockIndex?: number;
  editingAnnotation: { annotation: Annotation } | null;
  preferredStyle: HighlightStyle;
  preferredColor: HighlightColor;
  readerContentRef: RefObject<HTMLDivElement | null>;
  prevChapterElRef: RefObject<HTMLElement | null>;
  nextChapterElRef: RefObject<HTMLElement | null>;
  captureActiveSelectionSnapshot: (options?: { preferMultiBlock?: boolean }) => SelectionSnapshot | null;
  clearSelectionAndEditing: () => void;
  findSelectedMark: () => Annotation | null | undefined;
  createMarkFromSelection: (style: HighlightStyle, color: HighlightColor) => Annotation | null;
  handleDeleteAnnotation: (id: string) => Promise<void>;
  setLookup: Dispatch<SetStateAction<LookupSession | null>>;
  setPendingAiQuote: Dispatch<SetStateAction<PendingAiQuotePayload | null>>;
  setActivePanel: Dispatch<SetStateAction<ActivePanel>>;
  onOpenAgentDrawer?: (opts?: {
    prompt?: string;
    quote?: string;
    imageDataUrl?: string;
    bookId?: string;
    autoSend?: boolean;
  }) => void;
  onStartListening: (
    chapterIndex: number,
    blockIndex: number,
    language?: TranslationLanguage | null,
    textOffset?: number,
  ) => void;
  onToast: (message: string) => void;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (e.g. WKWebView without clipboard activation).
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('aria-hidden', 'true');
  textarea.setAttribute('inputmode', 'none');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  textarea.style.fontSize = '16px';
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

export function useReaderSelectionActions({
  book,
  allChapters,
  chapterIndex,
  notesEnabled,
  aiEnabled,
  pdfOriginalOpen,
  activeQuoteText,
  activeCopyText,
  activeTranslationLanguage,
  selectionBlockIndex,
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
}: UseReaderSelectionActionsOptions) {
  const selectionToolbarContext = useMemo(
    () => ({
      notesEnabled,
      aiEnabled,
      isPrivate: Boolean(book.isPrivate),
      bookId: book.id,
      selectedText: activeCopyText || activeQuoteText,
      chapterIndex,
      blockIndex: selectionBlockIndex ?? editingAnnotation?.annotation.blockIndex,
      closeToolbar: clearSelectionAndEditing,
      toast: onToast,
    }),
    [
      activeCopyText, activeQuoteText, aiEnabled, book.id, book.isPrivate, chapterIndex, clearSelectionAndEditing,
      editingAnnotation?.annotation.blockIndex, notesEnabled, onToast, selectionBlockIndex,
    ],
  );

  const handleSelectionCopy = useCallback(async () => {
    const snapshot = captureActiveSelectionSnapshot({ preferMultiBlock: true });
    if (!snapshot) {
      clearSelectionAndEditing();
      return;
    }
    const copied = await copyTextWithFallback(snapshot.text);
    clearSelectionAndEditing();
    onToast(translate(copied ? '已复制' : '复制失败'));
  }, [captureActiveSelectionSnapshot, clearSelectionAndEditing, onToast]);

  const handleSelectionLookup = useCallback(() => {
    const snapshot = captureActiveSelectionSnapshot({ preferMultiBlock: true });
    const annotation = notesEnabled
      ? (editingAnnotation?.annotation ?? findSelectedMark() ?? createMarkFromSelection(preferredStyle, preferredColor))
      : null;
    clearSelectionAndEditing();
    if (!snapshot) return;
    setLookup({
      snapshot,
      sourceLanguage: suggestStudyLanguage(snapshot.text, activeTranslationLanguage ?? book.language),
      annotation,
    });
  }, [
    activeTranslationLanguage, book.language, captureActiveSelectionSnapshot, clearSelectionAndEditing,
    createMarkFromSelection, editingAnnotation?.annotation, findSelectedMark, notesEnabled, preferredColor,
    preferredStyle, setLookup,
  ]);

  const handleSelectionAskAi = useCallback(() => {
    const snapshot = captureActiveSelectionSnapshot({ preferMultiBlock: true });
    const translatedQuotePrompt = activeTranslationLanguage ? translate('请结合上下文解释这段译文。') : undefined;
    clearSelectionAndEditing();
    if (!snapshot) return;
    if (onOpenAgentDrawer) {
      onOpenAgentDrawer({
        bookId: snapshot.bookId,
        quote: snapshot.text,
        prompt: translatedQuotePrompt ?? translate('请结合全书上下文与原著相关段落，为我深度解读并赏析这段原文。'),
        autoSend: true,
      });
    } else {
      setPendingAiQuote({
        text: snapshot.text,
        blockIndex: snapshot.blockIndex,
        autoTrigger: true,
        prompt: translatedQuotePrompt,
      });
      setActivePanel('ai');
    }
  }, [
    activeTranslationLanguage, captureActiveSelectionSnapshot, clearSelectionAndEditing,
    onOpenAgentDrawer, setActivePanel, setPendingAiQuote,
  ]);

  const handleSelectionSpeakHere = useCallback(() => {
    const snapshot = captureActiveSelectionSnapshot();
    const lang = activeTranslationLanguage ?? null;
    clearSelectionAndEditing();
    if (!snapshot) return;
    const surface =
      snapshot.chapterIndex === chapterIndex
        ? readerContentRef.current
        : snapshot.chapterIndex < chapterIndex
          ? prevChapterElRef.current
          : nextChapterElRef.current;
    const sourceBlock = allChapters[snapshot.chapterIndex]?.blocks[snapshot.blockIndex];
    const text = pdfOriginalOpen
      ? (sourceBlock && 'text' in sourceBlock ? sourceBlock.text : undefined)
      : getReaderTextBlock(surface, snapshot.blockIndex, lang ?? undefined)?.dataset.plainText;
    const textOffset =
      text?.slice(snapshot.startOffset, snapshot.endOffset) === snapshot.text ? snapshot.startOffset : undefined;
    onStartListening(snapshot.chapterIndex, snapshot.blockIndex, lang, textOffset);
  }, [
    activeTranslationLanguage, allChapters, captureActiveSelectionSnapshot, chapterIndex,
    clearSelectionAndEditing, nextChapterElRef, onStartListening, pdfOriginalOpen,
    prevChapterElRef, readerContentRef,
  ]);

  const handleSelectionDelete = useCallback(() => {
    if (!editingAnnotation) return;
    void handleDeleteAnnotation(editingAnnotation.annotation.id).catch(() =>
      onToast(translate('笔记删除失败，请重试。')),
    );
  }, [editingAnnotation, handleDeleteAnnotation, onToast]);

  const askAiAboutQuote = useCallback(
    (quote: string, blockIndex: number) => {
      if (onOpenAgentDrawer) {
        onOpenAgentDrawer({
          bookId: book.id,
          quote,
          prompt: translate('请结合前后文和全书内容，帮我理解这句话的含义与启发。'),
          autoSend: true,
        });
      } else {
        setPendingAiQuote({ text: quote, blockIndex, autoTrigger: true });
        setActivePanel('ai');
      }
    },
    [book.id, onOpenAgentDrawer, setActivePanel, setPendingAiQuote],
  );

  return {
    selectionToolbarContext,
    handleSelectionCopy,
    handleSelectionLookup,
    handleSelectionAskAi,
    handleSelectionSpeakHere,
    handleSelectionDelete,
    askAiAboutQuote,
  };
}
