import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { isTauriApp } from './tauriBridge';
import type { BookBlock, ChapterData } from '../../types/book';

/**
 * The pictures that were embedded in a book, kept on the device.
 *
 * A comic or an illustrated book can hold thousands of pictures. Keeping
 * them as base64 inside the chapter records made the database grow into
 * the hundreds of megabytes, which slowed every read down. The pictures
 * are written to the app data directory and the chapter records only carry
 * a `plipasset://` URL.
 */

const assetProtocol = 'plipasset';

/**
 * Resolve a stored `plipasset://{bookId}/{name}` URL into a WebView-loadable
 * asset protocol URL (`plipasset://localhost/...` on macOS/iOS,
 * `http://plipasset.localhost/...` on Windows/Android). A new revision
 * retries assets after their files have been downloaded to the device.
 */
export function resolveBookAssetUrl(source: string, revision = 0): string {
  const localScheme = source.startsWith(`${assetProtocol}:`);
  const localHttp = source.startsWith(`http://${assetProtocol}.localhost/`) ||
    source.startsWith(`https://${assetProtocol}.localhost/`);
  if (!localScheme && !localHttp) return source;
  try {
    const url = new URL(source);
    let resolved = source;
    if (localScheme) {
      const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
      const isHostBookId =
        Boolean(url.hostname) &&
        url.hostname.toLowerCase() !== 'localhost' &&
        !url.hostname.toLowerCase().endsWith('.localhost');
      const bookId = isHostBookId ? url.hostname : segments[0] ?? '';
      const name = isHostBookId ? segments[segments.length - 1] ?? '' : segments[1] ?? '';
      if (!bookId || !name) return source;
      resolved = convertFileSrc(`${bookId}/${name}`, assetProtocol);
    }
    const version = revision > 0 ? String(revision) : url.searchParams.get('v');
    if (!version) return resolved;
    const versioned = new URL(resolved);
    versioned.searchParams.set('v', version);
    return versioned.href;
  } catch {
    return source;
  }
}

const GLOBAL_ASSET_STORE_CONCURRENCY = 6;
let activeAssetStores = 0;
const assetStoreWaiters: Array<() => void> = [];

async function withAssetStoreSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeAssetStores < GLOBAL_ASSET_STORE_CONCURRENCY) {
    activeAssetStores += 1;
  } else {
    await new Promise<void>((resolve) => {
      assetStoreWaiters.push(resolve);
    });
  }
  try {
    return await task();
  } finally {
    const next = assetStoreWaiters.shift();
    if (next) {
      next();
    } else {
      activeAssetStores -= 1;
    }
  }
}

type MediaBlock = Extract<BookBlock, { type: 'image' | 'video' }>;

async function storeBlockAsset(bookId: string, block: MediaBlock): Promise<BookBlock> {
  try {
    // `store_book_asset` returns a `plipasset://{bookId}/{name}` URL which
    // `ReaderImage` resolves through `convertFileSrc` at render time.
    const stored = await withAssetStoreSlot(() =>
      invoke<string>('store_book_asset', {
        bookId,
        dataUrl: block.src,
      }),
    );
    const src = stored.startsWith(`${assetProtocol}://`)
      ? stored
      : `${assetProtocol}://${bookId}/${stored}`;
    return { ...block, src };
  } catch (error) {
    // A picture that cannot be stored stays where it is: the reader can
    // still show it, the database is only a little bigger.
    console.warn('Could not store the picture on the device', error);
    return block;
  }
}

/**
 * Put the pictures of a book on the device and return the blocks again.
 *
 * A picture that is not a data URL is left alone: it is either already on
 * the device or it points somewhere else.
 */
export async function externalizeBookImages(
  bookId: string,
  blocks: BookBlock[],
): Promise<BookBlock[]> {
  if (!isTauriApp()) return blocks;
  const pending: Array<{ block: MediaBlock; index: number }> = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    if ((block.type === 'image' || block.type === 'video') && block.src.startsWith('data:')) {
      pending.push({ block, index });
    }
  }
  if (!pending.length) return blocks;

  const replaced = [...blocks];
  const CONCURRENCY = 4;
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const { block, index } = pending[cursor++]!;
      const updated = await storeBlockAsset(bookId, block);
      if (updated !== block) {
        replaced[index] = updated;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, () => worker()));
  return replaced;
}

/**
 * Externalize embedded media across all chapters of a book under a bounded
 * global IPC concurrency cap so multi-chapter illustrated books do not flood
 * the native bridge with hundreds of simultaneous base64 writes.
 */
export async function externalizeBookChaptersImages(
  bookId: string,
  chapters: ChapterData[],
  concurrency = GLOBAL_ASSET_STORE_CONCURRENCY,
): Promise<ChapterData[]> {
  if (!isTauriApp() || chapters.length === 0) return chapters;
  const pending: Array<{ chapterIndex: number; blockIndex: number; block: MediaBlock }> = [];
  for (let chapterIndex = 0; chapterIndex < chapters.length; chapterIndex += 1) {
    const blocks = chapters[chapterIndex]!.blocks;
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex]!;
      if ((block.type === 'image' || block.type === 'video') && block.src.startsWith('data:')) {
        pending.push({ chapterIndex, blockIndex, block });
      }
    }
  }
  if (pending.length === 0) return chapters;

  const replacedChapters = [...chapters];
  const replacedBlocksByChapter = new Map<number, BookBlock[]>();
  const getMutableBlocks = (chapterIndex: number): BookBlock[] => {
    let blocks = replacedBlocksByChapter.get(chapterIndex);
    if (!blocks) {
      blocks = [...chapters[chapterIndex]!.blocks];
      replacedBlocksByChapter.set(chapterIndex, blocks);
      replacedChapters[chapterIndex] = { ...chapters[chapterIndex]!, blocks };
    }
    return blocks;
  };

  const workerCount = Math.min(Math.max(1, concurrency), pending.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const { chapterIndex, blockIndex, block } = pending[cursor++]!;
      const updated = await storeBlockAsset(bookId, block);
      if (updated !== block) {
        getMutableBlocks(chapterIndex)[blockIndex] = updated;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return replacedChapters;
}

export interface BookPageFiles {
  referenced: string[];
  missing: string[];
}

/**
 * The page pictures a book names, and which of those files are missing or empty.
 *
 * Returns null when this is not the desktop app, or the check itself failed.
 * A failed check must not keep a book from opening.
 */
export async function bookPageFiles(bookId: string): Promise<BookPageFiles | null> {
  if (!isTauriApp()) return null;
  try {
    return await invoke<BookPageFiles>('book_page_files', { bookId });
  } catch (error) {
    console.warn('Could not check the page files before opening', error);
    return null;
  }
}
