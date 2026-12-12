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

/** Whether a picture is already on the device. */
export function isStoredAsset(source: string): boolean {
  return source.startsWith(`${assetProtocol}:`) || source.startsWith(`${assetProtocol}.localhost`);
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
      const name = await invoke<string>('store_book_asset', {
        bookId,
        dataUrl: block.src,
      });
      replaced[index] = { ...block, src: assetSrc(bookId, name) };
    } catch (error) {
      // A picture that cannot be stored stays where it is: the reader can
      // still show it, the database is only a little bigger.
      console.warn('Could not store the picture on the device', error);
    }
  }));
  return replaced;
}

/**
 * The URL the reader uses for a stored picture.
 *
 * The WebView cannot load a custom scheme on its own, so it has to go
 * through the asset protocol the same way a local file does.
 */
export function assetSrc(bookId: string, name: string): string {
  return convertFileSrc(`${bookId}/${name}`, assetProtocol);
}

/** The URL the reader uses for a stored picture. */
export function storedAssetSrc(bookId: string, name: string): string {
  return convertFileSrc(`${bookId}/${name}`, assetProtocol);
}

export interface EmbeddedImageMigration {
  /** The books that were walked. */
  books: number;
  /** The chapters that were rewritten. */
  chapters: number;
  /** The pictures that were moved onto the device. */
  images: number;
  /** How many bytes the database gave back. */
  bytesSaved: number;
}

/**
 * Move the pictures that were embedded in a book onto the device.
 *
 * Books that were imported before the pictures were kept on the disk still
 * carry them as base64 in their chapter records, which makes the database
 * enormous. The migration walks the chapters and rewrites them, so the
 * database can be small again.
 */
export async function migrateEmbeddedImages(): Promise<EmbeddedImageMigration | null> {
  if (!isTauriApp()) return null;
  return invoke<EmbeddedImageMigration>('migrate_embedded_images');
}
