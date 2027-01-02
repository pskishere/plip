import { translate } from '../i18n';
import {
  isFilePathOrFilenameTitle,
  resolveParsedChapterTitles,
  sanitizeBookTitle,
  type ParsedChapterTitleCandidate,
} from '../utils/chapterTitles.ts';
import { openZipArchive } from './zipArchive';
import type { BookBlock } from '../../types/book';
import { type BookFormat } from './bookFormats';
import { extractHtmlBlocks } from './epubParser';
import { buildImportedBook, importedBookMetadata } from './importedBook';
import { blobToDataUrl } from '../bytes';
import { decodeTextBuffer } from './txtParser';

const IMAGE_DATA = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml);base64,/i;

function inertHtml(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const body = template.content.ownerDocument.createElement('div');
  body.append(template.content);
  return body;
}

async function embeddedImage(src: string): Promise<string | undefined> {
  return IMAGE_DATA.test(src) ? src : undefined;
}

async function localBookImage(src: string): Promise<string | undefined> {
  if (IMAGE_DATA.test(src)) return src;
  if (!src.startsWith(`blob:${location.origin}/`)) return;
  const response = await fetch(src);
  if (!response.ok) return;
  const blob = await response.blob();
  const dataUrl = await blobToDataUrl(blob.type ? blob : blob.slice(0, blob.size, 'image/jpeg'));
  return IMAGE_DATA.test(dataUrl) ? dataUrl : undefined;
}

function chaptersFromHeadings(blocks: BookBlock[], title: string) {
  const headings = blocks.filter((block) => block.type === 'heading');
  const sectionLevel = headings.filter((block) => block.level === 1).length > 1 ? 1 : 2;
  const sections = [{ title, blocks: [] as BookBlock[] }];
  for (const block of blocks) {
    const last = sections[sections.length - 1];
    if (block.type === 'heading' && block.level <= sectionLevel) {
      if (last.blocks.length) sections.push({ title: block.text, blocks: [] });
      else last.title = block.text;
    }
    sections[sections.length - 1].blocks.push(block);
  }
  return sections;
}

export async function parseDocumentBook(file: File, format: 'html' | 'docx' | 'rtf' | 'odt') {
  let root: Element;
  if (format === 'docx') {
    const { convertToHtml } = await import('mammoth');
    root = inertHtml((await convertToHtml({ arrayBuffer: await file.arrayBuffer() })).value);
  } else if (format === 'rtf') {
    const { RTFJS } = await import('rtf.js');
    const rtf = new RTFJS.Document(await file.arrayBuffer(), {});
    root = inertHtml('');
    root.append(...await rtf.render());
  } else if (format === 'odt') {
    const zip = await openZipArchive(await file.arrayBuffer());
    const content = zip.file('content.xml')?.string();
    if (!content) throw new Error(translate("ODT 缺少正文 content.xml"));
    const xml = new DOMParser().parseFromString(content, 'application/xml');
    const body = xml.getElementsByTagNameNS('urn:oasis:names:tc:opendocument:xmlns:office:1.0', 'text')[0];
    if (!body) throw new Error(translate("ODT 正文无法读取"));
    root = inertHtml('');
    const headingsAndParagraphs = Array.from(body.getElementsByTagNameNS('urn:oasis:names:tc:opendocument:xmlns:text:1.0', '*'));
    for (const element of headingsAndParagraphs) {
      if (element.localName !== 'h' && element.localName !== 'p') continue;
      const level = Math.min(6, Math.max(1, Number(element.getAttribute('text:outline-level')) || 1));
      const paragraph = root.ownerDocument.createElement(element.localName === 'h' ? `h${level}` : 'p');
      paragraph.textContent = element.textContent;
      for (const image of Array.from(element.getElementsByTagNameNS('urn:oasis:names:tc:opendocument:xmlns:drawing:1.0', 'image'))) {
        const path = image.getAttributeNS('http://www.w3.org/1999/xlink', 'href')?.replace(/^\.\//, '');
        if (!path) continue;
        const mime = /\.png$/i.test(path) ? 'png' : /\.jpe?g$/i.test(path) ? 'jpeg' : '';
        const data = mime && zip.file(path)?.base64();
        if (!data) continue;
        const img = root.ownerDocument.createElement('img');
        img.src = `data:image/${mime};base64,${data}`;
        paragraph.append(img);
      }
      root.append(paragraph);
    }
  } else {
    root = inertHtml(decodeTextBuffer(await file.arrayBuffer()));
  }

  const rawTitle = root.querySelector('title')?.textContent?.trim();
  const title = rawTitle && !isFilePathOrFilenameTitle(rawTitle) ? rawTitle : undefined;
  root.querySelector('title')?.remove();
  const { blocks, firstHeading } = await extractHtmlBlocks(root, embeddedImage);
  return buildImportedBook(file, format, chaptersFromHeadings(blocks, title || firstHeading || importedBookMetadata(file).title), {
    title: title || firstHeading,
  });
}

export async function parseFoliateBook(file: File, format: Extract<BookFormat, 'mobi' | 'fb2'>) {
  let book: FoliateBook;
  if (format === 'mobi') {
    const [{ MOBI, isMOBI }, { unzlibSync }] = await Promise.all([
      import('foliate-js/mobi.js'), import('fflate'),
    ]);
    if (!await isMOBI(file)) throw new Error(translate("此文件不是 MOBI 或 Kindle KF8 电子书"));
    const directory = new DataView(await file.slice(78, 82).arrayBuffer());
    if (directory.byteLength !== 4) throw new Error(translate("MOBI 记录目录不完整"));
    const start = directory.getUint32(0);
    const header = new DataView(await file.slice(start, start + 14).arrayBuffer());
    if (header.byteLength !== 14) throw new Error(translate("MOBI 文件头不完整"));
    if (header.getUint16(12) !== 0) throw new Error(translate("此 Kindle 电子书受 DRM 保护"));
    book = await new MOBI({ unzlib: unzlibSync }).open(file);
  } else {
    const { makeFB2 } = await import('foliate-js/fb2.js');
    let source: Blob = file;
    if (/\.(?:fbz|zip)$/i.test(file.name)) {
      const zip = await openZipArchive(await file.arrayBuffer());
      const first = zip.entries.find((entry) => /\.fb2$/i.test(entry.name));
      if (!first) throw new Error(translate("压缩包中没有 FB2 电子书"));
      source = first.blob();
    }
    book = await makeFB2(source);
  }

  const urls = new Set<string>();
  try {
    const titles = new Map<number, string>();
    for (const item of book.toc ?? []) {
      if (!item.label || !item.href || !book.resolveHref) continue;
      const target = await Promise.resolve().then(() => book.resolveHref?.(item.href)).catch(() => undefined);
      if (target && Number.isInteger(target.index) && !titles.has(target.index)) titles.set(target.index, item.label);
    }
    const { title: rawBookTitle, author, publisher, language, description } = book.metadata;
    const guessedTitle = importedBookMetadata(file).title;
    const cleanBookTitle = sanitizeBookTitle(rawBookTitle, guessedTitle);
    const candidates: ParsedChapterTitleCandidate[] = [];
    const rawSections: Array<{ blocks: BookBlock[]; htmlTitle?: string; tocTitle?: string; firstHeading?: string }> = [];
    for (const [index, section] of book.sections.entries()) {
      const url = await section.load();
      urls.add(url);
      const html = await (await fetch(url)).text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const htmlTitle = doc.querySelector('title')?.textContent?.replace(/\s+/g, ' ').trim();
      const root = doc.body ?? inertHtml(html);
      const { blocks, firstHeading } = await extractHtmlBlocks(root, localBookImage);
      const tocTitle = titles.get(index);
      candidates.push({ index, tocTitle, firstHeading, htmlTitle, blocks });
      rawSections.push({ blocks, htmlTitle, tocTitle, firstHeading });
    }
    const resolvedTitles = resolveParsedChapterTitles(candidates, cleanBookTitle);
    const sections = rawSections.map((section, index) => ({
      title: resolvedTitles[index]!,
      blocks: section.blocks,
    }));
    const cover = await Promise.resolve().then(() => book.getCover?.()).catch(() => undefined);
    return buildImportedBook(file, format, sections, {
      title: cleanBookTitle,
      author: author?.map((name) => typeof name === 'string' ? name : name.name).filter(Boolean).join('、'),
      publisher, language,
      description: description ? inertHtml(description).textContent?.trim() : undefined,
      coverDataUrl: cover ? await blobToDataUrl(cover.type ? cover : cover.slice(0, cover.size, 'image/jpeg')) : undefined,
    });
  } finally {
    book.destroy?.();
    for (const url of urls) URL.revokeObjectURL(url);
  }
}
