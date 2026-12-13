import { translate } from '../i18n';
import { cueChapters } from './transcriptChapters';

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
  /** The YouTube video id, needed when the transcript has to be made. */
  videoId: string;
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
 * video is downloaded and recognised on the device.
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
  const { saveMediaSubtitleChapters } = await import('../storage/db');

  if (!(await asrModelReady())) {
    onProgress(translate('正在下载离线识别模型…'), null);
    await installAsrModel();
  }

  // The recogniser works on the local copy, so the video has to be there.
  // The download owns the first half of the bar, the recogniser the rest.
  await downloadWithProgress(videoId, bookId, onProgress);

  onProgress(translate('正在识别语音…'), 50);
  const unsubscribe = onAsrProgress((progress) => {
    if (progress.bookId && progress.bookId !== bookId) return;
    onProgress(progress.message, 50 + Math.round(progress.progress * 49));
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
