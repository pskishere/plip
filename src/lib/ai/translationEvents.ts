import type { ChapterTranslationUpdate } from './wholeBookTranslationCore';

export type { ChapterTranslationUpdate };

export const WHOLE_BOOK_TRANSLATION_CHANGED_EVENT = 'plip:whole-book-translation-changed';
export const CHAPTER_TRANSLATION_UPDATED_EVENT = 'plip:chapter-translation-updated';

/**
 * Notify any open reader view in this window that a background worker or live
 * responder persisted newly translated paragraphs for a chapter, so the reader
 * displays them immediately without re-running a translation model.
 */
export function emitChapterTranslationUpdated(update: ChapterTranslationUpdate): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ChapterTranslationUpdate>(CHAPTER_TRANSLATION_UPDATED_EVENT, {
    detail: update,
  }));
}
