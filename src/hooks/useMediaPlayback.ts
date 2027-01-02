import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { claimGlobalPlayback, releaseGlobalPlayback } from '../lib/audio/globalPlaybackCoordinator';
import { MEDIA_FORMATS } from '../lib/parsers/bookFormats';
import { bindLocalVideoBackground, canBackgroundLocalVideo, cancelVideoPlaybackHold, isVideoPlaybackHeld, parkReadingVideo, placeReadingVideo, retainedMediaUrl, syncReadingNowPlaying, type LocalVideoBackgroundHandle } from '../lib/media/videoBackground';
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
  /** The user asked to play and the picture has not started yet. */
  starting: boolean;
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
  /** Generic third-party HTTPS embed URL returned by external `.plipx` media plugins. */
  mediaEmbedUrl?: string;
  register: (element: HTMLMediaElement | null) => void;
  toggle: () => void;
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  seekToCue: (chapterIndex: number, blockIndex: number, autoPlay?: boolean) => void;
  setRate: (rate: number) => void;
  skip: (delta: number) => void;
  /** AB loop: null when inactive; start<=end bounds in seconds. */
  abLoop: { start: number; end: number } | null;
  toggleAbPoint: () => void;
  clearAbLoop: () => void;
  getPosition: () => { chapterIndex: number; blockIndex: number; time: number };
}

const RATES = [0.75, 1, 1.25, 1.5, 2, 2.5];
const RATE_STORAGE_KEY = 'plip.media.playbackRate.v1';

function readSavedRateIndex(): number {
  if (typeof window === 'undefined' || !window.localStorage) return 1;
  try {
    const raw = Number(window.localStorage.getItem(RATE_STORAGE_KEY));
    const idx = RATES.indexOf(raw);
    return idx >= 0 ? idx : 1;
  } catch {
    return 1;
  }
}

function writeSavedRate(rate: number) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(RATE_STORAGE_KEY, String(rate));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * How often the playback clock reaches React state.
 *
 * The progress bar and the time label only need a readable resolution, and
 * the raw media events fire four times a second, so the UI is updated at
 * roughly twice that rate instead of on every event.
 */
const CLOCK_PUBLISH_MS = 250;

// --- YouTube IFrame adapter ----------------------------------------------
interface YouTubePlayer {
  playVideo?: () => void;
  pauseVideo?: () => void;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  getPlayerState?: () => number;
  getCurrentTime?: () => number;
  getDuration?: () => number;
  setPlaybackRate?: (rate: number) => void;
  setOptions?: (module: string, option: string, value: Record<string, unknown>) => void;
  mute?: () => void;
  unMute?: () => void;
  addEventListener?: (event: string, listener: () => void) => void;
  removeEventListener?: (event: string, listener: () => void) => void;
  destroy?: () => void;
}

interface YouTubePlayerOptions {
  videoId?: string;
  playerVars?: Record<string, number | string>;
  events?: {
    onReady?: () => void;
    onStateChange?: () => void;
    onError?: (event: { data: number }) => void;
  };
}

interface YouTubeIframeApi {
  Player: new (elementId: string, options: YouTubePlayerOptions) => YouTubePlayer;
}

interface YouTubeWindow extends Window {
  YT?: YouTubeIframeApi;
  onYouTubeIframeAPIReady?: () => void;
}

let ytApiPromise: Promise<YouTubeIframeApi> | null = null;
function youTubeApi(): Promise<YouTubeIframeApi> {
  if (ytApiPromise) return ytApiPromise;
  const promise = new Promise<YouTubeIframeApi>((resolve, reject) => {
    const win = window as YouTubeWindow;
    if (win.YT?.Player) return resolve(win.YT);
    let settled = false;
    let timeoutId = 0;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      cb();
    };
    const previous = win.onYouTubeIframeAPIReady;
    win.onYouTubeIframeAPIReady = () => {
      previous?.();
      const api = win.YT;
      if (api?.Player) finish(() => resolve(api));
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = () => finish(() => {
      ytApiPromise = null;
      reject(new Error('YouTube IFrame API failed to load'));
    });
    document.head.appendChild(script);
    timeoutId = window.setTimeout(() => {
      if (win.YT?.Player) return finish(() => resolve(win.YT!));
      finish(() => {
        ytApiPromise = null;
        reject(new Error('YouTube IFrame API timed out'));
      });
    }, 15000);
  });
  ytApiPromise = promise;
  return promise;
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

    // Binary search for the first cue whose cueStart > time + 0.2, then scan the immediate neighborhood.
    let lo = 0;
    let hi = cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cues[mid]!.cueStart <= time + 0.2) lo = mid + 1;
      else hi = mid;
    }
    const candidateStart = Math.max(0, lo - 2);
    for (let cueIndex = candidateStart; cueIndex < Math.min(cues.length, lo + 1); cueIndex++) {
      const cue = cues[cueIndex]!;
      if (time >= cue.cueStart - 0.2 && time < cue.cueEnd + 0.2) {
        return { chapterIndex: index, cueIndex };
      }
      if (cue.cueStart > time + 0.2) break;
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
  // A YouTube or external-plugin video whose copy was downloaded into the media archive plays
  // from the local file, so it is no longer bound by embed restrictions.
  const localVideoMode =
    Boolean(book.downloadedVideo)
    && (Boolean(book.youtubeVideoId) || Boolean(book.mediaEmbedUrl) || Boolean(book.mediaPluginId));
  const youtubeMode = Boolean(book.youtubeVideoId) && !localVideoMode;
  const mediaEmbedUrl =
    !youtubeMode
    && !localVideoMode
    && !book.mediaStreamUrl
    && typeof book.mediaEmbedUrl === 'string'
    && book.mediaEmbedUrl.startsWith('https://')
      ? book.mediaEmbedUrl
      : undefined;
  const embedMode = Boolean(mediaEmbedUrl);
  // The actual YT.Player instance: toggle/seek must call the player API,
  // not the host div (an HTMLElement has no playVideo).
  const ytPlayerInstanceRef = useRef<YouTubePlayer | null>(null);
  const unmuteTimerRef = useRef<number | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  /** 'embed-blocked': YouTube refuses embedding (error 101/150); 'load': generic failure. */
  const [failureKind, setFailureKind] = useState<'load' | 'embed-blocked'>('load');
  const [retryVersion, setRetryVersion] = useState(0);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(false);
  playingRef.current = playing;
  const [starting, setStarting] = useState(false);
  /** Set as soon as the user hits play, including before the player exists. */
  const wantsPlayRef = useRef(false);
  const playNowRef = useRef<() => void>(() => {});
  // The clock ticks about four times a second while playing. Keeping it in one
  // state re-renders the whole reader surface on every tick, so the time is
  // kept in a ref and published to the UI at a slower, fixed cadence.
  const currentTimeRef = useRef(0);
  const [currentTime, setCurrentTime] = useState(0);
  const publishTimeRef = useRef<number | null>(null);
  const publishedTimeRef = useRef(0);
  const [duration, setDuration] = useState(book.mediaDuration ?? 0);
  const [rateIndex, setRateIndex] = useState(readSavedRateIndex);
  const rateIndexRef = useRef(rateIndex);
  rateIndexRef.current = rateIndex;
  const [activeCueIndex, setActiveCueIndex] = useState<number | null>(null);
  const [chapterIndex, setChapterIndex] = useState(book.progress.chapterIndex);
  // AB loop: first press sets A, second sets B and enables looping; third clears.
  const [abLoop, setAbLoop] = useState<{ start: number; end: number } | null>(null);
  const abPointRef = useRef<number | null>(null);

  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const bgHandleRef = useRef<LocalVideoBackgroundHandle | null>(null);
  /** Incremented whenever a new non-null HTMLMediaElement attaches so native background binding never misses a portal mount. */
  const [mediaElementVersion, setMediaElementVersion] = useState(0);
  /** Removes the listeners of the media element this hook attached last. */
  const mediaCleanupRef = useRef<(() => void) | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const resumedRef = useRef(false);
  const resumeTargetRef = useRef(0);
  /** Playhead already running on the shared desktop element. The saved progress is behind it. */
  const handoffTimeRef = useRef<number | null>(null);
  // Read during render so the YouTube effect, which runs before the resume
  // effect, opens the video at the saved time instead of at 0.
  const savedMediaTime = (book.progress as BookMeta['progress'] & { mediaTime?: number }).mediaTime;
  if (!resumedRef.current && typeof savedMediaTime === 'number' && savedMediaTime > 0) {
    resumeTargetRef.current = savedMediaTime;
  }
  const latestPosition = useRef({ chapterIndex: 0, blockIndex: 0, time: 0 });
  const onChapterChangeRef = useRef(onChapterChange);
  const onProgressRef = useRef(onProgress);
  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;

  useLatest(onChapterChangeRef, onChapterChange);
  useLatest(onProgressRef, onProgress);

  /**
   * Publish the playback clock.
   *
   * The media element fires `timeupdate` about four times a second and the
   * YouTube poll runs at 250 ms, so the raw time is written to a ref on every
   * tick and only pushed into React state every `CLOCK_PUBLISH_MS`, which
   * keeps the reader surface from re-rendering on every media event.
   */
  const publishClock = useCallback((time: number) => {
    currentTimeRef.current = time;
    const now = performance.now();
    const last = publishTimeRef.current;
    if (last !== null && now - last < CLOCK_PUBLISH_MS && Math.abs(time - publishedTimeRef.current) < 1) {
      return;
    }
    publishTimeRef.current = now;
    publishedTimeRef.current = time;
    setCurrentTime(time);
  }, []);

  // Resolve the playable source once per book (Tauri protocol URL, HTTPS stream, or web blob).
  useEffect(() => {
    if (!enabled || youtubeMode) return;
    if (embedMode) {
      setLoadFailed(false);
      setSourceUrl(null);
      return;
    }
    let cancelled = false;
    setLoadFailed(false);
    if (book.mediaStreamUrl && !localVideoMode && !book.mediaAsset && book.mediaStreamUrl.startsWith('https://')) {
      if (objectUrlRef.current && objectUrlRef.current !== retainedMediaUrl()) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      objectUrlRef.current = null;
      setSourceUrl(book.mediaStreamUrl);
      return () => {
        cancelled = true;
      };
    }
    // A downloaded YouTube book is stored as {id}.bin; the ?name= query decides
    // the MIME type, so ask for the real container instead of the ".yt" book name.
    const fileName = localVideoMode ? `${book.id}.mp4` : book.fileName;
    resolveMediaSource(book.id, fileName)
      .then((url) => {
        if (cancelled) {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url);
          return;
        }
        if (objectUrlRef.current && objectUrlRef.current !== url) {
          URL.revokeObjectURL(objectUrlRef.current);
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
  }, [book.id, book.fileName, book.mediaAsset, book.mediaStreamUrl, embedMode, enabled, localVideoMode, retryVersion, youtubeMode]);

  useEffect(() => () => {
    if (objectUrlRef.current && objectUrlRef.current !== retainedMediaUrl()) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    if (unmuteTimerRef.current !== null) {
      window.clearTimeout(unmuteTimerRef.current);
      unmuteTimerRef.current = null;
    }
    mediaCleanupRef.current?.();
    mediaCleanupRef.current = null;
  }, []);

  // YouTube IFrame adapter: mount the player into #plip-yt-host when the surface renders it.
  // Inside Tauri custom schemes (`tauri://localhost` / `http://tauri.localhost`), WebKit/Chromium
  // omits the HTTP Referer header on direct YouTube embeds, causing YouTube Error 153 ("Video player
  // configuration error"). Hosting the iframe through `https://plip.ycheung.cn/yt-embed` provides
  // a valid HTTPS Referer while preserving full playback control via postMessage.
  useEffect(() => {
    if (!enabled || !youtubeMode || !book.youtubeVideoId) return;
    let cancelled = false;
    let player: YouTubePlayer | null = null;
    let pollTimer = 0;
    let retryTimer = 0;
    let bridgeCleanup: (() => void) | null = null;

    const applySnapshot = (state: number, time: number, total: number) => {
      if (cancelled) return;
      if (state === 1 || state === 3) {
        claimGlobalPlayback({
          id: 'video-playback',
          stop: stopForCoordinatorRef.current,
        });
      } else if (state === 0 || state === 2) {
        releaseGlobalPlayback('video-playback', stopForCoordinatorRef.current);
      }
      setPlaying(state === 1);
      const loop = abLoopRef.current;
      if (loop && time >= loop.end) {
        player?.seekTo?.(loop.start, true);
        return;
      }
      publishClock(time);
      latestPosition.current = { ...latestPosition.current, time };
      const located = findCueAt(chaptersRef.current, time);
      setActiveCueIndex(located.cueIndex);
      if (located.chapterIndex !== latestPosition.current.chapterIndex) {
        latestPosition.current.chapterIndex = located.chapterIndex;
        setChapterIndex(located.chapterIndex);
        onChapterChangeRef.current?.(located.chapterIndex);
      }
      if (total > 0 && Math.abs(total - durationRef.current) > 0.5) {
        durationRef.current = total;
        setDuration(total);
      }
      if (state === 1) setStarting(false);
    };

    const tick = () => {
      // Mount check via DOM (register no longer tracks the host element here).
      const element = document.getElementById('plip-yt-host');
      if (!element || cancelled) return;
      applySnapshot(
        player?.getPlayerState?.() ?? -1,
        player?.getCurrentTime?.() ?? 0,
        player?.getDuration?.() ?? 0,
      );
    };

    const needsHttpsBridge =
      typeof window !== 'undefined' &&
      (window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost');

    if (needsHttpsBridge) {
      const hostEl = document.getElementById('plip-yt-host');
      if (!hostEl) {
        retryTimer = window.setTimeout(() => setRetryVersion((version) => version + 1), 120);
      } else {
        const bridgeOrigin = 'https://plip.ycheung.cn';
        const bid = `yt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        const startAt = Math.floor(resumeTargetRef.current);
        const iframe = document.createElement('iframe');
        iframe.src = `${bridgeOrigin}/yt-embed?v=${encodeURIComponent(book.youtubeVideoId)}&bid=${encodeURIComponent(bid)}${startAt > 0 ? `&start=${startAt}` : ''}`;
        iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
        iframe.referrerPolicy = 'strict-origin-when-cross-origin';
        iframe.style.width = '100%';
        iframe.style.height = '100%';
        iframe.style.border = '0';
        iframe.style.display = 'block';
        hostEl.replaceChildren(iframe);

        let curState = -1;
        let curTime = resumeTargetRef.current || 0;
        let curDuration = durationRef.current || 0;
        const stateListeners = new Set<() => void>();
        const postCmd = (cmd: string, value?: number) => {
          try {
            iframe.contentWindow?.postMessage({ type: 'plip-yt-cmd', id: bid, cmd, value }, bridgeOrigin);
          } catch { /* iframe not ready */ }
        };
        const bridgePlayer: YouTubePlayer = {
          playVideo: () => postCmd('play'),
          pauseVideo: () => postCmd('pause'),
          seekTo: (seconds: number) => {
            curTime = seconds;
            postCmd('seek', seconds);
          },
          setPlaybackRate: (rate: number) => postCmd('rate', rate),
          mute: () => postCmd('mute'),
          unMute: () => postCmd('unmute'),
          getCurrentTime: () => curTime,
          getDuration: () => curDuration,
          getPlayerState: () => curState,
          addEventListener: (event: string, listener: () => void) => {
            if (event === 'onStateChange') stateListeners.add(listener);
          },
          removeEventListener: (event: string, listener: () => void) => {
            if (event === 'onStateChange') stateListeners.delete(listener);
          },
          destroy: () => {
            stateListeners.clear();
            iframe.remove();
          },
        };
        player = bridgePlayer;

        const onMessage = (event: MessageEvent) => {
          if (cancelled || event.origin !== bridgeOrigin) return;
          const data = event.data as {
            type?: string;
            id?: string;
            event?: string;
            state?: number;
            time?: number;
            duration?: number;
            code?: number;
          } | null;
          if (!data || data.type !== 'plip-yt-evt' || data.id !== bid) return;
          if (typeof data.state === 'number') curState = data.state;
          if (typeof data.time === 'number') curTime = data.time;
          if (typeof data.duration === 'number' && data.duration > 0) curDuration = data.duration;

          if (data.event === 'ready') {
            ytPlayerInstanceRef.current = bridgePlayer;
            setLoadFailed(false);
            if (resumeTargetRef.current > 1) {
              bridgePlayer.seekTo?.(resumeTargetRef.current, true);
            }
            bridgePlayer.setPlaybackRate?.(RATES[rateIndexRef.current] ?? 1);
            applySnapshot(curState, curTime, curDuration);
            if (wantsPlayRef.current) playNowRef.current();
          } else if (data.event === 'state') {
            for (const listener of Array.from(stateListeners)) {
              try { listener(); } catch { /* ignore */ }
            }
            applySnapshot(curState, curTime, curDuration);
          } else if (data.event === 'tick') {
            applySnapshot(curState, curTime, curDuration);
          } else if (data.event === 'error') {
            console.error('YouTube bridge player error', data.code);
            setFailureKind(data.code === 101 || data.code === 150 ? 'embed-blocked' : 'load');
            setLoadFailed(true);
          }
        };
        window.addEventListener('message', onMessage);
        bridgeCleanup = () => {
          window.removeEventListener('message', onMessage);
          iframe.remove();
        };
      }
    } else {
      youTubeApi()
        .then((YT) => {
          if (cancelled) return;
          if (!document.getElementById('plip-yt-host')) {
            // Surface not mounted yet — retry after a frame instead of failing silently.
            retryTimer = window.setTimeout(() => setRetryVersion((version) => version + 1), 120);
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
              ...(resumeTargetRef.current > 1 ? { start: Math.floor(resumeTargetRef.current) } : {}),
            },
            events: {
              onReady: () => {
                ytPlayerInstanceRef.current = player;
                player?.setPlaybackRate?.(RATES[rateIndexRef.current] ?? 1);
                // Turn off any auto-selected caption track (cc_load_policy alone
                // does not suppress captions remembered from the YouTube account).
                try {
                  player?.setOptions?.('captions', 'track', {});
                } catch { /* older players ignore this */ }
                pollTimer = window.setInterval(tick, 250);
                if (wantsPlayRef.current) playNowRef.current();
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
    }
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(pollTimer);
      bridgeCleanup?.();
      try { player?.destroy?.(); } catch { /* player already gone */ }
      ytPlayerInstanceRef.current = null;
    };
    // chapters is read through chaptersRef so the poll closure sees the latest value.
  }, [book.youtubeVideoId, enabled, youtubeMode, retryVersion]);

  // Restore the last playback position from reading progress.
  useEffect(() => {
    if (!enabled || resumedRef.current) return;
    const handed = handoffTimeRef.current;
    if (handed != null && handed > 0) {
      handoffTimeRef.current = null;
      resumeTargetRef.current = handed;
      publishClock(handed);
      latestPosition.current = { ...latestPosition.current, time: handed };
      const located = findCueAt(chaptersRef.current, handed);
      latestPosition.current.chapterIndex = located.chapterIndex;
      setChapterIndex(located.chapterIndex);
      setActiveCueIndex(located.cueIndex);
      resumedRef.current = true;
      return;
    }
    const time = (book.progress as BookMeta['progress'] & { mediaTime?: number }).mediaTime;
    if (typeof time === 'number' && time > 0) {
      resumeTargetRef.current = time;
      publishClock(time);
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
    if (youtubeMode || embedMode) {
      // Embedded players do not expose an HTMLMediaElement.
      return;
    }
    const prevElement = mediaRef.current;
    mediaRef.current = element;
    if (!element) return;
    if (element !== prevElement) setMediaElementVersion((v) => v + 1);
    const desiredRate = RATES[rateIndexRef.current]!;
    element.defaultPlaybackRate = desiredRate;
    element.playbackRate = desiredRate;
    // Resume the saved position once metadata (duration) is available.
    const onLoaded = () => {
      const rate = RATES[rateIndexRef.current]!;
      element.defaultPlaybackRate = rate;
      if (Math.abs(element.playbackRate - rate) > 0.01) element.playbackRate = rate;
      if (element.duration && Number.isFinite(element.duration) && Math.abs(element.duration - durationRef.current) > 0.5) {
        durationRef.current = element.duration;
        setDuration(element.duration);
      }
      if (resumedRef.current && resumeTargetRef.current > 0 && resumeTargetRef.current < element.duration) {
        const target = resumeTargetRef.current;
        resumeTargetRef.current = 0;
        element.currentTime = target;
        publishClock(target);
        latestPosition.current = { ...latestPosition.current, time: target };
        if (bgHandleRef.current?.isNativeAudioMaster() && !playingRef.current) {
          bgHandleRef.current.seek(target);
        }
      }
    };
    if (element.readyState >= 1) {
      onLoaded();
    } else {
      element.addEventListener('loadedmetadata', onLoaded, { once: true });
    }
    const onTime = () => {
      if (bgHandleRef.current?.isNativeAudioMaster()) return;
      let time = element.currentTime;
      const loop = abLoopRef.current;
      if (loop && time >= loop.end) {
        element.currentTime = loop.start;
        time = loop.start;
      }
      publishClock(time);
      const prevChapterIndex = latestPosition.current.chapterIndex;
      const located = findCueAt(chaptersRef.current, time);
      latestPosition.current = {
        chapterIndex: located.chapterIndex,
        blockIndex: located.cueIndex !== null && located.cueIndex >= 0 ? located.cueIndex : latestPosition.current.blockIndex,
        time,
      };
      setActiveCueIndex(located.cueIndex);
      if (located.chapterIndex !== prevChapterIndex) {
        setChapterIndex(located.chapterIndex);
        onChapterChangeRef.current?.(located.chapterIndex);
      }
      if (element.duration && Number.isFinite(element.duration) && Math.abs(element.duration - durationRef.current) > 0.5) {
        durationRef.current = element.duration;
        setDuration(element.duration);
      }
    };
    const onPlayState = () => {
      if (bgHandleRef.current?.isNativeAudioMaster()) return;
      const active = !element.paused;
      setPlaying(active);
      setStarting(false);
      if (active) {
        wantsPlayRef.current = true;
        claimGlobalPlayback({
          id: 'video-playback',
          keepElement: element,
          stop: stopForCoordinatorRef.current,
        });
      } else if (!isVideoPlaybackHeld()) {
        wantsPlayRef.current = false;
        releaseGlobalPlayback('video-playback', stopForCoordinatorRef.current);
        saveProgressRef.current();
      }
    };
    const onEnded = () => {
      if (bgHandleRef.current?.isNativeAudioMaster()) return;
      setPlaying(false);
      setStarting(false);
      saveProgressRef.current();
    };
    const onError = () => {
      // Ignore synthetic errors from empty src during teardown.
      if (!(element.currentSrc || element.getAttribute('src'))) return;
      setPlaying(false);
      setStarting(false);
      setFailureKind('load');
      setLoadFailed(true);
    };
    const onReady = () => {
      setLoadFailed(false);
    };
    element.addEventListener('timeupdate', onTime);
    element.addEventListener('play', onPlayState);
    element.addEventListener('pause', onPlayState);
    element.addEventListener('ended', onEnded);
    element.addEventListener('error', onError);
    element.addEventListener('loadeddata', onReady);
    element.addEventListener('canplay', onReady);
    mediaCleanupRef.current = () => {
      element.removeEventListener('loadedmetadata', onLoaded);
      element.removeEventListener('timeupdate', onTime);
      element.removeEventListener('play', onPlayState);
      element.removeEventListener('pause', onPlayState);
      element.removeEventListener('ended', onEnded);
      element.removeEventListener('error', onError);
      element.removeEventListener('loadeddata', onReady);
      element.removeEventListener('canplay', onReady);
    };
  }, [embedMode, youtubeMode]);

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

  const stopForCoordinatorRef = useRef<() => void>(() => {});
  const play = useCallback(() => {
    wantsPlayRef.current = true;
    setStarting(true);
    claimGlobalPlayback({
      id: 'video-playback',
      keepElement: youtubeMode ? null : mediaRef.current,
      stop: stopForCoordinatorRef.current,
    });
    if (youtubeMode) {
      const playerInstance = ytPlayerInstanceRef.current;
      // The click landed before the iframe player existed. Keep the request
      // and start the moment `ready` arrives instead of dropping it.
      if (!playerInstance) return;
      // WKWebView autoplay policy: programmatic playVideo() without a recent
      // user gesture is silently ignored (state stays paused). Muting first
      // lifts the restriction; once playback really starts we restore sound.
      // State 3 is already buffering this play — calling play again restarts it.
      try {
        const state = playerInstance.getPlayerState?.();
        if (state === 1) {
          setStarting(false);
          return;
        }
        if (state === 3) return;
        playerInstance.mute?.();
        playerInstance.playVideo?.();
        const restore = () => {
          playerInstance.removeEventListener?.('onStateChange', restore);
          if (playerInstance.getPlayerState?.() === 1) playerInstance.unMute?.();
        };
        playerInstance.addEventListener?.('onStateChange', restore);
        if (unmuteTimerRef.current !== null) window.clearTimeout(unmuteTimerRef.current);
        unmuteTimerRef.current = window.setTimeout(() => {
          unmuteTimerRef.current = null;
          if (ytPlayerInstanceRef.current !== playerInstance) return;
          playerInstance.removeEventListener?.('onStateChange', restore);
          if (playerInstance.getPlayerState?.() === 1) playerInstance.unMute?.();
        }, 1500);
      } catch { /* player not ready yet */ }
      return;
    }
    const element = mediaRef.current;
    if (!element) {
      wantsPlayRef.current = false;
      setStarting(false);
      return;
    }
    if (bgHandleRef.current?.isNativeAudioMaster()) {
      bgHandleRef.current.play();
      return;
    }
    void element.play().catch(() => setStarting(false));
  }, [youtubeMode]);
  playNowRef.current = play;

  const pause = useCallback(() => {
    wantsPlayRef.current = false;
    setStarting(false);
    releaseGlobalPlayback('video-playback', stopForCoordinatorRef.current);
    cancelVideoPlaybackHold();
    if (youtubeMode) return void ytPlayerInstanceRef.current?.pauseVideo?.();
    if (bgHandleRef.current?.isNativeAudioMaster()) {
      setPlaying(false);
      bgHandleRef.current.pause();
      saveProgressRef.current();
      return;
    }
    mediaRef.current?.pause();
  }, [youtubeMode]);

  useEffect(() => {
    stopForCoordinatorRef.current = () => pauseRef.current();
  }, []);

  useEffect(() => () => {
    releaseGlobalPlayback('video-playback', stopForCoordinatorRef.current);
  }, []);

  const toggle = useCallback(() => {
    if (youtubeMode) {
      const playerInstance = ytPlayerInstanceRef.current;
      const state = playerInstance?.getPlayerState?.();
      // 1 playing, 3 buffering. A second press while it is still buffering
      // cancels, instead of restarting the load.
      if (state === 1 || state === 3 || (!playerInstance && wantsPlayRef.current)) pause();
      else play();
      return;
    }
    const element = mediaRef.current;
    if (!element) return;
    if (bgHandleRef.current?.isNativeAudioMaster()) {
      if (playingRef.current) pause();
      else play();
      return;
    }
    if (element.paused) play();
    else pause();
  }, [pause, play, youtubeMode]);

  const seek = useCallback((seconds: number) => {
    if (youtubeMode) {
      const target = Math.max(0, seconds);
      ytPlayerInstanceRef.current?.seekTo?.(target, true);
      publishClock(target);
      latestPosition.current = { ...latestPosition.current, time: target };
      const located = findCueAt(chapters, target);
      setActiveCueIndex(located.cueIndex);
      if (located.chapterIndex !== latestPosition.current.chapterIndex) {
        latestPosition.current.chapterIndex = located.chapterIndex;
        setChapterIndex(located.chapterIndex);
        onChapterChangeRef.current?.(located.chapterIndex);
      }
      return;
    }
    const element = mediaRef.current;
    if (!element) return;
    const limit = element.duration || durationRef.current;
    const target = limit > 0 ? Math.max(0, Math.min(limit, seconds)) : Math.max(0, seconds);
    if (bgHandleRef.current?.isNativeAudioMaster()) {
      bgHandleRef.current.seek(target);
    } else {
      element.currentTime = target;
    }
    publishClock(target);
    latestPosition.current = { ...latestPosition.current, time: target };
    const located = findCueAt(chapters, target);
    setActiveCueIndex(located.cueIndex);
    if (located.chapterIndex !== latestPosition.current.chapterIndex) {
      latestPosition.current.chapterIndex = located.chapterIndex;
      setChapterIndex(located.chapterIndex);
      onChapterChangeRef.current?.(located.chapterIndex);
    }
  }, [chapters, youtubeMode]);

  const seekToCue = useCallback((chapter: number, blockIndex: number, autoPlay = true) => {
    const cue = chapters[chapter]?.cues.find((entry) => entry.blockIndex === blockIndex);
    if (!cue) return;
    seek(cue.cueStart + 0.01);
    if (autoPlay) play();
  }, [chapters, play, seek]);

  const skip = useCallback((delta: number) => {
    seek(latestPosition.current.time + delta);
  }, [seek]);

  // Desktop playback is one element the reader borrows. Leaving the page parks
  // that element, still playing, instead of letting React delete it.
  const desktopBookRef = useRef(book);
  desktopBookRef.current = book;
  const registerRef = useRef(register);
  registerRef.current = register;
  useLayoutEffect(() => {
    if (!enabled || youtubeMode || embedMode || canBackgroundLocalVideo() || !sourceUrl) return;
    const slot = document.getElementById('plip-video-slot');
    if (!slot) return;
    const { video, handoffTime, wasPlaying } = placeReadingVideo(slot, sourceUrl, book.id);
    if (handoffTime != null) handoffTimeRef.current = handoffTime;
    const liveSrc = video.currentSrc || video.src;
    if (objectUrlRef.current && liveSrc && objectUrlRef.current !== liveSrc) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = liveSrc.startsWith('blob:') ? liveSrc : null;
    }
    registerRef.current(video);
    let started = (!video.paused && !video.ended) || wasPlaying;
    if (wasPlaying) wantsPlayRef.current = true;
    const nowPlaying = () => {
      const meta = desktopBookRef.current;
      syncReadingNowPlaying(video, {
        bookId: meta.id,
        title: meta.title,
        author: meta.author,
        subtitle: chaptersRef.current[latestPosition.current.chapterIndex]?.title ?? '',
        coverDataUrl: meta.coverDataUrl,
        privateBook: Boolean(meta.isPrivate),
      }, RATES[rateIndexRef.current] ?? video.playbackRate);
    };
    nowPlaying();
    let lastNowPlaying = 0;
    const onPlay = () => { started = true; nowPlaying(); };
    const onSession = () => { nowPlaying(); };
    const onTime = () => {
      const now = performance.now();
      if (now - lastNowPlaying < 1000) return;
      lastNowPlaying = now;
      nowPlaying();
    };
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onSession);
    video.addEventListener('seeked', onSession);
    video.addEventListener('loadeddata', onSession);
    video.addEventListener('timeupdate', onTime);
    // Already playing when the page reclaims it. `play` will not fire again,
    // so the reader would otherwise show a paused button over a moving picture.
    if (!video.paused) video.dispatchEvent(new Event('play'));
    return () => {
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onSession);
      video.removeEventListener('seeked', onSession);
      video.removeEventListener('loadeddata', onSession);
      video.removeEventListener('timeupdate', onTime);
      const meta = desktopBookRef.current;
      if (Number.isFinite(video.currentTime)) {
        latestPosition.current = { ...latestPosition.current, time: video.currentTime };
      }
      saveProgressRef.current();
      registerRef.current(null);
      parkReadingVideo(video, {
        keep: (started || wantsPlayRef.current) && !video.ended,
        bookId: meta.id,
        title: meta.title,
        author: meta.author,
        subtitle: chaptersRef.current[latestPosition.current.chapterIndex]?.title ?? '',
        coverDataUrl: meta.coverDataUrl,
        privateBook: Boolean(meta.isPrivate),
        rate: RATES[rateIndexRef.current] ?? 1,
        duration: durationRef.current || (Number.isFinite(video.duration) ? video.duration : 0),
        playing: !video.paused || wantsPlayRef.current,
      });
    };
  }, [book.id, embedMode, enabled, sourceUrl, youtubeMode]);

  // The WebView is suspended in the background, so a playing local file is
  // handed to the native player (lock screen and Dynamic Island) before that
  // happens. The element is registered by the child during this render, which
  // is why the binding waits until the source URL exists.
  const setRate = useCallback((rate: number) => {
    const next = Math.max(0, RATES.indexOf(rate) >= 0 ? RATES.indexOf(rate) : 1);
    const applied = RATES[next]!;
    setRateIndex(next);
    rateIndexRef.current = next;
    writeSavedRate(applied);
    if (youtubeMode) ytPlayerInstanceRef.current?.setPlaybackRate?.(applied);
    else if (bgHandleRef.current?.isNativeAudioMaster()) {
      bgHandleRef.current.setRate(applied);
    } else if (mediaRef.current) {
      mediaRef.current.defaultPlaybackRate = applied;
      mediaRef.current.playbackRate = applied;
    }
  }, [youtubeMode]);

  const seekRef = useRef(seek);
  const playRef = useRef(play);
  const pauseRef = useRef(pause);
  const setRateRef = useRef(setRate);
  seekRef.current = seek;
  playRef.current = play;
  pauseRef.current = pause;
  setRateRef.current = setRate;
  useLayoutEffect(() => {
    if (!enabled || youtubeMode || embedMode || !canBackgroundLocalVideo()) return;
    const element = mediaRef.current;
    if (!element) return;
    const handle = bindLocalVideoBackground({
      element,
      meta: () => {
        const meta = desktopBookRef.current;
        return {
          bookId: meta.id,
          title: meta.title || '',
          author: meta.author || '',
          subtitle: chaptersRef.current[latestPosition.current.chapterIndex]?.title ?? '',
          coverDataUrl: meta.coverDataUrl,
          privateBook: Boolean(meta.isPrivate),
        };
      },
      rate: () => RATES[rateIndexRef.current] ?? 1,
      duration: () => (Number.isFinite(durationRef.current) && durationRef.current > 0 ? durationRef.current : 0),
      initialPosition: () => (resumeTargetRef.current > 0 ? resumeTargetRef.current : latestPosition.current.time),
      onHandoff: (snap) => {
        if (Number.isFinite(snap.time) && snap.time >= 0) {
          resumeTargetRef.current = snap.time;
          seekRef.current(snap.time);
        }
        if (snap.rate > 0) setRateRef.current(snap.rate);
        if (snap.playing) playRef.current();
        else pauseRef.current();
        saveProgressRef.current();
      },
      onNativeSync: (snap) => {
        const active = Boolean(snap.active && snap.playing && !snap.ended);
        if (active) {
          claimGlobalPlayback({
            id: 'video-playback',
            keepElement: mediaRef.current,
            stop: stopForCoordinatorRef.current,
          });
        } else {
          releaseGlobalPlayback('video-playback', stopForCoordinatorRef.current);
        }
        setPlaying(active);
        setStarting(false);
        wantsPlayRef.current = active;
        if (snap.duration && Number.isFinite(snap.duration) && snap.duration > 0 && Math.abs(snap.duration - durationRef.current) > 0.5) {
          durationRef.current = snap.duration;
          setDuration(snap.duration);
        }
        if (Number.isFinite(snap.time) && snap.time >= 0) {
          const loop = abLoopRef.current;
          if (active && loop && snap.time >= loop.end) {
            seekRef.current(loop.start);
            return;
          }
          publishClock(snap.time);
          latestPosition.current = { ...latestPosition.current, time: snap.time };
          const located = findCueAt(chaptersRef.current, snap.time);
          setActiveCueIndex(located.cueIndex);
          if (located.chapterIndex !== latestPosition.current.chapterIndex) {
            latestPosition.current.chapterIndex = located.chapterIndex;
            setChapterIndex(located.chapterIndex);
            onChapterChangeRef.current?.(located.chapterIndex);
          }
        }
        if (!active || snap.ended) saveProgressRef.current();
      },
    });
    bgHandleRef.current = handle;
    return () => {
      if (bgHandleRef.current === handle) bgHandleRef.current = null;
      if (!handle.isNativeAudioMaster() && Number.isFinite(element.currentTime)) {
        latestPosition.current = { ...latestPosition.current, time: element.currentTime };
      }
      saveProgressRef.current();
      handle.unbind();
    };
  }, [book.id, embedMode, enabled, mediaElementVersion, publishClock, sourceUrl, youtubeMode]);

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
    setLoadFailed(false);
    setRetryVersion((version) => version + 1);
    if (!youtubeMode && !embedMode) {
      const element = mediaRef.current;
      if (element && (element.currentSrc || element.getAttribute('src'))) {
        element.load();
      }
    }
  }, [embedMode, youtubeMode]);

  // Jump to a chapter/block destination opened from the shelf or search.
  const destinationRef = useRef<ReaderDestination | null>(null);
  destinationRef.current = destination;
  const latestDestination = useRef<ReaderDestination | null>(null);
  useEffect(() => {
    if (!enabled || destinationRef.current === latestDestination.current) return;
    latestDestination.current = destination;
    const blockIndex = destination?.blockIndex;
    if (destination?.chapterIndex !== undefined && blockIndex !== undefined) {
      const cue = chapters[destination.chapterIndex]?.cues.find((entry) => entry.blockIndex === blockIndex);
      if (cue) seek(cue.cueStart + 0.01);
    }
  }, [chapters, destination, enabled, seek]);

  const getPosition = useCallback(() => latestPosition.current, []);

  const controller = useMemo<MediaPlaybackController | null>(() => {
    if (!enabled) return null;
    return {
      chapters,
      chapterIndex,
      activeCueIndex,
      currentTime,
      duration: duration || book.mediaDuration || 0,
      playing,
      starting: starting && !playing,
      rate: RATES[rateIndex]!,
      sourceUrl,
      // Undefined once the video is downloaded: the surface then plays the local
      // file and must not mount the YouTube host alongside it.
      youtubeVideoId: youtubeMode ? book.youtubeVideoId : undefined,
      mediaEmbedUrl,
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
      getPosition,
    };
  }, [
    abLoop, activeCueIndex, book.mediaDuration, book.youtubeRestricted, book.youtubeVideoId,
    chapterIndex, chapters, clearAbLoop, currentTime, duration, enabled, failureKind, starting,
    getPosition, loadFailed, mediaEmbedUrl, pause, play, playing, rateIndex, register, retry, seek,
    seekToCue, setRate, skip, sourceUrl, toggle, toggleAbPoint, youtubeMode,
  ]);

  return controller;
}

function useLatest<T>(ref: { current: T }, value: T) {
  ref.current = value;
}
