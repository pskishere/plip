import type { Annotation } from '../../types/book';
import type { TranslationLanguage } from '../ai/bookTranslation';

export type AnnotationBlockKey = string | number;
export type ChapterAnnotationMap = ReadonlyMap<AnnotationBlockKey, Annotation[]>;
export type BookAnnotationIndex = ReadonlyMap<number, ChapterAnnotationMap>;

export const EMPTY_CHAPTER_ANNOTATIONS: ChapterAnnotationMap = new Map();

export function annotationBlockKey(
  blockIndex: number,
  translationLanguage?: TranslationLanguage,
): AnnotationBlockKey {
  return translationLanguage ? `${translationLanguage}:${blockIndex}` : blockIndex;
}

function sameAnnotationList(a: readonly Annotation[] | undefined, b: readonly Annotation[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Group a book's annotations by `chapterIndex` -> `annotationBlockKey`, reusing
 * identical per-block arrays and per-chapter maps from `previous` so editing or
 * adding one highlight does not invalidate `React.memo(BlockRenderer)` on
 * untouched paragraphs or chapters.
 */
export function buildBookAnnotationIndex(
  annotations: readonly Annotation[],
  enabled: boolean,
  previous?: BookAnnotationIndex,
): BookAnnotationIndex {
  if (!enabled || annotations.length === 0) {
    return previous && previous.size === 0 ? previous : new Map();
  }

  const rawByChapter = new Map<number, Map<AnnotationBlockKey, Annotation[]>>();
  for (const anno of annotations) {
    let chapterMap = rawByChapter.get(anno.chapterIndex);
    if (!chapterMap) {
      chapterMap = new Map();
      rawByChapter.set(anno.chapterIndex, chapterMap);
    }
    const key = annotationBlockKey(anno.blockIndex, anno.translationLanguage);
    const list = chapterMap.get(key);
    if (list) list.push(anno);
    else chapterMap.set(key, [anno]);
  }

  const nextIndex = new Map<number, ChapterAnnotationMap>();
  let indexChanged = !previous || previous.size !== rawByChapter.size;

  for (const [chapterIndex, rawChapterMap] of rawByChapter) {
    const prevChapterMap = previous?.get(chapterIndex);
    let chapterChanged = !prevChapterMap || prevChapterMap.size !== rawChapterMap.size;
    const stabilizedChapterMap = new Map<AnnotationBlockKey, Annotation[]>();

    for (const [blockKey, list] of rawChapterMap) {
      const prevList = prevChapterMap?.get(blockKey);
      if (sameAnnotationList(prevList, list)) {
        stabilizedChapterMap.set(blockKey, prevList!);
      } else {
        chapterChanged = true;
        stabilizedChapterMap.set(blockKey, list);
      }
    }

    if (!chapterChanged && prevChapterMap) {
      nextIndex.set(chapterIndex, prevChapterMap);
    } else {
      indexChanged = true;
      nextIndex.set(chapterIndex, stabilizedChapterMap);
    }
  }

  return !indexChanged && previous ? previous : nextIndex;
}
