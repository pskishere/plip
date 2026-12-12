import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MEDIA_FORMATS } from '../lib/parsers/bookFormats';
import { resolveMediaSource } from '../lib/native/mediaArchive';
import type { BookMeta, BookMetaUpdate, ChapterData, ReaderDestination } from '../types/book';

export interface MediaCue {
  blockIndex: number;
  cueStart: number;
  cueEnd: number;
  text: string;
  /** The placeholder block that stands in for a missing transcript. */
  isPlaceholder?: boolean;
}

export interface MediaChapter {
  index: number;
  title: string;
  cues: MediaCue[];
}

interface MediaPlaybackOptions {
  book: BookMeta;
  destination: ReaderDestination | null;
  initialChapters: ChapterData[];
  onChapterChange?: (index: number) => void;
  onProgress?: (update: BookMetaUpdate) => void;
}

export interface MediaPlaybackController {
  chapters: MediaChapter[];
  chapterIndex: number;
  activeCueIndex: number | null;
  currentTime: number;
  duration: number;
  playing: boolean;
  rate: number;
  sourceUrl: string | null;
  unavailable: boolean;
  /** YouTube embed rejection (error 101/150): offer "open on YouTube" instead of retry. */
  embedBlocked: boolean;
  /** The video cannot be embedded (owner disabled it, or it is members-only),
   *  so the player has to use a local copy instead. */
  restricted: boolean;
  retry: () => void;
  youtubeVideoId?: string;
  register: (element: HTMLMediaElement | null) => void;
  toggle: () => void;
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  seekToCue: (chapterIndex: number, blockIndex: number) => void;
  setRate: (rate: number) => void;
  skip: (delta: number) => void;
  /** AB loop: null when inactive; start<=end bounds in seconds. */
  abLoop: { start: number; end: number } | null;
  toggleAbPoint: () => void;
  clearAbLoop: () => void;
  getPosition: () => { chapterIndex: number; blockIndex: number; time: number };
}

const RATES = [0.75, 1, 1.25, 1.5, 2, 2.5];

// --- YouTube IFrame adapter ----------------------------------------------
let ytApiPromise: Promise<any> | null = null;
function youTubeApi(): Promise<any> {
  ytApiPromise ??= new Promise((resolve, reject) => {
    const existing = (window as any).YT;
    if (existing?.Player) return resolve(existing);
    const previous = (window as any).onYouTubeIframeAPIReady;
    (window as any).onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve((window as any).YT);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = () => reject(new Error('YouTube IFrame API failed to load'));
    document.head.appendChild(script);
    window.setTimeout(() => {
      if (!(window as any).YT?.Player) reject(new Error('YouTube IFrame API timed out'));
    }, 15000);
  });
  return ytApiPromise;
}

function chapterCues(chapter: ChapterData): MediaCue[] {
  const cues: MediaCue[] = [];
  chapter.blocks.forEach((block, blockIndex) => {
    if (block.type === 'paragraph' && block.cueStart !== undefined && block.cueEnd !== undefined && block.text.trim()) {
      cues.push({
        blockIndex,
        cueStart: block.cueStart,
        cueEnd: block.cueEnd,
        text: block.text,
        isPlaceholder: block.isPlaceholder,
      });
    }
  });
  return cues;
}

function findCueAt(chapters: MediaChapter[], time: number): { chapterIndex: number; cueIndex: number | null } {
  for (let index = 0; index < chapters.length; index++) {
    const cues = chapters[index]!.cues;
    if (!cues.length) continue;
    const chapterEnd = cues[cues.length - 1]!.cueEnd;
    if (index < chapters.length - 1 && time > chapterEnd + 1) continue;
    for (let cueIndex = 0; cueIndex < cues.length; cueIndex++) {
      const cue = cues[cueIndex]!;
      if (time >= cue.cueStart - 0.2 && time < cue.cueEnd + 0.2) {
        return { chapterIndex: index, cueIndex };
      }
      if (cue.cueStart > time) break;
    }
    // Past the transcript's end (e.g. video outro): stay on the last cue so
    // the highlight and follow target never disappear.
    if (index === chapters.length - 1 && time > chapterEnd) {
      return { chapterIndex: index, cueIndex: cues.length - 1 };
    }
    // Between cues inside this chapter.
    return { chapterIndex: index, cueIndex: null };
  }
  return { chapterIndex: 0, cueIndex: null };
}

export function useMediaPlayback({
  book, destination, initialChapters, onChapterChange, onProgress,
}: MediaPlaybackOptions): MediaPlaybackController | null {
  const enabled = MEDIA_FORMATS.has(book.format);
  const chapters = useMemo<MediaChapter[]>(
    () => enabled
      ? initialChapters.map((chapter) => ({ index: chapter.index, title: chapter.title, cues: chapterCues(chapter) }))
      : [],
    [enabled, initialChapters],
  );

  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  // A YouTube book whose video was downloaded into the media archive plays
  // from the local file, so it is no longer bound by the embed restriction.
  const localVideoMode = Boolean(book.youtubeVideoId) && Boolean(book.downloadedVideo);
  const youtubeMode = Boolean(book.youtubeVideoId) && !localVideoMode;
  // The actual YT.Player instance: toggle/seek must call the player API,
  // not the host div (an HTMLElement has no playVideo).
  const ytPlayerInstanceRef = useRef<any>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  /** 'embed-blocked': YouTube refuses embedding (error 101/150); 'load': generic failure. */
  const [failureKind, setFailureKind] = useState<'load' | 'embed-blocked'>('load');
  const [retryVersion, setRetryVersion] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(book.mediaDuration ?? 0);
  const [rateIndex, setRateIndex] = useState(1);
  const rateIndexRef = useRef(1);
  const [activeCueIndex, setActiveCueIndex] = useState<number | null>(null);
  const [chapterIndex, setChapterIndex] = useState(book.progress.chapterIndex);
  // AB loop: first press sets A, second sets B and enables looping; third clears.
  const [abLoop, setAbLoop] = useState<{ start: number; end: number } | null>(null);
  const abPointRef = useRef<number | null>(null);

  const mediaRef = useRef<HTMLMediaElement | null>(null);
  /** Removes the listeners of the media element this hook attached last. */
  const mediaCleanupRef = useRef<(() => void) | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const resumedRef = useRef(false);
  const resumeTargetRef = useRef(0);
  const latestPosition = useRef({ chapterIndex: 0, blockIndex: 0, time: 0 });
  const onChapterChangeRef = useRef(onChapterChange);
  const onProgressRef = useRef(onProgress);
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;

  useLatest(onChapterChangeRef, onChapterChange);
  useLatest(onProgressRef, onProgress);

  // Resolve the playable source once per book (Tauri protocol URL or web blob).
  useEffect(() => {
    if (!enabled || youtubeMode) return;
    let cancelled = false;
    setLoadFailed(false);
    // A downloaded YouTube book is stored as {id}.bin; the ?name= query decides
    // the MIME type, so ask for the real container instead of the ".yt" book name.
    const fileName = localVideoMode ? `${book.id}.mp4` : book.fileName;
    resolveMediaSource(book.id, fileName)
      .then((url) => {
        if (cancelled) {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url);
          return;
        }
        objectUrlRef.current = url.startsWith('blob:') ? url : null;
        setSourceUrl(url);
      })
      .catch((error) => {
        console.error('Could not resolve media source', error);
        if (!cancelled) {
          setFailureKind('load');
          setLoadFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [book.id, book.fileName, enabled, localVideoMode, retryVersion]);

  useEffect(() => () => {
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    mediaCleanupRef.current?.();
    mediaCleanupRef.current = null;
  }, []);

  // YouTube IFrame adapter: mount the player into #plip-yt-host when the surface renders it.
  useEffect(() => {
    if (!enabled || !youtubeMode) return;
    let cancelled = false;
    let player: any = null;
    let pollTimer = 0;
    const tick = () => {
      // Mount check via DOM (register no longer tracks the host element here).
      const element = document.getElementById('plip-yt-host');
      if (!element || cancelled) return;
      const state = player?.getPlayerState?.();
      setPlaying(state === 1);
      const time = player?.getCurrentTime?.() ?? 0;
      const loop = abLoopRef.current;
      if (loop && time >= loop.end) {
        player?.seekTo(loop.start, true);
        return;
      }
      setCurrentTime(time);
      latestPosition.current = { ...latestPosition.current, time };
      const located = findCueAt(chaptersRef.current, time);
      setActiveCueIndex(located.cueIndex);
      if (located.chapterIndex !== latestPosition.current.chapterIndex) {
        latestPosition.current.chapterIndex = located.chapterIndex;
        setChapterIndex(located.chapterIndex);
        onChapterChangeRef.current?.(located.chapterIndex);
      }
      const total = player?.getDuration?.() ?? 0;
      if (total > 0 && Math.abs(total - durationRef.current) > 0.5) {
        durationRef.current = total;
        setDuration(total);
      }
    };
    youTubeApi()
      .then((YT: any) => {
        if (cancelled) return;
        if (!document.getElementById('plip-yt-host')) {
          // Surface not mounted yet — retry after a frame instead of failing silently.
          window.setTimeout(() => setRetryVersion((version) => version + 1), 120);
          return;
        }
        player = new YT.Player('plip-yt-host', {
          // note: instance also stored in ytPlayerInstanceRef onReady
          videoId: book.youtubeVideoId,
          playerVars: {
            controls: 0, disablekb: 1, fs: 0, playsinline: 1,
            iv_load_policy: 3, modestbranding: 1, rel: 0, hl: 'en',
            // Our transcript is the reading surface — never show YouTube's own CC.
            cc_load_policy: 0, cc_lang_pref: 'en',
          },
          events: {
            onReady: () => {
              ytPlayerInstanceRef.current = player;
              if (resumeTargetRef.current > 0) {
                player?.seekTo(resumeTargetRef.current, true);
              }
              player?.setPlaybackRate(RATES[rateIndexRef.current] ?? 1);
              // Turn off any auto-selected caption track (cc_load_policy alone
              // does not suppress captions remembered from the YouTube account).
              try {
                player?.setOptions?.('captions', 'track', {});
              } catch { /* older players ignore this */ }
              pollTimer = window.setInterval(tick, 250);
            },
            onStateChange: () => tick(),
            onError: (event: { data: number }) => {
              console.error('YouTube player error', event?.data);
              setFailureKind(event?.data === 101 || event?.data === 150 ? 'embed-blocked' : 'load');
              setLoadFailed(true);
            },
          },
        });
      })
      .catch((error) => {
        console.error('Could not load YouTube player', error);
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
      window.clearInterval(pollTimer);
      try { player?.destroy?.(); } catch { /* player already gone */ }
      ytPlayerInstanceRef.current = null;
    };
    // chapters is read through chaptersRef so the poll closure sees the latest value.
  }, [book.youtubeVideoId, enabled, youtubeMode, retryVersion]);

  // Restore the last playback position from reading progress.
  useEffect(() => {
    if (!enabled || resumedRef.current) return;
    const time = (book.progress as BookMeta['progress'] & { mediaTime?: number }).mediaTime;
    if (typeof time === 'number' && time > 0) {
      resumeTargetRef.current = time;
      setCurrentTime(time);
    }
    resumedRef.current = true;
  }, [book.progress, enabled]);

  const durationRef = useRef(book.mediaDuration ?? 0);
  const saveProgressRef = useRef<() => void>(() => {});
  const abLoopRef = useRef<{ start: number; end: number } | null>(null);
  abLoopRef.current = abLoop;

  const register = useCallback((element: HTMLMediaElement | null) => {
    // The previous element's listeners have to go first: this callback is
    // re-created whenever the chapters or the rate change, and React then
    // calls it with null and with the element again. Without the cleanup the
    // element would end up with two `timeupdate` handlers, so every tick
    // would be handled twice.
    mediaCleanupRef.current?.();
    mediaCleanupRef.current = null;
    if (youtubeMode) {
      // The player instance lives in ytPlayerInstanceRef; the host element
      // is tracked by the hook via document.getElementById. Nothing to do.
      return;
    }
    mediaRef.current = element;
    if (!element) return;
    element.playbackRate = RATES[rateIndex]!;
    // Resume the saved position once metadata (duration) is available.
    const onLoaded = () => {
      if (resumedRef.current && resumeTargetRef.current > 0 && resumeTargetRef.current < element.duration) {
        element.currentTime = resumeTargetRef.current;
        setCurrentTime(resumeTargetRef.current);
        latestPosition.current = { ...latestPosition.current, time: resumeTargetRef.current };
      }
    };
    element.addEventListener('loadedmetadata', onLoaded, { once: true });
    const onTime = () => {
      let time = element.currentTime;
      const loop = abLoopRef.current;
      if (loop && time >= loop.end) {
        element.currentTime = loop.start;
        time = loop.start;
      }
      setCurrentTime(time);
      latestPosition.current = { ...latestPosition.current, time };
      const located = findCueAt(chaptersRef.current, time);
      setActiveCueIndex(located.cueIndex);
      if (located.chapterIndex !== latestPosition.current.chapterIndex) {
        latestPosition.current.chapterIndex = located.chapterIndex;
        setChapterIndex(located.chapterIndex);
        onChapterChangeRef.current?.(located.chapterIndex);
      }
      if (element.duration && Number.isFinite(element.duration) && Math.abs(element.duration - durationRef.current) > 0.5) {
        durationRef.current = element.duration;
        setDuration(element.duration);
      }
    };
    const onPlayState = () => setPlaying(!element.paused);
    const onEnded = () => {
      setPlaying(false);
      saveProgressRef.current();
    };
    element.addEventListener('timeupdate', onTime);
    element.addEventListener('play', onPlayState);
    element.addEventListener('pause', onPlayState);
    element.addEventListener('ended', onEnded);
    mediaCleanupRef.current = () => {
      element.removeEventListener('loadedmetadata', onLoaded);
      element.removeEventListener('timeupdate', onTime);
      element.removeEventListener('play', onPlayState);
      element.removeEventListener('pause', onPlayState);
      element.removeEventListener('ended', onEnded);
    };
  }, [rateIndex, youtubeMode]);

  const saveProgress = useCallback(() => {
    const { chapterIndex: chapter, blockIndex, time } = latestPosition.current;
    const total = durationRef.current || book.mediaDuration || 0;
    const percent = total > 0 ? Math.min(100, (time / total) * 100) : book.progress.percent;
    onProgressRef.current?.({
      lastReadAt: Date.now(),
      ...(percent >= 99.5 ? { finished: true } : {}),
      progress: {
        chapterIndex: chapter,
        blockIndex,
        scrollRatio: 0,
        percent,
        ...(total > 0 ? { mediaTime: Math.floor(time * 10) / 10 } : {}),
      },
    });
  }, [book.mediaDuration, book.progress.percent]);

  saveProgressRef.current = saveProgress;

  // Throttled progress persistence while playing + save on pause.
  useEffect(() => {
    if (!enabled || !playing) return;
    const timer = window.setInterval(saveProgress, 5000);
    return () => window.clearInterval(timer);
  }, [enabled, playing, saveProgress]);

  const play = useCallback(() => {
    if (youtubeMode) {
      const playerInstance = ytPlayerInstanceRef.current;
      if (!playerInstance) return;
      // WKWebView autoplay policy: programmatic playVideo() without a recent
      // user gesture is silently ignored (state stays paused). Muting first
      // lifts the restriction; once playback really starts we restore sound.
      try {
        if (playerInstance.getPlayerState?.() !== 1) {
          playerInstance.mute();
          playerInstance.playVideo();
          const restore = () => {
            playerInstance.unMute();
          };
          playerInstance.addEventListener?.('onStateChange', restore);
          window.setTimeout(() => {
            playerInstance.removeEventListener?.('onStateChange', restore);
            if (playerInstance.getPlayerState?.() === 1) playerInstance.unMute();
          }, 1500);
        } else {
          playerInstance.playVideo();
        }
      } catch { /* player not ready yet */ }
      return;
    }
    void mediaRef.current?.play().catch(() => {});
  }, [youtubeMode]);

  const pause = useCallback(() => {
    if (youtubeMode) return void ytPlayerInstanceRef.current?.pauseVideo?.();
    mediaRef.current?.pause();
  }, [youtubeMode]);

  const toggle = useCallback(() => {
    if (youtubeMode) {
      const playerInstance = ytPlayerInstanceRef.current;
      const state = playerInstance?.getPlayerState?.();
      if (state === 1) playerInstance?.pauseVideo?.();
      else play();
      return;
    }
    const element = mediaRef.current;
    if (!element) return;
    if (element.paused) play();
    else element.pause();
  }, [play, youtubeMode]);

  const seek = useCallback((seconds: number) => {
    if (youtubeMode) {
      ytPlayerInstanceRef.current?.seekTo?.(Math.max(0, seconds), true);
      setCurrentTime(seconds);
      latestPosition.current = { ...latestPosition.current, time: seconds };
      const located = findCueAt(chapters, seconds);
      setActiveCueIndex(located.cueIndex);
      return;
    }
    const element = mediaRef.current;
    if (!element) return;
    const target = Math.max(0, Math.min(element.duration || durationRef.current, seconds));
    element.currentTime = target;
    setCurrentTime(target);
    latestPosition.current = { ...latestPosition.current, time: target };
    const located = findCueAt(chapters, target);
    setActiveCueIndex(located.cueIndex);
    if (located.chapterIndex !== latestPosition.current.chapterIndex) {
      latestPosition.current.chapterIndex = located.chapterIndex;
      setChapterIndex(located.chapterIndex);
      onChapterChangeRef.current?.(located.chapterIndex);
    }
  }, [chapters]);

  const seekToCue = useCallback((chapter: number, blockIndex: number) => {
    const cue = chapters[chapter]?.cues.find((entry) => entry.blockIndex === blockIndex);
    if (cue) seek(cue.cueStart + 0.01);
  }, [chapters, seek]);

  const skip = useCallback((delta: number) => {
    seek(latestPosition.current.time + delta);
  }, [seek]);

  const setRate = useCallback((rate: number) => {
    const next = Math.max(0, RATES.indexOf(rate) >= 0 ? RATES.indexOf(rate) : 1);
    setRateIndex(next);
    rateIndexRef.current = next;
    if (youtubeMode) ytPlayerInstanceRef.current?.setPlaybackRate?.(RATES[next]);
    else if (mediaRef.current) mediaRef.current.playbackRate = RATES[next]!;
  }, [youtubeMode]);

  const toggleAbPoint = useCallback(() => {
    const current = latestPosition.current.time;
    const pending = abPointRef.current;
    if (pending === null) {
      abPointRef.current = current;
      setAbLoop(null);
    } else {
      const start = Math.min(pending, current);
      const end = Math.max(pending + 0.5, current);
      abPointRef.current = null;
      setAbLoop({ start, end });
    }
  }, []);

  const clearAbLoop = useCallback(() => {
    abPointRef.current = null;
    setAbLoop(null);
  }, []);

  const retry = useCallback(() => {
    resumedRef.current = false;
    setFailureKind('load');
    setRetryVersion((version) => version + 1);
  }, []);

  // Jump to a chapter/block destination opened from the shelf or search.
  const destinationRef = useRef<ReaderDestination | null>(null);
  destinationRef.current = destination;
  const latestDestination = useRef<ReaderDestination | null>(destination);
  useEffect(() => {
    if (!enabled || destinationRef.current === latestDestination.current) return;
    latestDestination.current = destination;
    const blockIndex = destination?.blockIndex;
    if (destination?.chapterIndex !== undefined && blockIndex !== undefined) {
      const cue = chapters[destination.chapterIndex]?.cues.find((entry) => entry.blockIndex === blockIndex);
      if (cue) seek(cue.cueStart + 0.01);
    }
  }, [chapters, destination, enabled, seek]);

  if (!enabled) return null;
  return {
    chapters,
    chapterIndex,
    activeCueIndex,
    currentTime,
    duration: duration || book.mediaDuration || 0,
    playing,
    rate: RATES[rateIndex]!,
    sourceUrl,
    // Undefined once the video is downloaded: the surface then plays the local
    // file and must not mount the YouTube host alongside it.
    youtubeVideoId: youtubeMode ? book.youtubeVideoId : undefined,
    unavailable: loadFailed,
    embedBlocked: loadFailed && failureKind === 'embed-blocked',
    restricted: Boolean(book.youtubeRestricted),
    retry,
    register,
    toggle,
    play,
    pause,
    seek,
    seekToCue,
    setRate,
    skip,
    abLoop,
    toggleAbPoint,
    clearAbLoop,
    getPosition: () => latestPosition.current,
  };
}

function useLatest<T>(ref: { current: T }, value: T) {
  ref.current = value;
}
