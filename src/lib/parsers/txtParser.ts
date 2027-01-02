import { translate } from '../i18n';
import { sectionTitle } from '../utils/chapterTitles.ts';
import type { BookBlock, BookMeta, ChapterData, ParsedBookResult } from '../../types/book';
import { createBookId, parseTitleAndAuthorFromFilename, pickCoverTheme } from './coverGenerator';

/**
 * Auto-detect UTF-8 / UTF-16 / GB18030 (GBK) encoding for Chinese & English TXT files.
 */
export function decodeTextBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);

  // Check BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  // Try strict UTF-8 first
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return utf8;
  } catch {
    // Fallback to GB18030 (superset of GBK & GB2312)
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }
}

const CHAPTER_PATTERNS: RegExp[] = [
  /^\s*第[零一二三四五六七八九十百千万两0-9]{1,8}[章节回卷集部篇幕折]\s*(?:[:：、.\s].{0,42})?$/,
  /^\s*(?:序言|序章|自序|前言|楔子|引子|开篇|卷首语|导读|导言|尾声|终章|后记|番外|附录)(?:\s*[:：、.\s-].{0,36})?$/,
  /^\s*(?:Chapter|CHAPTER|Part|PART|Section|SECTION|Book|BOOK)\s+(?:[0-9IVXLCDM]+)(?:\s*[:.\-—]\s*.{0,50})?$/,
  /^\s*(?:卷|篇|部)[零一二三四五六七八九十百千万0-9]{1,4}\s+.{1,40}$/,
  /^\s*[一二三四五六七八九十百]{1,4}[、.．]\s*[^\s，。！？；：]{2,32}$/,
];

function isChapterHeading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 56) return false;
  // Avoid matching normal dialogue or sentences ending with Chinese punctuation
  if (/[。！？；,”“]$/.test(trimmed) && trimmed.length > 22) return false;
  return CHAPTER_PATTERNS.some((re) => re.test(trimmed));
}

function linesToBlocks(lines: string[], chapterTitle?: string): BookBlock[] {
  const blocks: BookBlock[] = [];
  if (chapterTitle) {
    blocks.push({ type: 'heading', level: 1, text: chapterTitle });
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/\u3000+/g, ' ').trim();
    if (!line) continue;
    if (/^[-=*_~—–]{4,}$/.test(line)) {
      blocks.push({ type: 'divider' });
      continue;
    }
    blocks.push({ type: 'paragraph', text: line });
  }
  return blocks;
}

function splitLongTextIntoChunks(
  lines: string[],
  bookTitle: string,
  targetChars = 7500
): Array<{ title: string; lines: string[] }> {
  const chunks: Array<{ title: string; lines: string[] }> = [];
  let currentLines: string[] = [];
  let currentChars = 0;

  const hardLimit = Math.round(targetChars * 1.5);
  for (const line of lines) {
    currentLines.push(line);
    currentChars += line.length;
    if ((currentChars >= targetChars && line.trim() === '') || currentChars >= hardLimit) {
      chunks.push({
        title: chunks.length === 0 ? translate("{bookTitle} · 第 1 节", { bookTitle }) : sectionTitle(chunks.length),
        lines: currentLines,
      });
      currentLines = [];
      currentChars = 0;
    }
  }

  if (currentLines.some((l) => l.trim().length > 0)) {
    chunks.push({
      title: chunks.length === 0 ? bookTitle : sectionTitle(chunks.length),
      lines: currentLines,
    });
  }

  return chunks;
}

export async function parseTxtFile(file: File): Promise<ParsedBookResult> {
  const buffer = await file.arrayBuffer();
  const text = decodeTextBuffer(buffer);
  const rawLines = text.split(/\r\n|\r|\n/);

  const { title: guessedTitle, author: guessedAuthor } = parseTitleAndAuthorFromFilename(file.name);
  let title = guessedTitle;
  let author = guessedAuthor;

  // Peek first 15 lines for embedded author/title metadata
  for (let i = 0; i < Math.min(15, rawLines.length); i++) {
    const l = rawLines[i].trim();
    const authorMatch = l.match(/^(?:作者|著|Author)[:：]\s*(.{1,30})$/i);
    if (authorMatch && author === '本地书籍') {
      author = authorMatch[1].trim();
    }
    const titleMatch = l.match(/^(?:书名|标题|Title)[:：]\s*(.{1,50})$/i);
    if (titleMatch) {
      title = titleMatch[1].trim().replace(/^《|》$/g, '');
    }
  }

  const detectedChapters: Array<{ title: string; lines: string[] }> = [];
  let currentTitle = translate("前言");
  let currentLines: string[] = [];
  let headingCount = 0;

  for (const line of rawLines) {
    if (isChapterHeading(line)) {
      if (currentLines.some((l) => l.trim().length > 0)) {
        detectedChapters.push({ title: currentTitle, lines: currentLines });
      }
      currentTitle = line.trim();
      currentLines = [];
      headingCount++;
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.some((l) => l.trim().length > 0)) {
    detectedChapters.push({
      title: headingCount === 0 ? title : currentTitle,
      lines: currentLines,
    });
  }

  // If no headings found and text is long, automatically split into comfortable reading chapters
  const finalSections =
    headingCount === 0 && text.length > 10000
      ? splitLongTextIntoChunks(rawLines, title)
      : detectedChapters.length > 0
      ? detectedChapters
      : [{ title, lines: [translate("（空文档）")] }];

  const bookId = createBookId(file.name, file.size);
  const chapters: ChapterData[] = [];
  let totalChars = 0;

  finalSections.forEach((sec, idx) => {
    const blocks = linesToBlocks(sec.lines, sec.title);
    const charCount = blocks.reduce((sum, b) => sum + ('text' in b ? b.text.length : 0), 0);
    totalChars += charCount;
    chapters.push({
      id: `${bookId}:${idx}`,
      bookId,
      index: idx,
      title: sec.title,
      level: 0,
      charCount,
      blocks,
    });
  });

  const firstParagraph = chapters[0]?.blocks.find((b) => b.type === 'paragraph');
  const description =
    firstParagraph && 'text' in firstParagraph
      ? firstParagraph.text.slice(0, 120)
      : undefined;

  const meta: BookMeta = {
    id: bookId,
    title,
    author,
    description,
    format: 'txt',
    fileName: file.name,
    fileSize: file.size,
    coverTheme: pickCoverTheme(title + author),
    totalChapters: chapters.length,
    totalChars,
    toc: chapters.map((c) => ({
      index: c.index,
      title: c.title,
      level: c.level,
      charCount: c.charCount,
    })),
    group: '默认书架',
    addedAt: Date.now(),
    progress: {
      chapterIndex: 0,
      blockIndex: 0,
      scrollRatio: 0,
      percent: 0,
    },
    readingSeconds: 0,
    finished: false,
  };

  return { meta, chapters };
}
