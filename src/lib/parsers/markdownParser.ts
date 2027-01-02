import { translate } from '../i18n';
import { sectionTitle } from '../utils/chapterTitles.ts';
import type { BookBlock, BookMeta, ChapterData, ParsedBookResult } from '../../types/book';
import { createBookId, parseTitleAndAuthorFromFilename, pickCoverTheme } from './coverGenerator';
import { decodeTextBuffer } from './txtParser';

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .trim();
}

function parseMarkdownBlocks(lines: string[]): BookBlock[] {
  const blocks: BookBlock[] = [];
  let inCode = false;
  let codeLang = '';
  let codeLines: string[] = [];
  let paraBuffer: string[] = [];

  const flushPara = () => {
    if (paraBuffer.length > 0) {
      const joined = stripInlineMarkdown(paraBuffer.join(' '));
      if (joined) {
        blocks.push({ type: 'paragraph', text: joined });
      }
      paraBuffer = [];
    }
  };

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^```(\w*)\s*$/);
    if (fenceMatch) {
      flushPara();
      if (!inCode) {
        inCode = true;
        codeLang = fenceMatch[1] || '';
        codeLines = [];
      } else {
        blocks.push({
          type: 'code',
          text: codeLines.join('\n'),
          language: codeLang || undefined,
        });
        inCode = false;
        codeLang = '';
        codeLines = [];
      }
      continue;
    }

    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }

    const line = rawLine.trim();
    if (!line) {
      flushPara();
      continue;
    }

    if (/^([-*_])\1{2,}$/.test(line)) {
      flushPara();
      blocks.push({ type: 'divider' });
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushPara();
      const level = Math.min(3, headingMatch[1].length) as 1 | 2 | 3;
      blocks.push({
        type: 'heading',
        level,
        text: stripInlineMarkdown(headingMatch[2]),
      });
      continue;
    }

    if (line.startsWith('>')) {
      flushPara();
      const quoteText = stripInlineMarkdown(line.replace(/^>+\s*/, ''));
      if (quoteText) {
        blocks.push({ type: 'quote', text: quoteText });
      }
      continue;
    }

    const ulMatch = line.match(/^[-*+]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      blocks.push({
        type: 'list-item',
        ordered: false,
        text: stripInlineMarkdown(ulMatch[1]),
      });
      continue;
    }

    const olMatch = line.match(/^(\d+[.)])\s+(.+)$/);
    if (olMatch) {
      flushPara();
      blocks.push({
        type: 'list-item',
        ordered: true,
        marker: olMatch[1],
        text: stripInlineMarkdown(olMatch[2]),
      });
      continue;
    }

    paraBuffer.push(line);
  }

  flushPara();
  if (inCode && codeLines.length > 0) {
    blocks.push({ type: 'code', text: codeLines.join('\n'), language: codeLang || undefined });
  }

  return blocks;
}

export async function parseMarkdownFile(file: File): Promise<ParsedBookResult> {
  const buffer = await file.arrayBuffer();
  const text = decodeTextBuffer(buffer).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');

  const { title: guessedTitle, author: guessedAuthor } = parseTitleAndAuthorFromFilename(file.name);
  let title = guessedTitle;
  let author = guessedAuthor;

  // Strip YAML frontmatter if present
  let startLine = 0;
  if (lines[0]?.trim() === '---') {
    const endIdx = lines.slice(1).findIndex((l) => l.trim() === '---');
    if (endIdx > 0) {
      for (const fmLine of lines.slice(1, endIdx + 1)) {
        const tm = fmLine.match(/^title:\s*["']?(.+?)["']?\s*$/i);
        if (tm) title = tm[1].trim();
        const am = fmLine.match(/^author:\s*["']?(.+?)["']?\s*$/i);
        if (am) author = am[1].trim();
      }
      startLine = endIdx + 2;
    }
  }

  const contentLines = lines.slice(startLine);

  // Split by H1 or H2 headings (prefer H2 if only one H1 exists as document title)
  let inCode = false;
  const h1Indices: number[] = [];
  const h2Indices: number[] = [];

  contentLines.forEach((line, idx) => {
    if (/^```/.test(line.trim())) {
      inCode = !inCode;
      return;
    }
    if (inCode) return;
    if (/^#\s+/.test(line.trim())) h1Indices.push(idx);
    else if (/^##\s+/.test(line.trim())) h2Indices.push(idx);
  });

  if (h1Indices.length === 1 && title === guessedTitle) {
    title = stripInlineMarkdown(contentLines[h1Indices[0]].replace(/^#\s+/, '')) || title;
  }

  const splitPoints = h1Indices.length >= 2 ? h1Indices : h2Indices.length >= 2 ? h2Indices : [];
  const sections: Array<{ title: string; level: number; lines: string[] }> = [];

  if (splitPoints.length > 0) {
    if (splitPoints[0] > 0) {
      const preface = contentLines.slice(0, splitPoints[0]);
      if (preface.some((l) => l.trim().length > 0)) {
        sections.push({ title: translate("导言"), level: 0, lines: preface });
      }
    }
    for (let i = 0; i < splitPoints.length; i++) {
      const start = splitPoints[i];
      const end = i + 1 < splitPoints.length ? splitPoints[i + 1] : contentLines.length;
      const headingLine = contentLines[start].trim();
      const headingTitle = stripInlineMarkdown(headingLine.replace(/^#+\s+/, ''));
      sections.push({
        title: headingTitle || sectionTitle(i),
        level: 0,
        lines: contentLines.slice(start, end),
      });
    }
  } else {
    sections.push({ title, level: 0, lines: contentLines });
  }

  const bookId = createBookId(file.name, file.size);
  const chapters: ChapterData[] = [];
  let totalChars = 0;

  sections.forEach((sec, idx) => {
    const blocks = parseMarkdownBlocks(sec.lines);
    if (blocks.length === 0) {
      blocks.push({ type: 'heading', level: 1, text: sec.title });
    }
    const charCount = blocks.reduce((sum, b) => sum + ('text' in b ? b.text.length : 0), 0);
    totalChars += charCount;
    chapters.push({
      id: `${bookId}:${idx}`,
      bookId,
      index: idx,
      title: sec.title,
      level: sec.level,
      charCount,
      blocks,
    });
  });

  const firstPara = chapters[0]?.blocks.find((b) => b.type === 'paragraph');
  const meta: BookMeta = {
    id: bookId,
    title,
    author,
    description: firstPara && 'text' in firstPara ? firstPara.text.slice(0, 120) : undefined,
    format: 'md',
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
