import { translate } from '../i18n';

/**
 * The title of a chapter that has no heading of its own.
 *
 * The parsers, the reader and the notes all fall back to a numbered title
 * when the source has none, so the wording lives here.
 */
export function chapterTitle(index: number): string {
  return translate('第 {value1} 章', { value1: index + 1 });
}

/**
 * The title of a section that has no heading of its own.
 */
export function sectionTitle(index: number): string {
  return translate('第 {value1} 节', { value1: index + 1 });
}
