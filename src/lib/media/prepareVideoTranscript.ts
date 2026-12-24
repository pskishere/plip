import type { ChapterData } from '../../types/book';
import { translate } from '../i18n';
import {
  cueChapters,
  isPlaceholderSubtitleChapters as isPlaceholderChaptersBase,
  PLACEHOLDER_SUBTITLE_TEXTS,
} from './transcriptChapters';

/**
 * Whether a video book's chapters still hold only an empty or placeholder
 * subtitle entry rather than a real transcript.
 */
export function isPlaceholderSubtitleChapters(chapters: readonly ChapterData[]): boolean {
  return isPlaceholderChaptersBase(
    chapters,
    PLACEHOLDER_SUBTITLE_TEXTS.map((entry) => translate(entry)),
  );
}

/** Whether a video book in storage still lacks real subtitles. */
export async function hasMissingVideoSubtitles(bookId: string): Promise<boolean> {
  const { getAllChaptersForBook } = await import('../storage/db');
  const chapters = await getAllChaptersForBook(bookId);
  return isPlaceholderSubtitleChapters(chapters);
}

/**
 * Try fetching online YouTube captions and saving them as the book's subtitle
 * chapters. Returns the saved cue count, or 0 when no online captions exist.
 */
export async function tryFetchYoutubeCaptionsAndSave(
  bookId: string,
  videoId: string,
  onProgress?: (message: string, percent: number | null) => void,
): Promise<number> {
  const { fetchYoutubeInfo, fetchYoutubeCues, pickYoutubeCaptionTrack } =
    await import('../native/youtube');
  onProgress?.(translate('正在获取字幕…'), null);
  const info = await fetchYoutubeInfo(`https://www.youtube.com/watch?v=${videoId}`);
  const track = pickYoutubeCaptionTrack(info.captionTracks);
  const cues = track ? await fetchYoutubeCues(track) : [];
  if (!cues.length) return 0;
  onProgress?.(translate('正在生成字幕…'), 90);
  const { saveMediaSubtitleChapters } = await import('../storage/db');
  await saveMediaSubtitleChapters(bookId, cueChapters(bookId, cues));
  return cues.length;
}

/**
 * Preparing a video book for reading, without opening the reader.
 *
 * A YouTube video may carry captions, or it may carry none at all. When
 * there are none, the video has to be downloaded and recognised on the
 * device. Both steps take a while, so the caller watches the progress and
 * keeps the shelf card in its "working on it" state.
 */

export interface PrepareVideoOptions {
  /** The id of the book that was just imported. */
  bookId: string;
  /** The YouTube video id, needed when the video is not yet downloaded locally. */
  videoId?: string;
  /** Report what is happening; the number is a percentage when known. */
  onProgress: (message: string, percent: number | null) => void;
}

export interface PrepareVideoResult {
  /** How many sentences the transcript holds. */
  cueCount: number;
  /** Whether the transcript came from the local recogniser. */
  recognisedLocally: boolean;
}

/**
 * Make sure the video book has a real transcript.
 *
 * The captions from YouTube are already in place when the book was
 * imported, so this is only called for a video that carries none: the
 * video is downloaded (if not already present locally) and recognised on
 * the device.
 */
export async function prepareVideoTranscript({
  bookId,
  videoId,
  onProgress,
}: PrepareVideoOptions): Promise<PrepareVideoResult> {
  const { isAndroidRuntime, isIosRuntime } = await import('../native/tauriBridge');
  if (isAndroidRuntime() || isIosRuntime()) {
    throw new Error(translate('当前平台不支持下载 YouTube 视频，请改用字幕导入。'));
  }
  const { transcribeMediaLocally, installAsrModel, asrModelReady, onAsrProgress } =
    await import('../native/localAsr');
  const { hasLocalMediaCopy } = await import('../native/mediaArchive');
  const { saveMediaSubtitleChapters } = await import('../storage/db');

  if (!(await asrModelReady())) {
    onProgress(translate('正在下载离线识别模型…'), null);
    await installAsrModel();
  }

  // The recogniser works on the local copy. Skip downloading when the file is
  // already cached on disk (e.g. right after restricted video download or for
  // locally imported video files).
  const alreadyLocal = await hasLocalMediaCopy(bookId).catch(() => false);
  let asrBase = 0;
  let asrSpan = 99;
  if (!alreadyLocal) {
    if (!videoId) {
      throw new Error(translate('本地没有视频文件，无法转写。'));
    }
    await downloadWithProgress(videoId, bookId, onProgress);
    asrBase = 50;
    asrSpan = 49;
  }

  onProgress(translate('正在识别语音…'), asrBase);
  const unsubscribe = onAsrProgress((progress) => {
    if (progress.bookId && progress.bookId !== bookId) return;
    onProgress(progress.message, asrBase + Math.round(progress.progress * asrSpan));
  });
  try {
    const cues = await transcribeMediaLocally(bookId);
    if (!cues.length) return { cueCount: 0, recognisedLocally: false };
    const chapters = cueChapters(bookId, cues);
    await saveMediaSubtitleChapters(bookId, chapters);
    return { cueCount: cues.length, recognisedLocally: true };
  } finally {
    unsubscribe();
  }
}

/** Download the video and wait until it is really on the device. */
function downloadWithProgress(
  videoId: string,
  bookId: string,
  onProgress: (message: string, percent: number | null) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let unsubscribe: () => void = () => undefined;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (error) reject(error);
      else resolve();
    };
    void import('../native/youtube')
      .then(({ downloadYoutubeVideo, onYoutubeDownloadProgress }) => {
        unsubscribe = onYoutubeDownloadProgress((progress) => {
          if (progress.bookId !== bookId) return;
          if (progress.phase === 'done') {
            onProgress(translate('视频已下载，正在识别语音…'), 50);
            finish();
          } else if (progress.phase === 'error') {
            finish(new Error(progress.message));
          } else if (progress.phase === 'downloading') {
            onProgress(
              translate('正在下载视频以便本地转写…（{percent}%）', { percent: Math.floor(progress.percent) }),
              Math.floor(progress.percent * 0.5),
            );
          }
        });
        return downloadYoutubeVideo(videoId, bookId);
      })
      .catch((error) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
