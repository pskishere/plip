import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { translate } from '../i18n';
import { createBookId } from '../parsers/coverGenerator';
import { imageBook } from '../parsers/importedBook';
import type { BookBlock, ParsedBookResult } from '../../types/book';
import type { NativeBookSource } from './tauriBridge';

type ComicArchive = {
  size: number;
  pages: { index: number; path: string; width?: number; height?: number; mime: string }[];
};

const pageOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const pageProtocol = 'plipcomic';
const pageExtensions: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/avif': 'avif', 'image/bmp': 'bmp',
};

export function comicArchiveCoverSrc(source: string) {
  if (!source.startsWith('plipcomic:')) return source;
  try {
    const url = new URL(source);
    url.searchParams.set('display', 'cover');
    return url.href;
  } catch {
    return source;
  }
}

export async function discardComicArchive(bookId: string) {
  await invoke('discard_comic_archive', { bookId });
}

/**
 * Whether the ZIP of pages is on this device.
 *
 * `null` means this build cannot say, so the reader opens as before.
 */
export async function comicArchiveIsPresent(bookId: string): Promise<boolean | null> {
  try {
    return await invoke<boolean>('comic_archive_is_present', { bookId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/not found|not registered|unknown command/i.test(message)) return false;
  }
  // The running app may not have the command yet. The page protocol already
  // answers 404 when the ZIP is absent.
  try {
    const src = new URL(convertFileSrc(`${bookId}/0`, pageProtocol));
    const response = await fetch(src.href);
    if (response.status === 404) return false;
    if (response.ok) return true;
  } catch {
    // The protocol could not be asked.
  }
  return null;
}

export async function importNativeComic(source: NativeBookSource): Promise<ParsedBookResult | undefined> {
  const { name, nativePath, importInboxId } = source;
  if (!nativePath && !importInboxId) return;
  const bookId = createBookId(name, 0);
  const archive = await invoke<ComicArchive | null>('prepare_comic_archive', {
    bookId, path: nativePath ?? null, inboxId: importInboxId ?? null,
  });
  if (!archive) return;
  try {
    const pages = archive.pages.sort((a, b) => pageOrder.compare(a.path, b.path)).map((page, index) => {
      const caption = translate('第 {value1} 页', { value1: index + 1 });
      const src = new URL(convertFileSrc(`${bookId}/${page.index}`, pageProtocol));
      src.searchParams.set('extension', pageExtensions[page.mime] ?? 'jpg');
      return {
        type: 'image',
        src: src.href,
        width: page.width, height: page.height, caption, alt: caption,
      } satisfies Extract<BookBlock, { type: 'image' }>;
    });
    const book = imageBook({ name, size: archive.size }, 'cbz', pages, bookId);
    book.meta.localComicArchive = true;
    return book;
  } catch (error) {
    await discardComicArchive(bookId).catch(() => {});
    throw error;
  }
}

export async function saveComicArchivePage(
  source: string, defaultName: string,
): Promise<'unhandled' | 'cancelled' | 'saved'> {
  let url: URL;
  try { url = new URL(source); } catch { return 'unhandled'; }
  if (url.protocol !== `${pageProtocol}:` && url.hostname !== `${pageProtocol}.localhost`) return 'unhandled';
  const [bookId, entry] = decodeURIComponent(url.pathname.slice(1)).split('/');
  const extension = url.searchParams.get('extension') ?? '';
  if (!bookId || !/^\d+$/.test(entry) || !Object.values(pageExtensions).includes(extension)) {
    throw new Error(translate('插图保存失败'));
  }
  const target = await save({
    title: translate('保存图片'),
    defaultPath: defaultName.replace(/\.png$/, `.${extension}`),
    filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
  });
  if (!target) return 'cancelled';
  const bytes = await invoke<ArrayBuffer | number[]>('read_comic_page', { bookId, entryIndex: Number(entry) });
  await writeFile(target, new Uint8Array(bytes));
  return 'saved';
}
