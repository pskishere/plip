import { zipSync, type Zippable } from 'fflate';
import type { BookBlock, BookMeta, ChapterData, TocItem } from '../../types/book';
import { resolveBookAssetUrl } from '../native/bookAssets';
import { saveNativeBinaryFile } from '../native/tauriBridge';
import {
  getAllChaptersForBook,
  getBook,
  getChapterTranslation,
  saveBookWithChapters,
} from '../storage/db';
import { uid } from '../utils';
import {
  translationLanguages,
  type ChapterTranslation,
  type TranslationLanguage,
} from './bookTranslation';
import {
  describeChapterSource,
  hasReusableChapterTranslation,
} from './wholeBookTranslationCore';

export type TranslatedBookExportMode = 'translated' | 'bilingual';

export interface TranslatedBookCoverage {
  translatedChapters: number;
  totalChapters: number;
  translatedParagraphs: number;
  totalParagraphs: number;
  percent: number;
}

export interface BuiltTranslatedChapter {
  chapter: ChapterData;
  /** Parallel flag marking blocks inserted as translated counterparts in bilingual mode. */
  isTranslationBlock: boolean[];
}

export interface BuiltTranslatedBook {
  meta: BookMeta;
  chapters: ChapterData[];
  chapterDetails: BuiltTranslatedChapter[];
  stats: TranslatedBookCoverage;
}

export const LIBRARY_BOOK_CREATED_EVENT = 'plip:library-book-created';

const MAX_EMBEDDED_IMAGE_BYTES = 16 * 1024 * 1024;
const TEXT_ENCODER = new TextEncoder();

export function normalizeExportLanguageTag(language: TranslationLanguage): string {
  if (language === 'zh-CN-baihua') return 'zh-CN';
  if (language === 'zh-TW-baihua') return 'zh-TW';
  return language;
}

export function defaultTranslatedBookTitle(
  sourceTitle: string,
  targetLanguage: TranslationLanguage,
  mode: TranslatedBookExportMode,
): string {
  const cleanTitle = sourceTitle.trim() || 'Untitled';
  const langLabel = translationLanguages[targetLanguage] ?? targetLanguage;
  return mode === 'bilingual'
    ? `${cleanTitle}（${langLabel}·双语）`
    : `${cleanTitle}（${langLabel}）`;
}

export function sanitizeEpubFileName(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const base = cleaned || 'translated-book';
  return base.toLowerCase().endsWith('.epub') ? base : `${base}.epub`;
}

function blockCharCount(block: BookBlock): number {
  switch (block.type) {
    case 'heading':
    case 'paragraph':
    case 'quote':
    case 'code':
    case 'list-item':
      return block.text.length;
    case 'table':
      return (
        block.headers.reduce((sum, cell) => sum + cell.length, 0)
        + block.rows.reduce((sum, row) => sum + row.reduce((rowSum, cell) => rowSum + cell.length, 0), 0)
        + (block.caption?.length ?? 0)
      );
    case 'image':
    case 'video':
      return (block.caption?.length ?? 0) + (block.type === 'image' ? (block.alt?.length ?? 0) : 0);
    case 'divider':
      return 0;
  }
}

function isTranslatableTextBlock(
  block: BookBlock,
): block is Extract<BookBlock, { type: 'heading' | 'paragraph' | 'quote' | 'list-item' }> {
  return (
    (block.type === 'heading'
      || block.type === 'paragraph'
      || block.type === 'quote'
      || block.type === 'list-item')
    && block.text.trim().length > 0
  );
}

function extractUsableParagraphs(
  chapter: ChapterData,
  saved: ChapterTranslation | undefined,
  liveParagraphs?: Record<number, string>,
): Record<number, string> {
  const { signature } = describeChapterSource(chapter);
  const result: Record<number, string> = {};
  const reusable = saved?.packId
    ? Boolean(saved.signature === signature && Object.keys(saved.paragraphs ?? {}).length > 0)
    : hasReusableChapterTranslation(saved, signature, saved?.engine ?? 'hy_mt');
  if (reusable && saved) {
    for (const [key, value] of Object.entries(saved.paragraphs ?? {})) {
      if (typeof value === 'string' && value.trim()) {
        result[Number(key)] = value.trim();
      }
    }
  }
  if (liveParagraphs) {
    for (const [key, value] of Object.entries(liveParagraphs)) {
      if (typeof value === 'string' && value.trim() && !result[Number(key)]) {
        result[Number(key)] = value.trim();
      }
    }
  }
  return result;
}

/**
 * Pure builder that turns a source book + saved chapter translations into a
 * self-contained translated or bilingual Plip book (`BookMeta` + `ChapterData[]`).
 */
export function buildTranslatedBookData(params: {
  sourceBook: BookMeta;
  sourceChapters: readonly ChapterData[];
  translationsByChapter: ReadonlyMap<number, ChapterTranslation | undefined>;
  liveParagraphsByChapter?: ReadonlyMap<number, Record<number, string> | undefined>;
  targetLanguage: TranslationLanguage;
  mode: TranslatedBookExportMode;
  title?: string;
  newBookId?: string;
  now?: number;
}): BuiltTranslatedBook {
  const {
    sourceBook,
    sourceChapters,
    translationsByChapter,
    liveParagraphsByChapter,
    targetLanguage,
    mode,
  } = params;
  const newBookId = params.newBookId ?? uid('book');
  const now = params.now ?? Date.now();
  const resolvedTitle = params.title?.trim() || defaultTranslatedBookTitle(sourceBook.title, targetLanguage, mode);

  const ordered = [...sourceChapters].sort((a, b) => a.index - b.index);
  let totalParagraphs = 0;
  let translatedParagraphs = 0;
  let translatedChapters = 0;
  let totalChars = 0;

  const chapterDetails: BuiltTranslatedChapter[] = [];
  const toc: TocItem[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const srcChapter = ordered[i];
    const paragraphs = extractUsableParagraphs(
      srcChapter,
      translationsByChapter.get(srcChapter.index),
      liveParagraphsByChapter?.get(srcChapter.index),
    );

    const outBlocks: BookBlock[] = [];
    const isTranslationBlock: boolean[] = [];
    let chapterTranslatable = 0;
    let chapterTranslated = 0;
    let translatedChapterHeading: string | undefined;

    for (let blockIdx = 0; blockIdx < srcChapter.blocks.length; blockIdx += 1) {
      const block = srcChapter.blocks[blockIdx];
      if (!isTranslatableTextBlock(block)) {
        outBlocks.push(structuredClone(block));
        isTranslationBlock.push(false);
        continue;
      }

      chapterTranslatable += 1;
      const translatedText = paragraphs[blockIdx]?.trim();
      if (!translatedText) {
        outBlocks.push(structuredClone(block));
        isTranslationBlock.push(false);
        continue;
      }

      chapterTranslated += 1;
      if (
        translatedChapterHeading === undefined
        && block.type === 'heading'
        && block.text.trim() === srcChapter.title.trim()
      ) {
        translatedChapterHeading = translatedText;
      }

      if (mode === 'translated') {
        outBlocks.push({
          ...structuredClone(block),
          text: translatedText,
        });
        isTranslationBlock.push(true);
      } else {
        // Bilingual mode: keep original block, then place its translation right underneath.
        outBlocks.push(structuredClone(block));
        isTranslationBlock.push(false);
        if (block.type === 'quote') {
          outBlocks.push({ type: 'quote', text: translatedText });
        } else if (block.type === 'paragraph') {
          outBlocks.push({
            type: 'paragraph',
            text: translatedText,
            ...(block.isPoetry ? { isPoetry: true } : {}),
            ...(block.align ? { align: block.align } : {}),
          });
        } else {
          outBlocks.push({ type: 'paragraph', text: translatedText });
        }
        isTranslationBlock.push(true);
      }
    }

    totalParagraphs += chapterTranslatable;
    translatedParagraphs += chapterTranslated;
    if (chapterTranslated > 0) translatedChapters += 1;

    const charCount = outBlocks.reduce((sum, b) => sum + blockCharCount(b), 0);
    totalChars += charCount;

    const chapterTitle =
      mode === 'translated' && translatedChapterHeading
        ? translatedChapterHeading
        : srcChapter.title;

    const nextChapter: ChapterData = {
      id: `${newBookId}_ch_${i}`,
      bookId: newBookId,
      index: i,
      title: chapterTitle,
      level: srcChapter.level,
      charCount,
      blocks: outBlocks,
    };

    chapterDetails.push({ chapter: nextChapter, isTranslationBlock });
    toc.push({
      index: i,
      title: chapterTitle,
      level: srcChapter.level,
      charCount,
    });
  }

  const percent =
    totalParagraphs > 0
      ? Math.min(100, Math.round((translatedParagraphs / totalParagraphs) * 100))
      : 0;

  const langTag = normalizeExportLanguageTag(targetLanguage);
  const fileName = sanitizeEpubFileName(resolvedTitle);
  const meta: BookMeta = {
    id: newBookId,
    title: resolvedTitle,
    author: sourceBook.author,
    ...(sourceBook.description ? { description: sourceBook.description } : {}),
    ...(sourceBook.publisher ? { publisher: sourceBook.publisher } : {}),
    language: langTag,
    format: 'epub',
    fileName,
    fileSize: 0,
    ...(sourceBook.coverDataUrl ? { coverDataUrl: sourceBook.coverDataUrl } : {}),
    coverTheme: sourceBook.coverTheme,
    totalChapters: chapterDetails.length,
    totalChars,
    toc,
    group: sourceBook.group,
    ...(sourceBook.isPrivate ? { isPrivate: true } : {}),
    addedAt: now,
    progress: {
      chapterIndex: 0,
      blockIndex: 0,
      scrollRatio: 0,
      percent: 0,
    },
    readingSeconds: 0,
    finished: false,
  };

  return {
    meta,
    chapters: chapterDetails.map((item) => item.chapter),
    chapterDetails,
    stats: {
      translatedChapters,
      totalChapters: chapterDetails.length,
      translatedParagraphs,
      totalParagraphs,
      percent,
    },
  };
}

// ============================================================================
// Standard EPUB 3.0 Packer (fflate, zero extra dependencies)
// ============================================================================

function escapeXml(raw: string): string {
  // Strip illegal XML 1.0 control characters before entity escaping.
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeDataUrlImage(
  dataUrl: string,
): { mime: string; ext: string; bytes: Uint8Array } | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim());
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const ext =
    mime === 'image/jpeg' || mime === 'image/jpg'
      ? 'jpg'
      : mime === 'image/png'
        ? 'png'
        : mime === 'image/webp'
          ? 'webp'
          : mime === 'image/gif'
            ? 'gif'
            : mime === 'image/svg+xml'
              ? 'svg'
              : null;
  if (!ext) return null;
  try {
    const cleanB64 = match[2].replace(/\s+/g, '');
    const binary = atob(cleanB64);
    if (binary.length === 0 || binary.length > MAX_EMBEDDED_IMAGE_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mime: mime === 'image/jpg' ? 'image/jpeg' : mime, ext, bytes };
  } catch {
    return null;
  }
}

interface EmbeddedEpubImage {
  id: string;
  href: string;
  mime: string;
  bytes: Uint8Array;
  isCover?: boolean;
}

const EPUB_STYLESHEET = `body {
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Serif CJK SC", Georgia, serif;
  line-height: 1.75;
  margin: 0;
  padding: 0 0.4em;
  word-wrap: break-word;
}
h1, h2, h3 {
  line-height: 1.35;
  margin: 1.4em 0 0.65em;
  font-weight: 600;
}
p {
  margin: 0.65em 0;
}
p.poetry {
  white-space: pre-wrap;
  margin-left: 1.2em;
}
p.align-center {
  text-align: center;
}
p.align-right {
  text-align: right;
}
.tr {
  color: #52525b;
  margin-top: 0.25em;
  margin-bottom: 1.15em;
}
.tr-heading {
  font-weight: 500;
  font-size: 1.05em;
}
.tr-list {
  margin-left: 1.4em;
}
blockquote {
  margin: 0.9em 0;
  padding: 0.2em 0 0.2em 1em;
  border-left: 3px solid #d4d4d8;
  color: #3f3f46;
}
blockquote.tr {
  border-left-color: #a1a1aa;
  color: #52525b;
}
pre {
  background: #f4f4f5;
  padding: 0.8em 1em;
  border-radius: 6px;
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.88em;
  line-height: 1.5;
}
ul, ol {
  margin: 0.7em 0;
  padding-left: 1.5em;
}
li {
  margin: 0.35em 0;
}
figure {
  margin: 1.2em 0;
  text-align: center;
}
figure img {
  max-width: 100%;
  height: auto;
}
figcaption {
  font-size: 0.85em;
  color: #71717a;
  margin-top: 0.4em;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 1em 0;
  font-size: 0.92em;
}
th, td {
  border: 1px solid #d4d4d8;
  padding: 0.45em 0.65em;
  text-align: left;
}
th {
  background: #f4f4f5;
  font-weight: 600;
}
hr {
  border: none;
  border-top: 1px solid #e4e4e7;
  margin: 1.5em 20%;
}
.footnotes {
  margin-top: 2em;
  padding-top: 0.8em;
  border-top: 1px solid #e4e4e7;
  font-size: 0.85em;
  color: #52525b;
}
`;

function renderChapterXhtml(params: {
  detail: BuiltTranslatedChapter;
  langTag: string;
  mode: TranslatedBookExportMode;
  registerImage: (src: string) => string | null;
}): string {
  const { detail, langTag, mode, registerImage } = params;
  const { chapter, isTranslationBlock } = detail;
  const bodyParts: string[] = [];
  const chapterFootnotes: Array<{ num: number; label: string; content: string }> = [];

  const appendFootnotes = (block: BookBlock): string => {
    if (!('footnotes' in block) || !block.footnotes?.length) return '';
    const refs: string[] = [];
    for (const fn of block.footnotes) {
      const num = chapterFootnotes.length + 1;
      chapterFootnotes.push({ num, label: fn.label || String(num), content: fn.content });
      refs.push(`<sup id="fnref-${num}"><a href="#fn-${num}">[${escapeXml(fn.label || String(num))}]</a></sup>`);
    }
    return refs.join('');
  };

  let openListTag: 'ul' | 'ol' | null = null;
  const closeList = () => {
    if (openListTag) {
      bodyParts.push(`</${openListTag}>`);
      openListTag = null;
    }
  };

  // Emit chapter heading if the first block is not already a matching heading.
  const firstBlock = chapter.blocks[0];
  const hasLeadingHeading =
    firstBlock?.type === 'heading'
    && firstBlock.text.trim() === chapter.title.trim();
  if (!hasLeadingHeading && chapter.title.trim()) {
    bodyParts.push(`<h1>${escapeXml(chapter.title.trim())}</h1>`);
  }

  for (let i = 0; i < chapter.blocks.length; i += 1) {
    const block = chapter.blocks[i];
    const isBilingualTr = mode === 'bilingual' && isTranslationBlock[i];
    const prevBlock = i > 0 ? chapter.blocks[i - 1] : undefined;

    if (block.type === 'list-item') {
      const tag: 'ul' | 'ol' = block.ordered ? 'ol' : 'ul';
      if (openListTag && openListTag !== tag) closeList();
      if (!openListTag) {
        bodyParts.push(`<${tag}>`);
        openListTag = tag;
      }
      bodyParts.push(`<li>${escapeXml(block.text)}${appendFootnotes(block)}</li>`);
      continue;
    }

    closeList();

    switch (block.type) {
      case 'heading': {
        const tag = block.level === 1 ? 'h1' : block.level === 2 ? 'h2' : 'h3';
        bodyParts.push(`<${tag}>${escapeXml(block.text)}${appendFootnotes(block)}</${tag}>`);
        break;
      }
      case 'paragraph': {
        const classes: string[] = [];
        if (block.isPoetry) classes.push('poetry');
        if (block.align === 'center') classes.push('align-center');
        else if (block.align === 'right') classes.push('align-right');
        if (isBilingualTr) {
          classes.push('tr');
          if (prevBlock?.type === 'heading') classes.push('tr-heading');
          else if (prevBlock?.type === 'list-item') classes.push('tr-list');
        }
        const clsAttr = classes.length ? ` class="${classes.join(' ')}"` : '';
        bodyParts.push(`<p${clsAttr}>${escapeXml(block.text)}${appendFootnotes(block)}</p>`);
        break;
      }
      case 'quote': {
        const clsAttr = isBilingualTr ? ' class="tr"' : '';
        bodyParts.push(`<blockquote${clsAttr}><p>${escapeXml(block.text)}${appendFootnotes(block)}</p></blockquote>`);
        break;
      }
      case 'code': {
        bodyParts.push(`<pre><code>${escapeXml(block.text)}</code></pre>`);
        break;
      }
      case 'image': {
        const href = registerImage(block.src);
        if (href) {
          const alt = escapeXml(block.alt ?? '');
          const caption = block.caption?.trim()
            ? `<figcaption>${escapeXml(block.caption.trim())}</figcaption>`
            : '';
          bodyParts.push(`<figure><img src="${escapeXml(href)}" alt="${alt}"/>${caption}</figure>`);
        } else if (block.caption?.trim()) {
          bodyParts.push(`<p class="align-center">${escapeXml(block.caption.trim())}</p>`);
        }
        break;
      }
      case 'video': {
        if (block.caption?.trim()) {
          bodyParts.push(`<p>${escapeXml(block.caption.trim())}</p>`);
        }
        break;
      }
      case 'table': {
        const cap = block.caption?.trim() ? `<caption>${escapeXml(block.caption.trim())}</caption>` : '';
        const thead = block.headers.length
          ? `<thead><tr>${block.headers.map((h) => `<th>${escapeXml(h)}</th>`).join('')}</tr></thead>`
          : '';
        const tbody = block.rows.length
          ? `<tbody>${block.rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeXml(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        bodyParts.push(`<table>${cap}${thead}${tbody}</table>`);
        break;
      }
      case 'divider': {
        bodyParts.push('<hr/>');
        break;
      }
    }
  }
  closeList();

  if (chapterFootnotes.length > 0) {
    const items = chapterFootnotes
      .map(
        (fn) =>
          `<p id="fn-${fn.num}"><a href="#fnref-${fn.num}">[${escapeXml(fn.label)}]</a> ${escapeXml(fn.content)}</p>`,
      )
      .join('\n');
    bodyParts.push(`<section class="footnotes" epub:type="footnotes">\n${items}\n</section>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(langTag)}" lang="${escapeXml(langTag)}">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(chapter.title || `Chapter ${chapter.index + 1}`)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
${bodyParts.join('\n')}
</body>
</html>
`;
}

/**
 * Build a spec-compliant EPUB 3.0 archive (`Uint8Array`) from `BuiltTranslatedBook`.
 * `mimetype` is placed first and stored uncompressed (`level: 0`) per EPUB OCF spec.
 */
export function buildTranslatedEpub(
  built: BuiltTranslatedBook,
  mode: TranslatedBookExportMode,
): Uint8Array {
  const langTag =
    typeof built.meta.language === 'string' && built.meta.language
      ? built.meta.language
      : 'en';
  const bookUid = `urn:uuid:plip-${built.meta.id}`;
  const modifiedIso = new Date(built.meta.addedAt || Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');

  const images: EmbeddedEpubImage[] = [];
  const imageHrefByDataUrl = new Map<string, string>();
  let coverImage: EmbeddedEpubImage | null = null;

  if (built.meta.coverDataUrl) {
    const decoded = decodeDataUrlImage(built.meta.coverDataUrl);
    if (decoded) {
      coverImage = {
        id: 'cover-image',
        href: `images/cover.${decoded.ext}`,
        mime: decoded.mime,
        bytes: decoded.bytes,
        isCover: true,
      };
      images.push(coverImage);
    }
  }

  const registerImage = (src: string): string | null => {
    const existing = imageHrefByDataUrl.get(src);
    if (existing) return existing;
    const decoded = decodeDataUrlImage(src);
    if (!decoded) return null;
    const idx = images.length + 1;
    const href = `images/img-${idx}.${decoded.ext}`;
    images.push({
      id: `img-${idx}`,
      href,
      mime: decoded.mime,
      bytes: decoded.bytes,
    });
    imageHrefByDataUrl.set(src, href);
    return href;
  };

  const chapterFiles: Array<{ id: string; href: string; title: string; xhtml: string }> = [];
  for (let i = 0; i < built.chapterDetails.length; i += 1) {
    const detail = built.chapterDetails[i];
    const padded = String(i + 1).padStart(4, '0');
    const href = `ch${padded}.xhtml`;
    const xhtml = renderChapterXhtml({ detail, langTag, mode, registerImage });
    chapterFiles.push({
      id: `ch${padded}`,
      href,
      title: detail.chapter.title || `Chapter ${i + 1}`,
      xhtml,
    });
  }

  // Fallback empty chapter so the EPUB spine is always non-empty.
  if (chapterFiles.length === 0) {
    chapterFiles.push({
      id: 'ch0001',
      href: 'ch0001.xhtml',
      title: built.meta.title,
      xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(langTag)}" lang="${escapeXml(langTag)}">
<head><meta charset="UTF-8"/><title>${escapeXml(built.meta.title)}</title></head>
<body><h1>${escapeXml(built.meta.title)}</h1></body>
</html>`,
    });
  }

  const navItems = chapterFiles
    .map((ch) => `      <li><a href="${escapeXml(ch.href)}">${escapeXml(ch.title)}</a></li>`)
    .join('\n');
  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(langTag)}" lang="${escapeXml(langTag)}">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(built.meta.title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>${escapeXml(built.meta.title)}</h1>
    <ol>
${navItems}
    </ol>
  </nav>
</body>
</html>
`;

  const ncxPoints = chapterFiles
    .map(
      (ch, idx) => `    <navPoint id="navPoint-${idx + 1}" playOrder="${idx + 1}">
      <navLabel><text>${escapeXml(ch.title)}</text></navLabel>
      <content src="${escapeXml(ch.href)}"/>
    </navPoint>`,
    )
    .join('\n');
  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(bookUid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(built.meta.title)}</text></docTitle>
  <navMap>
${ncxPoints}
  </navMap>
</ncx>
`;

  const manifestItems = [
    `    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    `    <item id="style" href="style.css" media-type="text/css"/>`,
    ...images.map(
      (img) =>
        `    <item id="${escapeXml(img.id)}" href="${escapeXml(img.href)}" media-type="${escapeXml(img.mime)}"${img.isCover ? ' properties="cover-image"' : ''}/>`,
    ),
    ...chapterFiles.map(
      (ch) =>
        `    <item id="${escapeXml(ch.id)}" href="${escapeXml(ch.href)}" media-type="application/xhtml+xml"/>`,
    ),
  ].join('\n');

  const spineItems = chapterFiles
    .map((ch) => `    <itemref idref="${escapeXml(ch.id)}"/>`)
    .join('\n');

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(bookUid)}</dc:identifier>
    <dc:title>${escapeXml(built.meta.title)}</dc:title>
    <dc:creator>${escapeXml(built.meta.author || 'Plip')}</dc:creator>
    <dc:language>${escapeXml(langTag)}</dc:language>
${built.meta.description ? `    <dc:description>${escapeXml(built.meta.description)}</dc:description>\n` : ''}${built.meta.publisher ? `    <dc:publisher>${escapeXml(built.meta.publisher)}</dc:publisher>\n` : ''}    <meta property="dcterms:modified">${escapeXml(modifiedIso)}</meta>
${coverImage ? '    <meta name="cover" content="cover-image"/>\n' : ''}  </metadata>
  <manifest>
${manifestItems}
  </manifest>
  <spine toc="ncx">
${spineItems}
  </spine>
</package>
`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

  // Insertion order matters: EPUB OCF requires `mimetype` first and uncompressed (level: 0).
  const zipEntries: Zippable = {
    mimetype: [TEXT_ENCODER.encode('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': TEXT_ENCODER.encode(containerXml),
    'OEBPS/content.opf': TEXT_ENCODER.encode(contentOpf),
    'OEBPS/nav.xhtml': TEXT_ENCODER.encode(navXhtml),
    'OEBPS/toc.ncx': TEXT_ENCODER.encode(tocNcx),
    'OEBPS/style.css': TEXT_ENCODER.encode(EPUB_STYLESHEET),
  };

  for (const img of images) {
    zipEntries[`OEBPS/${img.href}`] = [img.bytes, { level: 0 }];
  }
  for (const ch of chapterFiles) {
    zipEntries[`OEBPS/${ch.href}`] = TEXT_ENCODER.encode(ch.xhtml);
  }

  return zipSync(zipEntries, { level: 6 });
}

// ============================================================================
// Runtime Asset Resolution & End-to-End Export Actions
// ============================================================================

async function fetchImageAsDataUrl(src: string): Promise<string | null> {
  if (!src) return null;
  if (src.startsWith('data:image/')) return src;
  if (!src.startsWith('plipasset:') && !src.startsWith('http://plipasset.localhost/') && !src.startsWith('https://plipasset.localhost/')) {
    return null;
  }
  try {
    const resolvedUrl = resolveBookAssetUrl(src);
    const response = await fetch(resolvedUrl);
    if (!response.ok) return null;
    const blob = await response.blob();
    if (blob.size === 0 || blob.size > MAX_EMBEDDED_IMAGE_BYTES) return null;
    const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png';
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return `data:${mime};base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}

async function inlineLocalBookImages(chapters: ChapterData[]): Promise<ChapterData[]> {
  const cache = new Map<string, string | null>();
  const resolved: ChapterData[] = [];
  for (const ch of chapters) {
    let changed = false;
    const nextBlocks = await Promise.all(
      ch.blocks.map(async (block) => {
        if (block.type !== 'image') return block;
        if (block.src.startsWith('data:image/')) return block;
        if (!cache.has(block.src)) {
          cache.set(block.src, await fetchImageAsDataUrl(block.src));
        }
        const dataUrl = cache.get(block.src);
        if (!dataUrl) return block;
        changed = true;
        return { ...block, src: dataUrl };
      }),
    );
    resolved.push(changed ? { ...ch, blocks: nextBlocks } : ch);
  }
  return resolved;
}

async function loadBookAndTranslations(params: {
  bookId: string;
  targetLanguage: TranslationLanguage;
  packId?: string;
  getLiveChapterParagraphs?: (chapterIndex: number) => Record<number, string> | undefined;
}): Promise<{
  sourceBook: BookMeta;
  sourceChapters: ChapterData[];
  translationsByChapter: Map<number, ChapterTranslation | undefined>;
  liveParagraphsByChapter: Map<number, Record<number, string> | undefined>;
}> {
  const { bookId, targetLanguage, packId, getLiveChapterParagraphs } = params;
  const [sourceBook, sourceChapters] = await Promise.all([
    getBook(bookId),
    getAllChaptersForBook(bookId),
  ]);
  if (!sourceBook || sourceChapters.length === 0) {
    throw new Error('BOOK_CONTENT_UNAVAILABLE');
  }
  const ordered = [...sourceChapters].sort((a, b) => a.index - b.index);
  const translationsByChapter = new Map<number, ChapterTranslation | undefined>();
  const liveParagraphsByChapter = new Map<number, Record<number, string> | undefined>();
  await Promise.all(
    ordered.map(async (ch) => {
      const saved = await getChapterTranslation(bookId, ch.index, targetLanguage, packId).catch(() => undefined);
      translationsByChapter.set(ch.index, saved);
      const live = getLiveChapterParagraphs?.(ch.index);
      if (live) liveParagraphsByChapter.set(ch.index, live);
    }),
  );
  return { sourceBook, sourceChapters: ordered, translationsByChapter, liveParagraphsByChapter };
}

export async function inspectBookTranslationCoverage(params: {
  bookId: string;
  targetLanguage: TranslationLanguage;
  packId?: string;
  getLiveChapterParagraphs?: (chapterIndex: number) => Record<number, string> | undefined;
}): Promise<TranslatedBookCoverage> {
  const { sourceChapters, translationsByChapter, liveParagraphsByChapter } =
    await loadBookAndTranslations(params);
  let totalParagraphs = 0;
  let translatedParagraphs = 0;
  let translatedChapters = 0;

  for (const ch of sourceChapters) {
    const paragraphs = extractUsableParagraphs(
      ch,
      translationsByChapter.get(ch.index),
      liveParagraphsByChapter.get(ch.index),
    );
    let chTotal = 0;
    let chDone = 0;
    for (let i = 0; i < ch.blocks.length; i += 1) {
      if (!isTranslatableTextBlock(ch.blocks[i])) continue;
      chTotal += 1;
      if (paragraphs[i]?.trim()) chDone += 1;
    }
    totalParagraphs += chTotal;
    translatedParagraphs += chDone;
    if (chDone > 0) translatedChapters += 1;
  }

  return {
    translatedChapters,
    totalChapters: sourceChapters.length,
    translatedParagraphs,
    totalParagraphs,
    percent: totalParagraphs > 0 ? Math.min(100, Math.round((translatedParagraphs / totalParagraphs) * 100)) : 0,
  };
}

function triggerBrowserEpubDownload(bytes: Uint8Array, fileName: string) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: 'application/epub+zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

/**
 * Create a brand-new book on the Plip bookshelf containing the translated (or bilingual)
 * content, complete with an independent `.epub` original archive and copied local images.
 */
export async function saveTranslatedBookToBookshelf(params: {
  bookId: string;
  targetLanguage: TranslationLanguage;
  packId?: string;
  mode: TranslatedBookExportMode;
  title?: string;
  getLiveChapterParagraphs?: (chapterIndex: number) => Record<number, string> | undefined;
}): Promise<{ meta: BookMeta; stats: TranslatedBookCoverage }> {
  const loaded = await loadBookAndTranslations(params);
  const chaptersWithInlineImages = await inlineLocalBookImages(loaded.sourceChapters);
  const built = buildTranslatedBookData({
    sourceBook: loaded.sourceBook,
    sourceChapters: chaptersWithInlineImages,
    translationsByChapter: loaded.translationsByChapter,
    liveParagraphsByChapter: loaded.liveParagraphsByChapter,
    targetLanguage: params.targetLanguage,
    mode: params.mode,
    title: params.title,
  });
  if (built.stats.translatedParagraphs === 0) {
    throw new Error('NO_TRANSLATIONS_TO_EXPORT');
  }

  const epubBytes = buildTranslatedEpub(built, params.mode);
  const meta: BookMeta = { ...built.meta, fileSize: epubBytes.byteLength };
  const epubCopy = new Uint8Array(epubBytes.byteLength);
  epubCopy.set(epubBytes);
  const epubFile = new File([epubCopy], meta.fileName, { type: 'application/epub+zip' });

  await saveBookWithChapters(meta, built.chapters, epubFile);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(LIBRARY_BOOK_CREATED_EVENT, { detail: { bookId: meta.id } }));
  }
  return { meta, stats: built.stats };
}

/**
 * Export the translated (or bilingual) book as a standalone `.epub` file via the
 * native OS save dialog (Tauri) or browser file download (Web).
 */
export async function exportTranslatedBookAsEpubFile(params: {
  bookId: string;
  targetLanguage: TranslationLanguage;
  packId?: string;
  mode: TranslatedBookExportMode;
  title?: string;
  getLiveChapterParagraphs?: (chapterIndex: number) => Record<number, string> | undefined;
}): Promise<{ outcome: 'saved' | 'cancelled'; fileName: string; stats: TranslatedBookCoverage }> {
  const loaded = await loadBookAndTranslations(params);
  const chaptersWithInlineImages = await inlineLocalBookImages(loaded.sourceChapters);
  const built = buildTranslatedBookData({
    sourceBook: loaded.sourceBook,
    sourceChapters: chaptersWithInlineImages,
    translationsByChapter: loaded.translationsByChapter,
    liveParagraphsByChapter: loaded.liveParagraphsByChapter,
    targetLanguage: params.targetLanguage,
    mode: params.mode,
    title: params.title,
  });
  if (built.stats.translatedParagraphs === 0) {
    throw new Error('NO_TRANSLATIONS_TO_EXPORT');
  }

  const epubBytes = buildTranslatedEpub(built, params.mode);
  const nativeOutcome = await saveNativeBinaryFile(built.meta.fileName, epubBytes, ['epub']);
  if (nativeOutcome === 'cancelled') {
    return { outcome: 'cancelled', fileName: built.meta.fileName, stats: built.stats };
  }
  if (nativeOutcome === 'unavailable') {
    triggerBrowserEpubDownload(epubBytes, built.meta.fileName);
  }
  return { outcome: 'saved', fileName: built.meta.fileName, stats: built.stats };
}
