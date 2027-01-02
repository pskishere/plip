import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { translate } from '../lib/i18n';
import { discardMediaArchive, hasLocalMediaCopy } from '../lib/native/mediaArchive';
import { localizeNativeError } from '../lib/native/localizedErrors';
import { isAndroidRuntime, isIosRuntime } from '../lib/native/tauriBridge';
import { saveMediaSubtitleChapters, updateBookMeta } from '../lib/storage/db';
import { formatClock } from '../lib/utils/clock';
import type { BookBlock, BookMeta, BookMetaUpdate, ChapterData } from '../types/book';

export interface UseVideoSubtitlesOptions {
  book: BookMeta;
  allChapters: ChapterData[];
  inTauri: boolean;
  setAllChapters: Dispatch<SetStateAction<ChapterData[]>>;
  setLoadedChapters: Dispatch<SetStateAction<Set<number>>>;
  chaptersFullyLoadedRef: MutableRefObject<boolean>;
  setChaptersFullyLoaded: Dispatch<SetStateAction<boolean>>;
  onUpdateBook: (bookId: string, update: BookMetaUpdate) => void;
  onToast: (message: string) => void;
}

/**
 * Manages video subtitle persistence, local ASR transcription, legacy YouTube
 * caption auto-refetch (desktop only), and manual subtitle file import.
 */
export function useVideoSubtitles({
  book,
  allChapters,
  inTauri,
  setAllChapters,
  setLoadedChapters,
  chaptersFullyLoadedRef,
  setChaptersFullyLoaded,
  onUpdateBook,
  onToast,
}: UseVideoSubtitlesOptions) {
  const [headerSubtitleParsing, setHeaderSubtitleParsing] = useState(false);
  const headerSubtitleInputRef = useRef<HTMLInputElement | null>(null);

  const downloadForTranscription = useCallback(async (
    bookId: string,
    videoId: string,
    audioOnly = false,
  ) => {
    if (import.meta.env.MODE === 'app-store') return;
    const { downloadYoutubeVideo, onYoutubeDownloadProgress } =
      await import('../lib/native/youtube');
    let settled = false;
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const finished = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const unsubscribe = onYoutubeDownloadProgress((progress) => {
      if (progress.bookId !== bookId || settled) return;
      if (progress.phase === 'done') {
        settled = true;
        resolveDone();
      } else if (progress.phase === 'error') {
        settled = true;
        rejectDone(new Error(progress.message));
      }
    });
    try {
      await downloadYoutubeVideo(videoId, bookId, audioOnly);
      if (!settled) {
        settled = true;
        resolveDone();
      }
      await finished;
      if (!audioOnly) {
        onUpdateBook(bookId, { downloadedVideo: true });
      }
    } finally {
      settled = true;
      unsubscribe();
      finished.catch(() => {});
    }
  }, [onUpdateBook]);

  const persistCueChapters = useCallback(async (cues: { start: number; end: number; text: string }[]) => {
    const { cueSections } = await import('../lib/parsers/subtitleParser');
    const sections = cueSections(cues);
    const chapters: ChapterData[] = sections.map((section, index) => {
      const blocks: BookBlock[] = section.cues.map((cue) => ({
        type: 'paragraph',
        text: cue.text,
        cueStart: Math.round(cue.start * 1000) / 1000,
        cueEnd: Math.round(cue.end * 1000) / 1000,
      }));
      const charCount = blocks.reduce((sum, block) => sum + ('text' in block ? block.text.length : 0), 0);
      return {
        id: `${book.id}:${index}`,
        bookId: book.id,
        index,
        title: `${index + 1} · ${formatClock(section.cues[0]!.start)} – ${formatClock(section.cues[section.cues.length - 1]!.end)}`,
        level: 0,
        charCount,
        blocks,
      };
    });
    await saveMediaSubtitleChapters(book.id, chapters);
    setAllChapters(chapters);
    setLoadedChapters(new Set(chapters.map((chapter) => chapter.index)));
    chaptersFullyLoadedRef.current = true;
    setChaptersFullyLoaded(true);
    return cues.length;
  }, [book.id, chaptersFullyLoadedRef, setAllChapters, setChaptersFullyLoaded, setLoadedChapters]);

  const transcribeLocally = useCallback(async (): Promise<number> => {
    const { isAndroidRuntime: isAndroid, isIosRuntime: isIos } = await import('../lib/native/tauriBridge');
    if (isAndroid() || isIos()) {
      return 0;
    }
    const { transcribeMediaLocally, installAsrModel, asrModelReady } =
      await import('../lib/native/localAsr');

    const alreadyLocal = Boolean(book.downloadedVideo) || (await hasLocalMediaCopy(book.id).catch(() => false));
    if (!alreadyLocal && !book.youtubeVideoId) {
      return 0;
    }

    const modelReady = await asrModelReady();
    // For embeddable YouTube videos already playing via the iframe embed,
    // download lightweight audio-only (`m4a`) solely for ASR and clean it up
    // afterwards instead of pulling a full 1080p MP4.
    const useAudioOnly = !alreadyLocal && !book.youtubeRestricted;
    let downloadedTempAudio = false;

    try {
      const prepTasks: Promise<void>[] = [];
      if (!modelReady) {
        prepTasks.push(installAsrModel());
      }
      if (!alreadyLocal && book.youtubeVideoId) {
        prepTasks.push(
          downloadForTranscription(book.id, book.youtubeVideoId, useAudioOnly).then(() => {
            if (useAudioOnly) downloadedTempAudio = true;
          }),
        );
      }
      if (prepTasks.length > 0) {
        await Promise.all(prepTasks);
      }

      const cues = await transcribeMediaLocally(book.id);
      if (cues.length === 0) return 0;
      return persistCueChapters(cues);
    } finally {
      if (downloadedTempAudio) {
        await discardMediaArchive(book.id).catch(() => {});
        await updateBookMeta(book.id, { downloadedVideo: false }).catch(() => {});
      }
    }
  }, [
    book.id,
    book.downloadedVideo,
    book.youtubeRestricted,
    book.youtubeVideoId,
    downloadForTranscription,
    persistCueChapters,
  ]);

  // Captions come from the media's source plugin; without them the video is transcribed locally.
  const refetchMediaSubtitles = useCallback(async (): Promise<number> => {
    if (import.meta.env.MODE !== 'app-store' && book.mediaPluginId && book.sourceUrl) {
      try {
        const { tryFetchPluginCaptions } = await import('../lib/native/pluginMediaImport');
        const pluginCues = await tryFetchPluginCaptions(book.mediaPluginId, book.sourceUrl);
        if (pluginCues && pluginCues.length > 0) return persistCueChapters(pluginCues);
      } catch {
        // Fall through to local ASR.
      }
    }
    return transcribeLocally();
  }, [book.mediaPluginId, book.sourceUrl, persistCueChapters, transcribeLocally]);

  const subtitleRefetchAttempted = useRef<string | null>(null);
  useEffect(() => {
    if (!inTauri || isIosRuntime() || isAndroidRuntime()) return;
    if (subtitleRefetchAttempted.current === book.id) return;
    if (book.format !== 'video') return;
    const canRefetch = Boolean(book.mediaPluginId && book.sourceUrl);
    if (!canRefetch) return;
    if (allChapters.length !== 1 || allChapters[0]!.blocks.length !== 1) return;
    const only = allChapters[0]!.blocks[0]!;
    const isPlaceholder =
      (only.type === 'paragraph' && Boolean(only.isPlaceholder))
      || ('text' in only && only.text === translate('该视频暂无字幕文本，可直接播放。'));
    if (!isPlaceholder) return;
    subtitleRefetchAttempted.current = book.id;
    void (async () => {
      try {
        await refetchMediaSubtitles();
      } catch (error) {
        console.warn('media subtitle refetch failed', error);
      }
    })();
  }, [
    allChapters,
    book.format,
    book.id,
    book.mediaPluginId,
    book.sourceUrl,
    inTauri,
    refetchMediaSubtitles,
  ]);

  const handleAddSubtitleFile = useCallback(async (file: File) => {
    const { parseSubtitleFile } = await import('../lib/parsers/subtitleParser');
    const content = await file.text();
    const cues = parseSubtitleFile(file.name, content);
    if (!cues.length) throw new Error(translate('未能从该文件解析出字幕。'));
    await persistCueChapters(cues);
  }, [persistCueChapters]);

  const handleHeaderSubtitlePicked = useCallback(async (file: File | undefined) => {
    if (!file) return;
    setHeaderSubtitleParsing(true);
    try {
      await handleAddSubtitleFile(file);
    } catch (error) {
      onToast(localizeNativeError(error));
    } finally {
      setHeaderSubtitleParsing(false);
    }
  }, [handleAddSubtitleFile, onToast]);

  return {
    headerSubtitleParsing,
    headerSubtitleInputRef,
    refetchMediaSubtitles,
    handleAddSubtitleFile,
    handleHeaderSubtitlePicked,
  };
}
