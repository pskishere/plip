import type { ChapterData } from '../../types/book';

const STANDALONE_LABELS = new Set([
  'cover', 'front cover', 'back cover', 'title', 'title page',
  'toc', 'contents', 'table of contents', 'copyright', 'credits',
  'colophon', 'index', 'end', 'fin', 'blank',
  '封面', '总封面', '總封面', '封底', '书名页', '書名頁', '扉页', '扉頁',
  '版权页', '版權頁', '目录', '目錄', '插图', '插圖', '彩页', '彩頁',
  '卷首', '卷末', '完', '表紙', '裏表紙', '中表紙', '目次', '奥付',
]);

const LABEL_WORDS = new Set([
  'page', 'pg', 'p', 'image', 'img', 'pic', 'picture', 'photo', 'scan',
  'fig', 'figure', 'plate', 'slide', 'frame', 'panel', 'spread', 'sheet',
  'vol', 'volume', 'v', 'ch', 'chap', 'chapter', 'c', 'ep', 'episode',
  'part', 'pt', 'no', 'num', 'issue', 'book', 'bk', 'sec', 'section',
  'file', 'cover', 'front', 'back', 'title', 'toc', 'index', 'split',
  'text', 'item', 'left', 'right', 'l', 'r', 'a', 'b', 'end', 'fin',
  'extra', 'omake', 'bonus', 'color', 'colour', 'raw', 'hq', 'hd',
]);

const LABEL_EXTENSIONS = [
  '.jpeg', '.jpg', '.png', '.gif', '.webp', '.bmp', '.avif', '.svg',
  '.xhtml', '.html', '.htm',
];

const CJK_NUMERAL_OR_DIGIT = /[0-9０-９一二三四五六七八九十百千万〇零兩两]/;
const CJK_NUMBER_BODY = /^[0-9０-９一二三四五六七八九十百千万〇零兩两 \t._−—–/()（）-]+$/;
const ASCII_FILENAME_STEM = /^[A-Za-z0-9０-９._-]+$/;
const ASCII_LABEL_SEPARATORS = /^[ \t._−—–/#()（）[\]【】:-]*$/;

export function isComicPageLabel(
  text: string,
  kind: string,
  chapterTitle: string,
  bookTitle: string,
): boolean {
  const label = text.trim();
  if (!label) return true;
  if (kind !== 'paragraph' && kind !== 'heading') return false;
  const charLen = [...label].length;
  if (label === chapterTitle.trim() && charLen <= 48) return true;
  if (charLen > 24) return false;
  if (charLen >= 2 && bookTitle.startsWith(label)) return true;

  const lower = label.toLowerCase();
  if (STANDALONE_LABELS.has(label) || STANDALONE_LABELS.has(lower)) return true;

  if (label.startsWith('卷')) {
    const volume = label.slice(1).replace(/目[录錄]$/, '');
    if (volume && CJK_NUMERAL_OR_DIGIT.test(volume) && CJK_NUMBER_BODY.test(volume)) {
      return true;
    }
  }

  const cjkUnitMatch = /^第?(.+)[页頁话話回章卷集册冊部篇]$/.exec(label);
  if (cjkUnitMatch) {
    const inner = cjkUnitMatch[1];
    if (CJK_NUMERAL_OR_DIGIT.test(inner) && CJK_NUMBER_BODY.test(inner)) {
      return true;
    }
  }

  let stem = lower;
  let hadExtension = false;
  for (const ext of LABEL_EXTENSIONS) {
    if (stem.endsWith(ext) && stem.length > ext.length) {
      stem = stem.slice(0, -ext.length);
      hadExtension = true;
      break;
    }
  }

  if (hadExtension && /[0-9０-９]/.test(stem) && ASCII_FILENAME_STEM.test(stem)) {
    return true;
  }

  let hasDigit = false;
  let hasWord = false;
  const tokenPattern = /[a-z]+|[0-9０-９]+|[^a-z0-9０-９]+/g;
  for (const match of stem.matchAll(tokenPattern)) {
    const token = match[0];
    if (/^[a-z]+$/.test(token)) {
      if (!LABEL_WORDS.has(token)) return false;
      hasWord = true;
    } else if (/^[0-9０-９]+$/.test(token)) {
      hasDigit = true;
    } else if (!ASCII_LABEL_SEPARATORS.test(token)) {
      return false;
    }
  }

  return hasDigit || (hadExtension && hasWord);
}

export function comicImagesInChapter(chapter: Pick<ChapterData, 'title' | 'blocks'>, bookTitle: string) {
  const images: number[] = [];
  let labels = 0;
  for (const [index, block] of chapter.blocks.entries()) {
    if (block.type === 'image') images.push(index);
    else if (block.type === 'divider') continue;
    else if ((block.type === 'heading' || block.type === 'paragraph') &&
      isComicPageLabel(block.text, block.type, chapter.title, bookTitle)) {
      if (block.text.trim()) labels += 1;
    } else return undefined;
  }
  return labels <= Math.max(1, images.length) ? images : undefined;
}
