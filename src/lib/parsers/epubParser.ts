import { translate } from '../i18n';
import { pickPlayableVideo, type VideoSourceCandidate } from './videoSource';
import {
  resolveParsedChapterTitles,
  sanitizeBookTitle,
  type ParsedChapterTitleCandidate,
} from '../utils/chapterTitles.ts';
import { openZipArchive, type ZipArchive, type ZipEntry } from './zipArchive';
import type { BookBlock, BookMeta, ChapterData, ParsedBookResult } from '../../types/book';
import { createBookId, parseTitleAndAuthorFromFilename, pickCoverTheme } from './coverGenerator';
import { shouldReportReadProgress, type BookParseProgress } from './importProgress';
import { yieldToMain } from '../yieldToMain';

function resolvePath(baseDir: string, relativePath: string): string {
  const rawRel = relativePath.split('#')[0].split('?')[0];
  let cleanRel = rawRel;
  try {
    cleanRel = decodeURIComponent(rawRel);
  } catch {
    // Keep raw relative path if it contains a literal `%`.
  }
  if (cleanRel.startsWith('/')) return cleanRel.slice(1);
  const parts = (baseDir ? `${baseDir}/${cleanRel}` : cleanRel).split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return resolved.join('/');
}

function getDirName(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? '' : filePath.slice(0, idx);
}

function getZipFile(zip: ZipArchive, path: string): ZipEntry | null {
  return zip.fileCaseInsensitive(path);
}

function guessMimeType(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mov':
      return 'video/quicktime';
    case 'ogv':
      return 'video/ogg';
    default:
      return 'application/octet-stream';
  }
}

const MAX_PACKAGED_VIDEO_BYTES = 12 * 1024 * 1024;

function readPackagedVideo(zip: ZipArchive, fullPath: string): string | undefined {
  const entry = getZipFile(zip, fullPath);
  if (!entry || entry.data.length === 0 || entry.data.length > MAX_PACKAGED_VIDEO_BYTES) return undefined;
  const mime = guessMimeType(fullPath);
  if (!mime.startsWith('video/')) return undefined;
  try {
    return `data:${mime};base64,${entry.base64()}`;
  } catch {
    return undefined;
  }
}

async function readImageAsDataUrl(zip: ZipArchive, fullPath: string, mime?: string): Promise<string | undefined> {
  const entry = getZipFile(zip, fullPath);
  if (!entry) return undefined;
  try {
    const base64 = entry.base64();
    return `data:${mime || guessMimeType(fullPath)};base64,${base64}`;
  } catch {
    return undefined;
  }
}

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, ' ').replace(/^\u3000+/, '').trim();
}

let sharedParser: DOMParser | null = null;
function domParser(): DOMParser {
  sharedParser ??= new DOMParser();
  return sharedParser;
}

function parseXml(xmlString: string): Document {
  const parser = domParser();
  const doc = parser.parseFromString(xmlString, 'application/xml');
  if (doc.querySelector('parsererror')) {
    return parser.parseFromString(xmlString, 'text/html');
  }
  return doc;
}

function parseHtml(htmlString: string): Document {
  return domParser().parseFromString(htmlString, 'text/html');
}

const BLOCK_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'P', 'BLOCKQUOTE', 'PRE', 'LI', 'HR', 'IMG', 'SVG', 'VIDEO', 'FIGURE', 'TABLE',
]);

const CONTAINER_BLOCK_TAGS = new Set([
  'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'UL', 'OL', 'ASIDE',
]);

const RICH_DESCENDANT_TAGS = new Set([
  'IMG', 'SVG', 'VIDEO', 'FIGURE', 'TABLE', 'PRE', 'BLOCKQUOTE', 'HR',
]);

const SKIPPED_EPUB_FONT_RE = /\.(?:ttf|otf|woff2?|eot)$/i;
const SPINE_YIELD_INTERVAL = 20;

function findFirstText(doc: Document, localNames: string[]): string | undefined {
  for (const name of localNames) {
    const byTag = doc.getElementsByTagName(name);
    if (byTag.length > 0 && byTag[0].textContent?.trim()) {
      return byTag[0].textContent.trim();
    }
    const byNs = doc.getElementsByTagNameNS('*', name);
    if (byNs.length > 0 && byNs[0].textContent?.trim()) {
      return byNs[0].textContent.trim();
    }
  }
  return undefined;
}

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
}

interface TocEntry {
  href: string;
  title: string;
  level: number;
}

async function extractToc(
  zip: ZipArchive,
  opfDir: string,
  manifestMap: Map<string, ManifestItem>,
  spineNcxId: string | null
): Promise<Map<string, { title: string; level: number }>> {
  const tocMap = new Map<string, { title: string; level: number }>();

  // 1. Try EPUB3 nav document
  const navItem = [...manifestMap.values()].find((m) =>
    m.properties.split(/\s+/).includes('nav')
  );
  if (navItem) {
    const navPath = resolvePath(opfDir, navItem.href);
    const navFile = getZipFile(zip, navPath);
    if (navFile) {
      const navHtml = navFile.string();
      const doc = parseHtml(navHtml);
      const navDir = getDirName(navPath);
      const tocNav =
        doc.querySelector('nav[epub\\:type="toc"], nav[role="doc-toc"], nav#toc') ||
        doc.querySelector('nav');

      const walkList = (el: Element, level: number) => {
        const items = el.querySelectorAll(':scope > li');
        items.forEach((li) => {
          const link = li.querySelector(':scope > a, :scope > span > a');
          if (link) {
            const href = link.getAttribute('href');
            const title = cleanText(link.textContent || '');
            if (href && title) {
              const target = resolvePath(navDir, href);
              if (!tocMap.has(target)) {
                tocMap.set(target, { title, level });
              }
            }
          }
          const subList = li.querySelector(':scope > ol, :scope > ul');
          if (subList) walkList(subList, Math.min(level + 1, 2));
        });
      };

      const rootList = tocNav?.querySelector('ol, ul');
      if (rootList) walkList(rootList, 0);
    }
  }

  // 2. Fallback to EPUB2 NCX
  if (tocMap.size === 0) {
    const ncxItem =
      (spineNcxId ? manifestMap.get(spineNcxId) : undefined) ||
      [...manifestMap.values()].find(
        (m) => m.mediaType === 'application/x-dtbncx+xml' || m.href.toLowerCase().endsWith('.ncx')
      );
    if (ncxItem) {
      const ncxPath = resolvePath(opfDir, ncxItem.href);
      const ncxFile = getZipFile(zip, ncxPath);
      if (ncxFile) {
        const ncxXml = ncxFile.string();
        const doc = parseXml(ncxXml);
        const ncxDir = getDirName(ncxPath);
        const entries: TocEntry[] = [];

        const walkNavPoints = (parent: Element, level: number) => {
          const children = Array.from(parent.children).filter(
            (el) => el.localName.toLowerCase() === 'navpoint'
          );
          for (const np of children) {
            const labelEl =
              np.getElementsByTagName('text')[0] || np.getElementsByTagNameNS('*', 'text')[0];
            const contentEl =
              np.getElementsByTagName('content')[0] ||
              np.getElementsByTagNameNS('*', 'content')[0];
            const title = cleanText(labelEl?.textContent || '');
            const src = contentEl?.getAttribute('src');
            if (title && src) {
              entries.push({
                href: resolvePath(ncxDir, src),
                title,
                level,
              });
            }
            walkNavPoints(np, Math.min(level + 1, 2));
          }
        };

        const navMap =
          doc.getElementsByTagName('navMap')[0] || doc.getElementsByTagNameNS('*', 'navMap')[0];
        if (navMap) {
          walkNavPoints(navMap, 0);
        }
        for (const e of entries) {
          if (!tocMap.has(e.href)) {
            tocMap.set(e.href, { title: e.title, level: e.level });
          }
        }
      }
    }
  }

  return tocMap;
}

export async function extractHtmlBlocks(
  body: Element,
  getImageData: (src: string) => Promise<string | undefined>,
  getVideoData?: (src: string) => Promise<string | undefined>,
): Promise<{ blocks: BookBlock[]; firstHeading?: string }> {
  const blocks: BookBlock[] = [];
  let firstHeading: string | undefined;

  // Extract inline footnotes (EPUB3 <aside epub:type="footnote"> / <li id="fn..."> / <div id="note...">)
  const footnoteMap = new Map<string, string>();
  body.querySelectorAll('aside, li[id], div[id], p[id]').forEach((el) => {
    const id = el.getAttribute('id') || '';
    const epubType = (el.getAttribute('epub:type') || el.getAttribute('role') || '').toLowerCase();
    const isFn =
      epubType.includes('footnote') ||
      epubType.includes('endnote') ||
      epubType.includes('note') ||
      /^(fn|note|footnote|endnote|comment|zhushi)[-_]?\d+/i.test(id);
    if (isFn && id) {
      const txt = cleanText(el.textContent || '');
      if (txt.length >= 2 && txt.length <= 600) {
        footnoteMap.set(id, txt);
        if (epubType.includes('footnote') || epubType.includes('endnote')) {
          el.remove();
        }
      }
    }
  });

  const collectFootnotesInEl = (el: Element): Array<{ label: string; content: string }> | undefined => {
    if (footnoteMap.size === 0) return undefined;
    const found: Array<{ label: string; content: string }> = [];
    el.querySelectorAll('a[href^="#"]').forEach((a) => {
      const targetId = (a.getAttribute('href') || '').slice(1);
      const note = footnoteMap.get(targetId);
      if (note) {
        const label = cleanText(a.textContent || '') || translate("注{value1}", { value1: found.length + 1 });
        found.push({ label, content: note });
      }
    });
    return found.length > 0 ? found : undefined;
  };

  // Remove non-content elements
  body.querySelectorAll('script, style, noscript, iframe, link, meta, object, embed, template, title, base').forEach((n) => n.remove());

  const richDescendantMemo = new WeakMap<Element, boolean>();
  const hasRichDescendant = (root: Element): boolean => {
    const cached = richDescendantMemo.get(root);
    if (cached !== undefined) return cached;
    const stack: Array<{ el: Element; expanded: boolean }> = [{ el: root, expanded: false }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (richDescendantMemo.has(frame.el)) {
        stack.pop();
        continue;
      }
      const children = frame.el.children;
      if (!frame.expanded) {
        frame.expanded = true;
        let foundDirect = false;
        for (let i = 0; i < children.length; i++) {
          if (RICH_DESCENDANT_TAGS.has(children[i]!.tagName.toUpperCase())) {
            foundDirect = true;
            break;
          }
        }
        if (foundDirect) {
          richDescendantMemo.set(frame.el, true);
          stack.pop();
          continue;
        }
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i]!;
          if (!richDescendantMemo.has(child)) {
            stack.push({ el: child, expanded: false });
          }
        }
      } else {
        let found = false;
        for (let i = 0; i < children.length; i++) {
          const child = children[i]!;
          if (RICH_DESCENDANT_TAGS.has(child.tagName.toUpperCase()) || richDescendantMemo.get(child)) {
            found = true;
            break;
          }
        }
        richDescendantMemo.set(frame.el, found);
        stack.pop();
      }
    }
    return richDescendantMemo.get(root) ?? false;
  };

  const resolveVideoSrc = async (src: string): Promise<string | undefined> => {
    if (src.startsWith('data:video/') || /^https?:\/\//i.test(src)) return src;
    return getVideoData?.(src);
  };

  const pushVideo = async (video: Element, caption?: string): Promise<boolean> => {
    const candidates: VideoSourceCandidate[] = [];
    const own = video.getAttribute('src');
    if (own) candidates.push({ src: own, type: video.getAttribute('type') });
    for (const source of Array.from(video.querySelectorAll('source'))) {
      candidates.push({ src: source.getAttribute('src'), type: source.getAttribute('type') });
    }
    const picked = pickPlayableVideo(candidates, (src) => src);
    if (!picked) return false;
    const src = await resolveVideoSrc(picked.src);
    if (!src) return false;
    const posterAttr = video.getAttribute('poster');
    const poster = posterAttr ? await getImageData(posterAttr) : undefined;
    blocks.push({
      type: 'video',
      src,
      poster,
      caption: caption || undefined,
      mime: picked.mime,
    });
    return true;
  };

  const walk = async (el: Element): Promise<void> => {
    const tag = el.tagName.toUpperCase();

    if (tag === 'HR') {
      blocks.push({ type: 'divider' });
      return;
    }

    if (tag === 'VIDEO') {
      await pushVideo(el);
      return;
    }

    if (tag === 'IMG') {
      const src = el.getAttribute('src') || el.getAttribute('xlink:href');
      if (src) {
        const dataUrl = await getImageData(src);
        if (dataUrl) {
          blocks.push({
            type: 'image',
            src: dataUrl,
            alt: el.getAttribute('alt') || undefined,
          });
        }
      }
      return;
    }

    if (tag === 'SVG') {
      const imgEl = el.querySelector('image');
      const href = imgEl?.getAttribute('xlink:href') || imgEl?.getAttribute('href');
      if (href) {
        const dataUrl = await getImageData(href);
        if (dataUrl) {
          blocks.push({ type: 'image', src: dataUrl });
        }
      }
      return;
    }

    if (tag === 'FIGURE') {
      const caption = cleanText(el.querySelector('figcaption')?.textContent || '');
      const video = el.querySelector('video');
      if (video && await pushVideo(video, caption || undefined)) return;
      const img = el.querySelector('img');
      if (img) {
        const src = img.getAttribute('src');
        if (src) {
          const dataUrl = await getImageData(src);
          if (dataUrl) {
            blocks.push({
              type: 'image',
              src: dataUrl,
              alt: img.getAttribute('alt') || undefined,
              caption: caption || undefined,
            });
            return;
          }
        }
      }
    }

    if (/^H[1-6]$/.test(tag)) {
      const text = cleanText(el.textContent || '');
      if (text) {
        const level = Math.min(3, Number(tag[1])) as 1 | 2 | 3;
        if (!firstHeading) firstHeading = text;
        blocks.push({ type: 'heading', level, text });
      }
      return;
    }

    if (tag === 'PRE') {
      const text = (el.textContent || '').trim();
      if (text) {
        blocks.push({ type: 'code', text });
      }
      return;
    }

    if (tag === 'BLOCKQUOTE') {
      const text = cleanText(el.textContent || '');
      if (text) {
        blocks.push({ type: 'quote', text });
      }
      return;
    }

    if (tag === 'LI') {
      const text = cleanText(el.textContent || '');
      if (text) {
        blocks.push({
          type: 'list-item',
          ordered: el.parentElement?.tagName.toUpperCase() === 'OL',
          text,
        });
      }
      return;
    }

    if (tag === 'P') {
      const videos = Array.from(el.querySelectorAll('video'));
      for (const video of videos) await pushVideo(video);
      // Handle images embedded directly inside <p>
      const imgs = Array.from(el.querySelectorAll('img'));
      for (const img of imgs) {
        const src = img.getAttribute('src');
        if (src) {
          const dataUrl = await getImageData(src);
          if (dataUrl) {
            blocks.push({ type: 'image', src: dataUrl, alt: img.getAttribute('alt') || undefined });
          }
        }
      }
      const textRoot = videos.length > 0 ? el.cloneNode(true) as Element : el;
      if (videos.length > 0) textRoot.querySelectorAll('video').forEach((node) => node.remove());
      const text = cleanText(textRoot.textContent || '');
      if (text) {
        const footnotes = collectFootnotesInEl(el);
        const style = (el.getAttribute('style') || '').toLowerCase();
        const align = style.includes('text-align:center') || style.includes('text-align: center')
          ? 'center'
          : style.includes('text-align:right') || style.includes('text-align: right')
          ? 'right'
          : undefined;
        blocks.push({ type: 'paragraph', text, align, footnotes });
      }
      return;
    }

    if (tag === 'TABLE') {
      const trs = Array.from(el.querySelectorAll('tr'));
      let headers: string[] = [];
      const rows: string[][] = [];
      for (let i = 0; i < trs.length; i += 1) {
        const row = trs[i]!;
        const cells = Array.from(row.querySelectorAll(':scope > th, :scope > td')).map((c) =>
          cleanText(c.textContent || ''),
        );
        if (cells.length === 0 || cells.every((c) => !c)) continue;
        const inThead = row.parentElement?.tagName.toUpperCase() === 'THEAD';
        const allTh = Array.from(row.children).every((c) => c.tagName.toUpperCase() === 'TH');
        if (headers.length === 0 && (inThead || (i === 0 && allTh))) {
          headers = cells;
        } else {
          rows.push(cells);
        }
      }
      const maxCols = Math.max(headers.length, ...rows.map((r) => r.length), 0);
      if (maxCols > 1 && (headers.length > 0 || rows.length > 0)) {
        const pad = (arr: string[]) => (arr.length < maxCols ? [...arr, ...Array(maxCols - arr.length).fill('')] : arr);
        blocks.push({
          type: 'table',
          headers: headers.length > 0 ? pad(headers) : [],
          rows: rows.map(pad),
        });
      } else {
        for (const row of rows) {
          const text = row.filter(Boolean).join('  |  ');
          if (text) blocks.push({ type: 'paragraph', text });
        }
      }
      return;
    }

    // Container element (div, section, article, body, etc.)
    let hasChildBlock = false;
    const children = el.children;
    for (let i = 0; i < children.length; i++) {
      const ct = children[i]!.tagName.toUpperCase();
      if (BLOCK_TAGS.has(ct) || CONTAINER_BLOCK_TAGS.has(ct)) {
        hasChildBlock = true;
        break;
      }
    }
    if (!hasChildBlock) {
      hasChildBlock = hasRichDescendant(el);
    }

    if (!hasChildBlock) {
      const text = cleanText(el.textContent || '');
      if (text) {
        blocks.push({ type: 'paragraph', text });
      }
      return;
    }

    // Walk child nodes preserving loose text nodes mixed with block children
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = cleanText(node.textContent || '');
        if (text) {
          blocks.push({ type: 'paragraph', text });
        }
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        await walk(node as Element);
      }
    }
  };

  await walk(body);
  return { blocks, firstHeading };
}

function extractBlocksFromDocument(
  doc: Document, chapterDir: string, zip: ZipArchive, imageCache: Map<string, string>
) {
  const getImageData = async (srcAttr: string): Promise<string | undefined> => {
    if (!srcAttr) return undefined;
    if (srcAttr.startsWith('data:')) return srcAttr;
    const resolved = resolvePath(chapterDir, srcAttr);
    if (imageCache.has(resolved)) return imageCache.get(resolved);
    const dataUrl = await readImageAsDataUrl(zip, resolved);
    if (dataUrl) imageCache.set(resolved, dataUrl);
    return dataUrl;
  };

  const getVideoData = async (srcAttr: string): Promise<string | undefined> => {
    if (!srcAttr) return undefined;
    return readPackagedVideo(zip, resolvePath(chapterDir, srcAttr));
  };

  return extractHtmlBlocks(doc.body || doc.documentElement, getImageData, getVideoData);
}

export async function parseEpubFile(file: File, onProgress?: BookParseProgress): Promise<ParsedBookResult> {
  const buffer = await file.arrayBuffer();
  const zip = await openZipArchive(buffer, ({ name }) => !SKIPPED_EPUB_FONT_RE.test(name));

  // 1. Locate OPF via META-INF/container.xml
  let opfPath = '';
  const containerFile = getZipFile(zip, 'META-INF/container.xml');
  if (containerFile) {
    const containerXml = containerFile.string();
    const containerDoc = parseXml(containerXml);
    const rootfile =
      containerDoc.getElementsByTagName('rootfile')[0] ||
      containerDoc.getElementsByTagNameNS('*', 'rootfile')[0];
    opfPath = rootfile?.getAttribute('full-path') || '';
  }

  if (!opfPath) {
    const fallbackOpf = zip.paths().find((k) => k.toLowerCase().endsWith('.opf'));
    if (!fallbackOpf) {
      throw new Error(translate("无效的 EPUB 文件：未找到 OPF 清单文件"));
    }
    opfPath = fallbackOpf;
  }

  const opfFile = getZipFile(zip, opfPath);
  if (!opfFile) {
    throw new Error(translate("无法读取 EPUB 元数据文件：{opfPath}", { opfPath }));
  }

  const opfDir = getDirName(opfPath);
  const opfXml = opfFile.string();
  const opfDoc = parseXml(opfXml);

  // 2. Metadata
  const { title: fallbackTitle, author: fallbackAuthor } = parseTitleAndAuthorFromFilename(file.name);
  const title = sanitizeBookTitle(findFirstText(opfDoc, ['title']), fallbackTitle);
  const author = findFirstText(opfDoc, ['creator']) || fallbackAuthor;
  const description = findFirstText(opfDoc, ['description']);
  const publisher = findFirstText(opfDoc, ['publisher']);
  const language = findFirstText(opfDoc, ['language']);

  // 3. Manifest
  const manifestMap = new Map<string, ManifestItem>();
  const itemEls = [
    ...Array.from(opfDoc.getElementsByTagName('item')),
    ...Array.from(opfDoc.getElementsByTagNameNS('*', 'item')),
  ];
  const seenIds = new Set<string>();
  for (const el of itemEls) {
    const id = el.getAttribute('id');
    const href = el.getAttribute('href');
    if (!id || !href || seenIds.has(id)) continue;
    seenIds.add(id);
    manifestMap.set(id, {
      id,
      href,
      mediaType: el.getAttribute('media-type') || '',
      properties: el.getAttribute('properties') || '',
    });
  }

  // 4. Cover image extraction
  let coverDataUrl: string | undefined;
  let coverItem = [...manifestMap.values()].find((m) =>
    m.properties.split(/\s+/).includes('cover-image')
  );
  if (!coverItem) {
    const metaEls = [
      ...Array.from(opfDoc.getElementsByTagName('meta')),
      ...Array.from(opfDoc.getElementsByTagNameNS('*', 'meta')),
    ];
    const coverMeta = metaEls.find((m) => m.getAttribute('name')?.toLowerCase() === 'cover');
    const coverId = coverMeta?.getAttribute('content');
    if (coverId) {
      coverItem = manifestMap.get(coverId);
    }
  }
  if (!coverItem) {
    coverItem = [...manifestMap.values()].find(
      (m) => m.mediaType.startsWith('image/') && /cover/i.test(m.id + ' ' + m.href)
    );
  }
  if (coverItem) {
    coverDataUrl = await readImageAsDataUrl(
      zip,
      resolvePath(opfDir, coverItem.href),
      coverItem.mediaType
    );
  }

  // 5. Spine & TOC
  const spineEl =
    opfDoc.getElementsByTagName('spine')[0] || opfDoc.getElementsByTagNameNS('*', 'spine')[0];
  const spineNcxId = spineEl?.getAttribute('toc') || null;
  const tocMap = await extractToc(zip, opfDir, manifestMap, spineNcxId);

  const itemrefs = spineEl
    ? Array.from(spineEl.children).filter((el) => el.localName.toLowerCase() === 'itemref')
    : [];

  const bookId = createBookId(file.name, file.size);
  const chapters: ChapterData[] = [];
  const titleCandidates: ParsedChapterTitleCandidate[] = [];
  const imageCache = new Map<string, string>();
  let totalChars = 0;

  const chapterStatus = onProgress ? translate("正在解析并加入书架…") : '';
  for (const [completed, ref] of itemrefs.entries()) {
    if (completed > 0 && completed % SPINE_YIELD_INTERVAL === 0) {
      await yieldToMain();
    }
    if (onProgress && shouldReportReadProgress(completed, itemrefs.length)) {
      onProgress(chapterStatus, completed / itemrefs.length);
    }
    const idref = ref.getAttribute('idref');
    if (!idref) continue;
    const item = manifestMap.get(idref);
    if (!item) continue;

    const chapterPath = resolvePath(opfDir, item.href);
    const chapterFile = getZipFile(zip, chapterPath);
    if (!chapterFile) continue;

    const rawHtml = chapterFile.string();
    const doc = parseHtml(rawHtml);
    const chapterDir = getDirName(chapterPath);
    const { blocks, firstHeading } = await extractBlocksFromDocument(
      doc,
      chapterDir,
      zip,
      imageCache
    );

    if (blocks.length === 0) continue;

    // Skip pure cover-image spine page if we already extracted cover
    const firstBlock = blocks[0];
    const isSingleCoverImage =
      chapters.length === 0 &&
      blocks.length === 1 &&
      firstBlock?.type === 'image' &&
      /cover/i.test(item.id + ' ' + item.href);
    if (isSingleCoverImage && firstBlock?.type === 'image') {
      if (!coverDataUrl) coverDataUrl = firstBlock.src;
      continue;
    }

    const tocMatch = tocMap.get(chapterPath);
    const htmlTitle = cleanText(doc.querySelector('title')?.textContent || '');
    const chapterIndex = chapters.length;
    titleCandidates.push({
      index: chapterIndex,
      tocTitle: tocMatch?.title,
      firstHeading,
      htmlTitle,
      blocks,
    });

    const charCount = blocks.reduce((sum, b) => sum + ('text' in b ? b.text.length : 0), 0);
    totalChars += charCount;

    chapters.push({
      id: `${bookId}:${chapterIndex}`,
      bookId,
      index: chapterIndex,
      title: '',
      level: tocMatch?.level ?? 0,
      charCount,
      blocks,
    });
  }

  if (chapters.length === 0) {
    throw new Error(translate("该 EPUB 未包含可解析的正文章节内容"));
  }

  const resolvedTitles = resolveParsedChapterTitles(titleCandidates, title);
  for (let i = 0; i < chapters.length; i += 1) {
    chapters[i]!.title = resolvedTitles[i]!;
  }

  const meta: BookMeta = {
    id: bookId,
    title,
    author,
    description: description ? cleanText(description).slice(0, 200) : undefined,
    publisher,
    language,
    format: 'epub',
    fileName: file.name,
    fileSize: file.size,
    coverDataUrl,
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

  onProgress?.(chapterStatus, 1);
  return { meta, chapters };
}
