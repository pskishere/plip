import type { translate as TranslateFn } from '../../i18n';
import type { BookMeta, BookMetaUpdate } from '../../../types/book';

export interface SubtitlePreOpenDeps {
  shouldDelegateTranscript: () => boolean;
  enqueueDesktopTranscriptJob: (payload: {
    bookId: string;
    bookTitle: string;
    videoId: string;
  }) => Promise<unknown>;
  isMobile: boolean;
  tryFetchMediaCaptionsAndSave: (params: {
    bookId: string;
    pluginId?: string;
    sourceUrl?: string;
    onProgress?: (message: string, percent: number | null) => void;
  }) => Promise<number>;
  prepareVideoTranscript: (params: {
    bookId: string;
    videoId: string;
    onProgress: (message: string, percent: number | null) => void;
  }) => Promise<{ cueCount: number }>;
  getAllBooks: () => Promise<BookMeta[]>;
  updateBookMeta: (bookId: string, patch: BookMetaUpdate) => Promise<BookMeta | undefined | null>;
  replaceBookInState: (updated: BookMeta) => void;
  showToast: (message: string) => void;
  translate: typeof TranslateFn;
}

/**
 * Give a caption-less YouTube video a transcript BEFORE the reader opens:
 * YouTube captions first, the local recogniser when even those are missing.
 * Returns true when the book ends up with real subtitles.
 */
export async function prepareVideoSubtitlesBeforeReading(
  book: BookMeta,
  onProgress: (message: string, percent: number | null) => void,
  deps: SubtitlePreOpenDeps,
): Promise<boolean> {
  const videoId = book.youtubeVideoId;
  if (!videoId) return false;
  // Plugin captions are the cheap path: try them first.
  if (book.mediaPluginId && book.sourceUrl) {
    try {
      const count = await deps.tryFetchMediaCaptionsAndSave({
        bookId: book.id,
        pluginId: book.mediaPluginId,
        sourceUrl: book.sourceUrl,
        onProgress,
      });
      if (count > 0) {
        const all = await deps.getAllBooks().catch(() => null);
        const refreshed = all?.find((b) => b.id === book.id);
        if (refreshed) deps.replaceBookInState(refreshed);
        return true;
      }
    } catch (error) {
      console.warn('the media captions could not be read before opening', error);
    }
  }
  // No captions online: someone has to download the video and
  // recognise the speech. A phone never runs that itself — with an
  // online desktop the job is answered right away, and with none in
  // sight it waits in the cloud queue for the next time one opens.
  if (deps.shouldDelegateTranscript()) {
    try {
      await deps.enqueueDesktopTranscriptJob({
        bookId: book.id,
        bookTitle: book.title,
        videoId,
      });
      deps.showToast(deps.translate('该视频暂无字幕，已交给桌面端，生成后自动更新'));
    } catch {
      deps.showToast(deps.translate('该视频暂无字幕，请在桌面端生成或导入字幕后阅读'));
    }
    return false;
  }
  if (deps.isMobile) {
    deps.showToast(deps.translate('该视频暂无字幕，请在桌面端生成或导入字幕后阅读'));
    return false;
  }
  const result = await deps.prepareVideoTranscript({
    bookId: book.id,
    videoId,
    onProgress,
  });
  if (result.cueCount) {
    const updated = await deps.updateBookMeta(book.id, { downloadedVideo: true });
    if (updated) deps.replaceBookInState(updated);
  }
  return result.cueCount > 0;
}

export type VideoPreOpenOutcome =
  | { action: 'proceed'; book: BookMeta }
  | { action: 'abort' }
  | { action: 'modal'; book: BookMeta; needsDownload: boolean };

export interface VideoPreOpenDeps {
  skipVideoPrecheck?: boolean;
  isTauri: boolean;
  isMobile: boolean;
  isStale: () => boolean;
  hasLocalMediaCopy: (bookId: string) => Promise<boolean>;
  updateBookMeta: (bookId: string, patch: BookMetaUpdate) => Promise<BookMeta | undefined | null>;
  replaceBookInState: (updated: BookMeta) => void;
  isMediaPlaybackRestricted: (pluginId: string, sourceUrl: string) => Promise<boolean>;
  downloadBookMedia: (book: BookMeta) => void;
  hasMissingVideoSubtitles: (bookId: string) => Promise<boolean>;
  prepareSubtitles: (
    book: BookMeta,
    onProgress: (message: string, percent: number | null) => void,
  ) => Promise<boolean>;
  getAllBooks: () => Promise<BookMeta[]>;
  onShowOpening: () => void;
  onOpeningStatus: (status: string | null) => void;
  showToast: (message: string) => void;
  translate: typeof TranslateFn;
}

/**
 * Resolve all video/YouTube preconditions before entering ReaderView:
 * restricted playback check, local copy reconciliation, cloud media download,
 * and missing-subtitle generation/modal routing.
 */
export async function runVideoPreOpenCheck(
  initialBook: BookMeta,
  deps: VideoPreOpenDeps,
): Promise<VideoPreOpenOutcome> {
  if (deps.skipVideoPrecheck || !deps.isTauri) {
    return { action: 'proceed', book: initialBook };
  }

  let book = initialBook;
  let knownLocalCopy: boolean | undefined;

  // Check restricted / members-only YouTube videos BEFORE entering the reader
  // so auth & local download happen in a clean modal instead of inside the tiny PiP box.
  if (book.youtubeVideoId && !book.downloadedVideo) {
    const hasCopy = await deps.hasLocalMediaCopy(book.id).catch(() => false);
    knownLocalCopy = hasCopy;
    if (deps.isStale()) return { action: 'abort' };
    if (hasCopy) {
      book = { ...book, downloadedVideo: true };
      void deps.updateBookMeta(book.id, { downloadedVideo: true }).then((updated) => {
        if (updated) deps.replaceBookInState(updated);
      });
    } else {
      let restricted = Boolean(book.youtubeRestricted);
      if (!restricted && book.mediaPluginId && book.sourceUrl) {
        restricted = await deps.isMediaPlaybackRestricted(book.mediaPluginId, book.sourceUrl);
        if (deps.isStale()) return { action: 'abort' };
      }
      if (restricted) {
        if (!book.youtubeRestricted) {
          void deps.updateBookMeta(book.id, { youtubeRestricted: true }).then((updated) => {
            if (updated) deps.replaceBookInState(updated);
          });
        }
        return {
          action: 'modal',
          book: { ...book, youtubeRestricted: true },
          needsDownload: true,
        };
      }
    }
  }

  // If a video book is flagged as downloaded (e.g. synced from desktop)
  // or pinned to a cloud media asset, ensure the local file has landed on
  // this device before opening a broken local <video> element.
  if (book.format === 'video' && (book.downloadedVideo || book.mediaAsset)) {
    const hasCopy =
      knownLocalCopy !== undefined
        ? knownLocalCopy
        : await deps.hasLocalMediaCopy(book.id).catch(() => false);
    if (deps.isStale()) return { action: 'abort' };
    if (!hasCopy) {
      if (!deps.isMobile && book.youtubeVideoId && !book.mediaAsset) {
        if (book.downloadedVideo) {
          book = { ...book, downloadedVideo: false };
          void deps.updateBookMeta(book.id, { downloadedVideo: false }).then((updated) => {
            if (updated) deps.replaceBookInState(updated);
          });
        }
        let restricted = Boolean(book.youtubeRestricted);
        if (!restricted && book.mediaPluginId && book.sourceUrl) {
          restricted = await deps.isMediaPlaybackRestricted(book.mediaPluginId, book.sourceUrl);
          if (deps.isStale()) return { action: 'abort' };
          if (restricted) {
            book = { ...book, youtubeRestricted: true };
            void deps.updateBookMeta(book.id, { youtubeRestricted: true }).then((updated) => {
              if (updated) deps.replaceBookInState(updated);
            });
          }
        }
        if (restricted) {
          return {
            action: 'modal',
            book,
            needsDownload: true,
          };
        }
      } else if (book.mediaAsset || book.youtubeRestricted || !book.youtubeVideoId) {
        deps.downloadBookMedia(book);
        return { action: 'abort' };
      } else if (deps.isMobile) {
        book = { ...book, downloadedVideo: false };
      }
    }
  }

  // A video with no subtitles MUST have subtitles ready BEFORE the reader
  // opens, so the reader never greets with an empty placeholder page — except
  // non-YouTube external stream/embed videos, which play directly in ReaderView
  // without relying on YouTube/yt-dlp pre-open modals.
  if (book.format === 'video') {
    const missing = await deps.hasMissingVideoSubtitles(book.id).catch(() => false);
    if (deps.isStale()) return { action: 'abort' };
    if (missing) {
      if (!book.youtubeVideoId && (book.mediaStreamUrl || book.mediaEmbedUrl)) {
        return { action: 'proceed', book };
      }
      if (deps.isMobile) {
        if (!book.youtubeVideoId) {
          deps.showToast(deps.translate('该视频暂无字幕，请在桌面端生成或导入字幕后阅读'));
          return { action: 'abort' };
        }
        deps.onShowOpening();
        const prepared = await deps
          .prepareSubtitles(book, (message) => {
            if (!deps.isStale()) deps.onOpeningStatus(message);
          })
          .catch((error) => {
            console.warn('the subtitles could not be generated before opening', error);
            return false;
          });
        deps.onOpeningStatus(null);
        if (deps.isStale() || !prepared) return { action: 'abort' };
        const refreshed = (await deps.getAllBooks().catch(() => null))?.find((b) => b.id === book.id);
        if (refreshed) book = refreshed;
      } else {
        return { action: 'modal', book, needsDownload: false };
      }
    }
  }

  return { action: 'proceed', book };
}
