import { translate } from '../i18n';
import { MEDIA_FORMATS, bookFileType } from '../parsers/bookFormats';
import type { ParsedBookResult } from '../../types/book';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { isTauriApp } from './tauriBridge';
import { formatClock } from '../utils/clock.ts';

/** Seconds -> "1:23" / "1:02:03" without locale round-trips. */
export const formatDuration = formatClock;

const mediaProtocol = 'plipmedia';

type MediaArchive = { size: number; hasVideo: boolean };

/**
 * Copy a picked media file into the app-data media archive (desktop + mobile).
 * Mirrors prepare_comic_archive: native path or iOS import-inbox staging.
 */
export async function importNativeMedia(
  source: { name: string; nativePath?: string; importInboxId?: string },
  bookId: string,
): Promise<MediaArchive | undefined> {
  if (!isTauriApp()) return;
  const kind = bookFileType(source.name);
  if (!kind || !MEDIA_FORMATS.has(kind.format)) return;
  return invoke<MediaArchive>('prepare_media_archive', {
    bookId,
    path: source.nativePath ?? null,
    inboxId: source.importInboxId ?? null,
  });
}

/** Resolve the playable <video>/<audio> src for a media book on any platform.
 *
 * - Tauri (desktop + mobile): plipmedia:// custom protocol backed by the Rust media archive.
 * - Web: File stored in IndexedDB by the importer; blob URL resolved on demand.
 */
export function mediaSourceUrl(bookId: string, fileName: string): string {
  const url = new URL(convertFileSrc(`${bookId}/media`, mediaProtocol));
  url.searchParams.set('name', encodeURIComponent(fileName));
  return url.href;
}

export async function resolveMediaSource(bookId: string, fileName: string): Promise<string> {
  if (isTauriApp()) return mediaSourceUrl(bookId, fileName);
  const { getStoredMediaFile } = await import('../storage/db');
  const file = await getStoredMediaFile(bookId);
  if (!file) throw new Error(translate('媒体文件已被清除，请重新导入。'));
  return URL.createObjectURL(file);
}

export async function discardMediaArchive(bookId: string): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('discard_media_archive', { bookId }).catch(() => {});
}

/**
 * Whether a local copy of the book's media sits in the archive.
 *
 * A download that finished while the app was closing leaves the file behind
 * without the "downloaded" flag, which would keep the reader on the YouTube
 * embed; the reader uses this to repair the record.
 */
export async function hasLocalMediaCopy(bookId: string): Promise<boolean> {
  if (!isTauriApp()) return false;
  try {
    return await invoke<boolean>('media_archive_has_media', { bookId });
  } catch {
    return false;
  }
}

export function isMediaParsedBook(parsed: ParsedBookResult): boolean {
  return MEDIA_FORMATS.has(parsed.meta.format);
}

/** Web only: store the picked media file for playback after reload. */
export async function storeWebMediaFile(bookId: string, file: Blob): Promise<void> {
  if (isTauriApp()) return;
  const { putStoredMediaFile } = await import('../storage/db');
  await putStoredMediaFile(bookId, file);
  if (navigator.storage?.persist) await navigator.storage.persist().catch(() => {});
}
