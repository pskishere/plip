import type { BookBlock, ChapterData, InlineFootnote } from '../../types/book';
import { pickPlayableVideo, resolveHttpUrl, type VideoSourceCandidate } from '../parsers/videoSource';
import { countBlockChars } from './webQuality';

const BOILERPLATE_PATTERNS = [
  /^(advertisement|sponsored|promoted|subscribe|sign up|log in|sign in)$/i,
  /^read more[:\s]/i,
  /^follow us on\b/i,
  /^share this article\b/i,
  /^get the latest\b/i,
  /^copyright \u00a9/i,
  /^all rights reserved/i,
  /^click here to\b/i,
  /^(点赞|收藏|分享|转发|在看|写留言|阅读原文)$/,
];

const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i',
  'kbd', 'label', 'mark', 'math', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'span',
  'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr', 'ins', 'del',
]);

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

let sharedDomParser: DOMParser | null = null;

export function stripTagsToPlainText(raw: string): string {
  if (!raw) return '';
  if (typeof DOMParser !== 'undefined' && /<[a-z!/]|&[a-z#0-9]+;/i.test(raw)) {
    sharedDomParser ??= new DOMParser();
    const doc = sharedDomParser.parseFromString(`<div>${raw}</div>`, 'text/html');
    return normalizeWhitespace(doc.body.textContent || '');
  }
  return normalizeWhitespace(raw.replace(/<[^>]+>/g, ' '));
}

export function isBoilerplateLine(text: string): boolean {
  return BOILERPLATE_PATTERNS.some((re) => re.test(text));
}

function imageIdentityKey(url: string): string {
  try {
    const parsed = new URL(url);
    const file = parsed.pathname.split('/').pop() || parsed.pathname;
    const stem = file
      .toLowerCase()
      .replace(/\.[a-z0-9]{2,5}$/, '')
      .replace(/[-_](\d{2,4}x\d{2,4}|w\d{2,4}|h\d{2,4}|hires|large|medium|small|thumb|scaled)$/i, '');
    return stem.length >= 6 ? stem : `${parsed.hostname}${parsed.pathname}`.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

export function resolveImageUrl(rawSrc: string | null | undefined, baseUrl: string): string | null {
  const trimmed = (rawSrc || '').trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null;
  try {
    const resolved = new URL(trimmed, baseUrl).toString();
    if (!/^https?:\/\//i.test(resolved)) return null;
    if (/(sprite|favicon|spacer|1x1|blank\.gif|pixel\.gif)/i.test(resolved)) return null;
    return resolved;
  } catch {
    return null;
  }
}

function imageCandidate(el: Element, baseUrl: string): string | null {
  const srcset = el.getAttribute('data-srcset') || el.getAttribute('srcset');
  if (srcset) {
    let bestUrl = '';
    let bestWidth = -1;
    for (const part of srcset.split(',')) {
      const bits = part.trim().split(/\s+/);
      const url = bits[0] || '';
      const width = bits[1]?.endsWith('w') ? Number(bits[1].slice(0, -1)) : 0;
      if (url && width >= bestWidth) {
        bestUrl = url;
        bestWidth = Number.isFinite(width) ? width : 0;
      }
    }
    const fromSrcset = resolveImageUrl(bestUrl, baseUrl);
    if (fromSrcset) return fromSrcset;
  }
  return resolveImageUrl(
    el.getAttribute('data-actualsrc') ||
      el.getAttribute('data-hi-res-src') ||
      el.getAttribute('data-original') ||
      el.getAttribute('data-src') ||
      el.getAttribute('data-lazy-src') ||
      el.getAttribute('data-echo') ||
      el.getAttribute('src'),
    baseUrl,
  );
}

export function isInlineElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (
    tag === 'img' || tag === 'picture' || tag === 'video' || tag === 'svg' || tag === 'iframe' ||
    tag === 'table' || tag === 'pre' || tag === 'blockquote' || tag === 'ul' || tag === 'ol' ||
    tag === 'figure' || tag === 'figcaption' || tag === 'p' || tag === 'div' || tag === 'section' ||
    tag === 'article' || tag === 'li' || tag === 'tr' || tag === 'td' || tag === 'th' ||
    tag === 'aside' || tag === 'header' || tag === 'footer' || tag === 'nav' || tag === 'form' ||
    tag === 'hr' || /^h[1-6]$/.test(tag)
  ) {
    return false;
  }
  if (INLINE_TAGS.has(tag)) return true;
  return ![...el.children].some((child) => !isInlineElement(child));
}

export function linkDensity(el: Element): number {
  const text = normalizeWhitespace(el.textContent || '');
  if (!text) return 0;
  let linked = 0;
  for (const anchor of el.querySelectorAll('a')) {
    linked += normalizeWhitespace(anchor.textContent || '').length;
  }
  return linked / text.length;
}

function isNavigationCrumb(el: Element, text: string): boolean {
  if (linkDensity(el) >= 0.75 && text.length < 80) return true;
  const parts = text.split(/[|｜、]+/).map((part) => part.trim()).filter(Boolean);
  return parts.length >= 5 && parts.every((part) => part.length <= 8);
}

/**
 * Extract footnote definitions standardized by Defuddle (`#footnotes li[id]`) or
 * EPUB/Markdown-style footnote lists (`fn:1`, `fn1`, `footnote-1`).
 */
function collectFootnoteDefinitions(root: Element): {
  map: Map<string, string>;
  sectionNodes: Set<Element>;
} {
  const map = new Map<string, string>();
  const sectionNodes = new Set<Element>();

  const containers = root.querySelectorAll(
    '#footnotes, .footnotes, section[role="doc-endnotes"], section[epub\\:type="footnotes"]',
  );
  containers.forEach((container) => {
    sectionNodes.add(container);
    container.querySelectorAll('li[id], div[id], p[id]').forEach((item) => {
      const id = (item.getAttribute('id') || '').toLowerCase();
      if (!id) return;
      const cloned = item.cloneNode(true) as Element;
      cloned
        .querySelectorAll('a.footnote-backref, a[role="doc-backlink"], a[href^="#fnref"], a[href^="#cite_ref"]')
        .forEach((back) => back.remove());
      const content = normalizeWhitespace(cloned.textContent || '');
      if (content) {
        map.set(id, content);
        const digits = id.replace(/^[^0-9]+/, '');
        if (digits) map.set(digits, content);
      }
    });
  });

  return { map, sectionNodes };
}

/**
 * Extract clean prose text from a node, replacing `<math data-latex>` cleanly
 * (preventing KaTeX double-text garbling) and collecting inline footnote refs.
 */
function extractTextAndFootnotes(
  el: Element,
  footnoteMap: Map<string, string>,
): { text: string; footnotes?: InlineFootnote[] } {
  const footnotes: InlineFootnote[] = [];
  const seenLabels = new Set<string>();
  const cloned = el.cloneNode(true) as Element;

  // Replace KaTeX / MathJax / Defuddle math elements with clean LaTeX or semantic text.
  cloned.querySelectorAll('math, .katex, .ztext-math').forEach((node) => {
    const latex =
      node.getAttribute('data-latex') ||
      node.getAttribute('data-tex') ||
      node.querySelector('annotation[encoding="application/x-tex"]')?.textContent ||
      '';
    const cleanLatex = normalizeWhitespace(latex);
    if (cleanLatex) {
      node.replaceWith(el.ownerDocument.createTextNode(` ${cleanLatex} `));
    } else if (node.classList.contains('katex')) {
      const visual = node.querySelector('.katex-html');
      if (visual) visual.remove();
    }
  });

  // Collect inline footnote links (`<sup id="fnref:..."><a href="#fn:...">1</a></sup>`).
  if (footnoteMap.size > 0) {
    cloned
      .querySelectorAll('sup[id^="fnref"] a[href^="#"], a[role="doc-noteref"][href^="#"], sup.reference a[href^="#"]')
      .forEach((anchor) => {
        const href = (anchor.getAttribute('href') || '').slice(1).toLowerCase();
        const digits = href.replace(/^[^0-9]+/, '');
        const content = footnoteMap.get(href) || (digits ? footnoteMap.get(digits) : undefined);
        if (!content) return;
        const label = normalizeWhitespace(anchor.textContent || '').replace(/^\[|\]$/g, '') || digits || String(footnotes.length + 1);
        if (!seenLabels.has(label)) {
          seenLabels.add(label);
          footnotes.push({ label, content });
        }
        const wrapper = anchor.closest('sup') ?? anchor;
        wrapper.remove();
      });
  }

  return {
    text: normalizeWhitespace(cloned.textContent || ''),
    footnotes: footnotes.length > 0 ? footnotes : undefined,
  };
}

function detectCodeLanguage(pre: Element): string | undefined {
  const codeEl = pre.querySelector('code') ?? pre;
  const dataLang = codeEl.getAttribute('data-lang') || pre.getAttribute('data-lang') || codeEl.getAttribute('data-language');
  if (dataLang && /^[a-z0-9_+#.-]{1,24}$/i.test(dataLang.trim())) {
    return dataLang.trim().toLowerCase();
  }
  const classes = `${codeEl.getAttribute('class') || ''} ${pre.getAttribute('class') || ''}`;
  const match = classes.match(/(?:^|\s)(?:language|lang|brush|highlight|code)-([a-z0-9_+#.-]{1,24})(?:\s|$)/i);
  return match?.[1]?.toLowerCase();
}

function extractCleanCodeText(pre: Element): string {
  const cloned = pre.cloneNode(true) as Element;
  cloned
    .querySelectorAll('.line-number, .lineno, .hljs-ln-numbers, .gutter, .code-block-extension-header, .copy-code-btn, button')
    .forEach((noise) => noise.remove());
  return (cloned.textContent || '').replace(/^\n+|\n+$/g, '');
}

function extractTableBlock(table: Element): Extract<BookBlock, { type: 'table' }> | null {
  // Ignore layout/code-gutter tables (e.g. syntax highlighter 2-column line-number tables).
  if (table.querySelector('pre, code.hljs') && table.querySelectorAll('tr').length <= 2) {
    return null;
  }
  const caption = normalizeWhitespace(table.querySelector(':scope > caption')?.textContent || '') || undefined;
  const allRows = Array.from(table.querySelectorAll('tr'));
  if (allRows.length === 0) return null;

  let headers: string[] = [];
  const rows: string[][] = [];

  for (let i = 0; i < allRows.length; i += 1) {
    const tr = allRows[i]!;
    const cells = Array.from(tr.children)
      .filter((c) => {
        const t = c.tagName.toLowerCase();
        return t === 'th' || t === 'td';
      })
      .map((c) => normalizeWhitespace(c.textContent || ''));
    if (cells.length === 0 || cells.every((c) => !c)) continue;

    const inThead = tr.parentElement?.tagName.toLowerCase() === 'thead';
    const allTh = Array.from(tr.children).every((c) => c.tagName.toLowerCase() === 'th');
    if (headers.length === 0 && (inThead || (i === 0 && allTh))) {
      headers = cells;
    } else {
      rows.push(cells);
    }
  }

  // Normalize column count across headers & rows.
  const maxCols = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  if (maxCols === 0 || (headers.length === 0 && rows.length === 0)) return null;
  if (maxCols === 1 && rows.length <= 1 && headers.length === 0) return null;

  const pad = (arr: string[]) => (arr.length < maxCols ? [...arr, ...Array(maxCols - arr.length).fill('')] : arr);
  return {
    type: 'table',
    headers: headers.length > 0 ? pad(headers) : [],
    rows: rows.slice(0, 200).map(pad),
    caption,
  };
}

export function domElementToBlocks(
  root: Element,
  baseUrl: string,
  options: { skipTitle?: string; seenImages?: Set<string> } = {},
): BookBlock[] {
  const blocks: BookBlock[] = [];
  const seenText = new Set<string>();
  const seenImages = options.seenImages ?? new Set<string>();
  const skipTitleKey = options.skipTitle ? normalizeWhitespace(options.skipTitle).toLowerCase() : '';
  const { map: footnoteMap, sectionNodes: footnoteSections } = collectFootnoteDefinitions(root);

  const pushText = (
    text: string,
    factory: (clean: string) => BookBlock,
    minLength = 2,
  ) => {
    const clean = normalizeWhitespace(text);
    if (!clean || clean.length < minLength) return;
    if (isBoilerplateLine(clean)) return;
    const key = clean.toLowerCase();
    if (skipTitleKey && key === skipTitleKey) return;
    if (seenText.has(key)) return;
    seenText.add(key);
    blocks.push(factory(clean));
  };

  const emitImage = (node: Element) => {
    const widthAttr = Number(node.getAttribute('data-plip-w') || node.getAttribute('width') || '0');
    const heightAttr = Number(node.getAttribute('data-plip-h') || node.getAttribute('height') || '0');
    if ((widthAttr > 0 && widthAttr < 120) || (heightAttr > 0 && heightAttr < 80)) return;
    const src = imageCandidate(node, baseUrl);
    if (!src) return;
    const imgKey = imageIdentityKey(src);
    if (seenImages.has(src) || seenImages.has(imgKey)) return;
    seenImages.add(src);
    seenImages.add(imgKey);
    const figure = node.closest('figure');
    const caption = figure
      ? normalizeWhitespace(figure.querySelector('figcaption')?.textContent || '')
      : '';
    const alt = normalizeWhitespace(node.getAttribute('alt') || '');
    blocks.push({
      type: 'image',
      src,
      alt: alt || undefined,
      caption: caption || undefined,
      width: widthAttr >= 120 ? Math.round(widthAttr) : undefined,
      height: heightAttr >= 80 ? Math.round(heightAttr) : undefined,
    });
  };

  const emitVideo = (node: Element) => {
    const candidates: VideoSourceCandidate[] = [];
    const own = node.getAttribute('src');
    if (own) candidates.push({ src: own, type: node.getAttribute('type') });
    for (const source of node.querySelectorAll('source')) {
      candidates.push({ src: source.getAttribute('src'), type: source.getAttribute('type') });
    }
    const picked = pickPlayableVideo(candidates, (src) => resolveHttpUrl(src, baseUrl));
    if (!picked || seenImages.has(picked.src)) return;
    seenImages.add(picked.src);
    const poster = resolveImageUrl(node.getAttribute('poster'), baseUrl);
    const figure = node.closest('figure');
    const caption = figure
      ? normalizeWhitespace(figure.querySelector('figcaption')?.textContent || '')
      : '';
    blocks.push({
      type: 'video',
      src: picked.src,
      poster: poster || undefined,
      caption: caption || undefined,
      mime: picked.mime,
    });
  };

  const emitProse = (
    el: Element,
    kind: 'paragraph' | 'quote' | 'list-item',
    ordered = false,
    marker?: string,
    overrideText?: string,
  ) => {
    const extracted = overrideText !== undefined
      ? { text: normalizeWhitespace(overrideText), footnotes: undefined }
      : extractTextAndFootnotes(el, footnoteMap);
    const { text, footnotes } = extracted;
    if (text.length < 4 || (kind === 'paragraph' && text.length < 8 && !/[。！？.!?]/.test(text))) return;
    if (isNavigationCrumb(el, text)) return;
    if (kind === 'quote') {
      pushText(text, (clean) => ({ type: 'quote', text: clean, footnotes }));
    } else if (kind === 'list-item') {
      pushText(text, (clean) => ({ type: 'list-item', text: clean, ordered, marker, footnotes }));
    } else {
      pushText(text, (clean) => ({ type: 'paragraph', text: clean, footnotes }));
    }
  };

  const visit = (el: Element, ordered = false, listIndex = 0) => {
    if (footnoteSections.has(el)) return;
    if (el.getAttribute('data-plip-hidden') === '1' || el.getAttribute('data-plip-fixed') === '1') return;

    const tag = el.tagName.toLowerCase();
    if (
      tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg' || tag === 'iframe' ||
      tag === 'canvas' || tag === 'template' || tag === 'button' || tag === 'input' || tag === 'select' ||
      tag === 'textarea' || tag === 'nav' || tag === 'form' || tag === 'footer' || tag === 'figcaption'
    ) {
      return;
    }
    const role = el.getAttribute('role');
    if (role === 'navigation' || role === 'banner' || role === 'contentinfo') return;

    if (tag === 'hr') {
      if (blocks.length > 0 && blocks[blocks.length - 1]?.type !== 'divider') {
        blocks.push({ type: 'divider' });
      }
      return;
    }
    if (tag === 'img') {
      emitImage(el);
      return;
    }
    if (tag === 'picture') {
      const img = el.querySelector('img');
      if (img) emitImage(img);
      else {
        const source = el.querySelector('source');
        if (source) emitImage(source);
      }
      return;
    }
    if (tag === 'video') {
      emitVideo(el);
      return;
    }
    if (tag === 'pre') {
      const code = extractCleanCodeText(el);
      if (code.length >= 2) {
        blocks.push({ type: 'code', text: code, language: detectCodeLanguage(el) });
      }
      return;
    }
    if (tag === 'table') {
      const tableBlock = extractTableBlock(el);
      if (tableBlock) {
        blocks.push(tableBlock);
        return;
      }
      // If table was actually a code-highlighter wrapper, descend into its <pre>.
      const innerPre = el.querySelector('pre');
      if (innerPre) {
        visit(innerPre, false);
        return;
      }
    }
    if (/^h[1-6]$/.test(tag)) {
      const { text, footnotes } = extractTextAndFootnotes(el, footnoteMap);
      if (text.length <= 180 && !isNavigationCrumb(el, text)) {
        const level = tag === 'h1' || tag === 'h2' ? 2 : 3;
        pushText(text, (clean) => ({ type: 'heading', level, text: clean, footnotes }));
      }
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      const isOrd = tag === 'ol';
      const startNum = isOrd ? Math.max(1, Number(el.getAttribute('start') || '1') || 1) : 1;
      let idx = 0;
      for (const child of el.children) {
        visit(child, isOrd, startNum + idx);
        idx += 1;
      }
      return;
    }
    if (el.hasAttribute('data-callout') && el.querySelector('img, video, pre, table') == null) {
      const calloutType = (el.getAttribute('data-callout') || '').toUpperCase();
      const { text, footnotes } = extractTextAndFootnotes(el, footnoteMap);
      if (text) {
        const prefixed = calloutType && !text.toUpperCase().startsWith(calloutType) ? `[${calloutType}] ${text}` : text;
        pushText(prefixed, (clean) => ({ type: 'quote', text: clean, footnotes }));
      }
      return;
    }
    if (tag === 'blockquote' && el.querySelector('img, video, pre, ul, ol, table') == null) {
      emitProse(el, 'quote');
      return;
    }
    if (
      tag === 'li' &&
      el.querySelector('img, video, pre, ul, ol, table') == null &&
      [...el.children].every((child) => isInlineElement(child) || child.tagName.toLowerCase() === 'p')
    ) {
      emitProse(el, 'list-item', ordered, ordered && listIndex > 0 ? `${listIndex}.` : undefined);
      return;
    }

    const childNodes = [...el.childNodes];
    const hasBlock = childNodes.some((node) => node.nodeType === 1 && !isInlineElement(node as Element));
    if (!hasBlock) {
      if (tag === 'thead' || tag === 'tbody' || tag === 'tr' || tag === 'figure') return;
      const kind = tag === 'li' ? 'list-item' : tag === 'blockquote' ? 'quote' : 'paragraph';
      const isOrd = ordered || el.parentElement?.tagName.toLowerCase() === 'ol';
      emitProse(el, kind, isOrd, isOrd && listIndex > 0 ? `${listIndex}.` : undefined);
      return;
    }

    let inlineText = '';
    const flush = () => {
      const text = normalizeWhitespace(inlineText);
      inlineText = '';
      if (!text) return;
      const kind = tag === 'li' ? 'list-item' : tag === 'blockquote' ? 'quote' : 'paragraph';
      emitProse(el, kind, ordered, ordered && listIndex > 0 ? `${listIndex}.` : undefined, text);
    };
    for (const child of childNodes) {
      if (child.nodeType === 3) {
        inlineText += ` ${child.nodeValue || ''}`;
        continue;
      }
      if (child.nodeType === 1 && isInlineElement(child as Element)) {
        const inlineEl = child as Element;
        if (inlineEl.tagName.toLowerCase() === 'math' || inlineEl.classList.contains('katex')) {
          const latex = inlineEl.getAttribute('data-latex') || inlineEl.getAttribute('data-tex') || inlineEl.textContent || '';
          inlineText += ` ${latex}`;
        } else {
          inlineText += ` ${inlineEl.textContent || ''}`;
        }
        continue;
      }
      if (child.nodeType !== 1) continue;
      flush();
      visit(child as Element, ordered, listIndex);
    }
    flush();
  };

  visit(root);
  return blocks;
}

/**
 * Split long well-structured articles (e.g. documentation or deep essays with >= 6000
 * chars and >= 3 level-2 headings) into multiple TOC chapters automatically.
 */
export function splitWebBlocksIntoChapters(
  bookId: string,
  title: string,
  blocks: BookBlock[],
): ChapterData[] {
  const totalChars = countBlockChars(blocks);
  const h2Indices: number[] = [];
  blocks.forEach((block, index) => {
    if (block.type === 'heading' && block.level === 2 && index > 0) {
      h2Indices.push(index);
    }
  });

  if (totalChars < 6000 || h2Indices.length < 3) {
    return [
      {
        id: `${bookId}:0`,
        bookId,
        index: 0,
        title,
        level: 0,
        charCount: Math.max(1, totalChars),
        blocks: blocks.length > 0 ? blocks : [{ type: 'paragraph', text: title }],
      },
    ];
  }

  const chapters: ChapterData[] = [];
  const pushChapter = (chapTitle: string, chapBlocks: BookBlock[]) => {
    if (chapBlocks.length === 0) return;
    const index = chapters.length;
    chapters.push({
      id: `${bookId}:${index}`,
      bookId,
      index,
      title: chapTitle,
      level: index === 0 ? 0 : 1,
      charCount: Math.max(1, countBlockChars(chapBlocks)),
      blocks: chapBlocks,
    });
  };

  const leadBlocks = blocks.slice(0, h2Indices[0]);
  if (leadBlocks.length > 0) {
    pushChapter(title, leadBlocks);
  }
  for (let i = 0; i < h2Indices.length; i += 1) {
    const start = h2Indices[i]!;
    const end = i + 1 < h2Indices.length ? h2Indices[i + 1]! : blocks.length;
    const slice = blocks.slice(start, end);
    const first = slice[0];
    const chapTitle = first?.type === 'heading' ? first.text : `${title} (${i + 1})`;
    pushChapter(chapTitle, slice);
  }
  return chapters;
}
