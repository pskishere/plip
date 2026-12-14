import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { isTauriApp } from './tauriBridge';
import type { BookBlock } from '../../types/book';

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
 * `http://plipasset.localhost/...` on Windows/Android).
 */
export function resolveBookAssetUrl(source: string): string {
  if (!source.startsWith(`${assetProtocol}:`)) return source;
  try {
    const url = new URL(source);
    const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
    const isHostBookId =
      Boolean(url.hostname) &&
      url.hostname.toLowerCase() !== 'localhost' &&
      !url.hostname.toLowerCase().endsWith('.localhost');
    const bookId = isHostBookId ? url.hostname : segments[0] ?? '';
    const name = isHostBookId ? segments[segments.length - 1] ?? '' : segments[1] ?? '';
    if (!bookId || !name) return source;
    return convertFileSrc(`${bookId}/${name}`, assetProtocol);
  } catch {
    return source;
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
  const pending = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.type === 'image' && block.src.startsWith('data:'));
  if (!pending.length) return blocks;

  const replaced = [...blocks];
  await Promise.all(pending.map(async ({ block, index }) => {
    if (block.type !== 'image') return;
    try {
      // `store_book_asset` returns a `plipasset://{bookId}/{name}` URL which
      // `ReaderImage` resolves through `convertFileSrc` at render time.
      const stored = await invoke<string>('store_book_asset', {
        bookId,
        dataUrl: block.src,
      });
      const src = stored.startsWith(`${assetProtocol}://`)
        ? stored
        : `${assetProtocol}://${bookId}/${stored}`;
      replaced[index] = { ...block, src };
    } catch (error) {
      // A picture that cannot be stored stays where it is: the reader can
      // still show it, the database is only a little bigger.
      console.warn('Could not store the picture on the device', error);
    }
  }));
  return replaced;
}
