/**
 * Host YouTube media engine bridge: yt-dlp downloads for embed-restricted videos.
 * Metadata, captions and sign-in live in the `plip.youtube` source plugin.
 */
import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { isTauriApp, isAndroidRuntime, isIosRuntime } from './tauriBridge';

export interface YoutubeDownloadProgress {
  bookId: string;
  phase: 'resolving' | 'downloading' | 'merging' | 'done' | 'error';
  percent: number;
  message: string;
}

export interface YoutubeDownloadResult {
  fileName: string;
  sizeBytes: number;
}

export async function downloadYoutubeVideo(
  videoId: string,
  bookId: string,
  audioOnly = false,
): Promise<YoutubeDownloadResult> {
  // The mobile build ships no downloader, so a local copy of the video is
  // not something it can offer.
  if (isAndroidRuntime() || isIosRuntime()) {
    throw new Error(translate('当前平台不支持下载 YouTube 视频，请改用字幕导入。'));
  }
  return invoke<YoutubeDownloadResult>('youtube_download_video', { videoId, bookId, audioOnly });
}

export async function cancelYoutubeDownload(bookId: string): Promise<void> {
  if (!isTauriApp() || isAndroidRuntime() || isIosRuntime()) return;
  await invoke('youtube_cancel_download', { bookId }).catch(() => {});
}

/** Subscribe to download progress events; returns an unsubscribe function. */
export function onYoutubeDownloadProgress(
  handler: (progress: YoutubeDownloadProgress) => void,
): () => void {
  if (!('__TAURI_INTERNALS__' in window)) return () => undefined;
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void import('@tauri-apps/api/event').then(({ listen }) =>
    listen<YoutubeDownloadProgress>('youtube-download', (event) => {
      if (!cancelled) handler(event.payload);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }),
  );
  return () => {
    cancelled = true;
    unlisten?.();
  };
}
