import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { translate } from '../../lib/i18n';
import type { VideoPlaybackActionBridge } from '../../lib/media/videoPlaybackActions';
import { youtubePlaybackActions } from '../../lib/media/youtube/videoPlaybackActions';
import { isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import { canBackgroundLocalVideo, clearStrayReadingVideos, subscribeDesktopReaderParked } from '../../lib/media/videoBackground';
import {
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  desktopTextResultIsLocal,
  getDesktopComputeJobForBook,
  useCloudDriveConnected,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import { useHasOnlineDesktop, useLiveJobProgress } from '../../lib/media/deviceEventBus';
import { formatDuration } from '../../lib/native/mediaArchive';
import type { MediaPlaybackController } from '../../hooks/useMediaPlayback';
import type { BookMetaUpdate } from '../../types/book';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../../lib/media/mediaSourceIdentity';
import { VideoTranscriptList } from './VideoTranscriptList';
import { DEFAULT_VIDEO_RATIO, type ResizeCorner } from './videoFloatGeometry';
import { useVideoFloatWindow } from './hooks/useVideoFloatWindow';
import { useVideoDownloadFlow } from './hooks/useVideoDownloadFlow';

export interface VideoReadingSurfaceProps {
  controller: MediaPlaybackController;
  bookTitle: string;
  onToggleControls: () => void;
  /** Whether the top toolbar is shown (ebook showHud parity); blank-tap toggles it. */
  controlsVisible?: boolean;
  /** Collapse the PiP window (its toggle lives in the reading-page top bar). */
  collapsed?: boolean;
  /** @deprecated The window has no title strip any more; collapse is driven by `collapsed`. */
  onSetCollapsed?: (collapsed: boolean) => void;
  /** Called when video playback starts, so audiobook narration can be paused. */
  onPlaybackStart?: () => void;
  /** Parent-driven toolbar actions (rendered in the reading-page top bar). */
  onPickSubtitleFile?: () => void;
  addingSubtitle?: boolean;
  subtitleError?: string;
  /** Parse a user-picked subtitle file and persist it as the book's transcript. */
  onAddSubtitleFile?: (file: File) => Promise<void>;
  /** Render one cue as a reader block (same pipeline as ebook paragraphs:
   * annotations, selection, TTS highlight, search highlights). */
  renderCue?: (chapterIndex: number, blockIndex: number, text: string, isFlashing: boolean, blockIndices?: number[]) => ReactNode;
  /** Root for reader selection extraction / AI context: attach the transcript
   * container so the ebook selection pipeline sees cue blocks. */
  contentRef?: React.RefObject<HTMLDivElement | null>;
  /** Fires on mouseup inside the transcript so selection popovers open immediately. */
  onContentMouseUp?: () => void;
  /** Reader font-size setting — cue text follows the ebook typography controls. */
  fontSize: number;
  /** Reader font family + line height for full typography parity with ebooks. */
  fontClass?: string;
  lineHeight?: number;
  /** macOS overlay titlebar: the toolbar must clear the traffic-light zone. */
  macOverlayTitlebar?: boolean;
  /** The cue currently narrated by AI 听书 — its inline <mark> is the highlight,
   * so the row background is suppressed to avoid double-layer highlight. */
  ttsActiveCue?: { chapterIndex: number; blockIndex: number } | null;
  /** Audiobook narration state — video pauses when narration starts. */
  audioNarrationPlaying?: boolean;
  /** Owning book id — used to route download progress events. */
  bookId?: string;
  /** Owning `.plipx` media plugin id, when imported from an external media plugin. */
  mediaPluginId?: string;
  /** Original source HTTPS URL, used for source-agnostic external links. */
  sourceUrl?: string;
  /** The download finished: persist the local-playback flag on the book. */
  onDownloaded?: () => void;
  /** Persist a flag on the book (e.g. that its video needs a local copy). */
  onUpdateBook?: (bookId: string, update: BookMetaUpdate) => void;
  /** Bumped when the reader jumps to a search hit so playback auto-follow pauses. */
  searchJumpTick?: number;
  /** Pluggable remote-media auth / download / desktop delegation bridge. */
  mediaActions?: VideoPlaybackActionBridge;
}

const RATES = [0.75, 1, 1.25, 1.5, 2, 2.5];

/*
 * Design notes — video reading surface follows the reader's own design language:
 * - The video is the READING SURFACE, not a media-player widget: it fills the stage
 *   like a book page and the transcript below behaves like body text.
 * - Controls are a bottom HUD: they overlay the video, appear on tap/hover, and hide
 *   during playback so the frame stays clean (same behavior as comic strip controls).
 * - The transcript is primary content: a borderless list with a single accent highlight,
 *   clickable to seek, searchable; active line stays centered like narration follow.
 */

const hudButton =
  'plip-video-hud-button inline-flex items-center justify-center rounded-md leading-none text-white/80 transition enabled:cursor-pointer enabled:hover:bg-white/15 disabled:opacity-40';
const hudAccent =
  'plip-video-hud-button plip-video-hud-play inline-flex items-center justify-center rounded-full bg-white text-black transition cursor-pointer hover:bg-white/85';
/**
 * Picture-in-picture arrows: a big frame with a small frame tucked into one
 * corner. `corner="br"` reads as "shrink into the corner"; `corner="bl"` as
 * "grow back out of it" — the same glyph, mirrored, so the two states of the
 * mini bar are visually a pair.
 */
function PipGlyph({ corner }: { corner: 'br' | 'bl' }) {
  const small = corner === 'br' ? { x: 12, y: 12 } : { x: 3, y: 12 };
  return (
    <svg viewBox="0 0 24 24" className="plip-video-hud-icon" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.75" y="4.75" width="18.5" height="14.5" rx="2.5" />
      <rect x={small.x} y={small.y} width="8.25" height="8.25" rx="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ProgressBar({
  currentTime, duration, abLoop, onSeek, onScrubChange,
}: {
  currentTime: number;
  duration: number;
  abLoop: { start: number; end: number } | null;
  onSeek: (seconds: number) => void;
  onScrubChange?: (seconds: number | null) => void;
}) {
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const pendingValueRef = useRef<number | null>(null);
  const shownTime = scrubTime ?? currentTime;
  const ratio = duration > 0 ? Math.min(100, (shownTime / duration) * 100) : 0;
  const abStart = abLoop && duration > 0 ? (abLoop.start / duration) * 100 : null;
  const abEnd = abLoop && duration > 0 ? (abLoop.end / duration) * 100 : null;
  const finishScrub = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const target = pendingValueRef.current;
    pendingValueRef.current = null;
    setScrubTime(null);
    onScrubChange?.(null);
    if (target !== null) onSeek(target);
  };
  return (
    <div className="group relative flex h-5 w-full items-center">
      <div className="pointer-events-none absolute inset-x-0 h-0.5 overflow-hidden rounded-full bg-white/25 transition-[height] group-hover:h-1">
        <div className="h-full rounded-full bg-white/85" style={{ width: `${ratio}%` }} />
        {abStart !== null && abEnd !== null && (
          <div
            className="absolute top-0 h-full bg-[var(--plip-accent)]"
            style={{ left: `${abStart}%`, width: `${Math.max(0.5, abEnd - abStart)}%` }}
          />
        )}
      </div>
      {/* Small thumb that scales on hover — no giant blob. */}
      <div
        className={`pointer-events-none absolute h-2 w-2 -translate-x-1/2 rounded-full bg-white shadow transition-transform ${
          scrubTime !== null ? 'scale-125' : 'group-hover:scale-125'
        }`}
        style={{ left: `${ratio}%` }}
      />
      <input
        type="range"
        className="plip-media-range absolute inset-0 z-10 h-full w-full cursor-pointer touch-none"
        min={0}
        max={Math.max(duration, 0.1)}
        step={0.1}
        value={Math.min(shownTime, duration || 0)}
        aria-label={translate('播放进度')}
        onPointerDown={(event) => {
          event.stopPropagation();
          draggingRef.current = true;
          pendingValueRef.current = null;
        }}
        onPointerUp={finishScrub}
        onPointerCancel={finishScrub}
        onLostPointerCapture={finishScrub}
        onChange={(event) => {
          const next = Number(event.target.value);
          if (draggingRef.current) {
            pendingValueRef.current = next;
            setScrubTime(next);
            onScrubChange?.(next);
          } else {
            onSeek(next);
          }
        }}
      />
    </div>
  );
}

function PlayGlyph({ playing, starting, className = 'plip-video-hud-icon' }: { playing: boolean; starting: boolean; className?: string }) {
  if (starting && !playing) {
    return (
      <svg viewBox="0 0 24 24" className={`${className} animate-spin`} aria-hidden="true">
        <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="14 36" />
      </svg>
    );
  }
  if (playing) {
    return <svg viewBox="0 0 24 24" className={`${className} fill-current`} aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>;
  }
  return <svg viewBox="0 0 24 24" className={`${className} ml-px fill-current`} aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>;
}

/** Bottom HUD overlaying the video: appears on hover/tap, hides while playing. */
const Hud = memo(function Hud({
  controller, visible, onMinimize, miniMode, onZoomIn, onZoomOut, canZoomIn, canZoomOut, onDownloadLocal,
}: {
  controller: MediaPlaybackController;
  visible: boolean;
  onMinimize?: () => void;
  /** True while the mini play bar is showing, so the button can offer "restore". */
  miniMode?: boolean;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  canZoomIn?: boolean;
  canZoomOut?: boolean;
  onDownloadLocal?: () => void;
}) {
  const [rateMenuOpen, setRateMenuOpen] = useState(false);
  const [scrubPreview, setScrubPreview] = useState<number | null>(null);
  useEffect(() => {
    if (!visible && rateMenuOpen) setRateMenuOpen(false);
  }, [visible, rateMenuOpen]);
  return (
    <div
      className={`plip-video-hud absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/80 via-black/45 to-transparent px-2.5 pb-1.5 pt-7 transition-opacity duration-200 ${
        visible ? 'opacity-100' : 'pointer-events-none opacity-0'
      }`}
    >
      {/* Progress gets its own full-width row; controls below. */}
      <ProgressBar
        currentTime={controller.currentTime}
        duration={controller.duration}
        abLoop={controller.abLoop}
        onSeek={controller.seek}
        onScrubChange={setScrubPreview}
      />
      {/* Play sits on the left with the elapsed time; the speed pill and the
          PiP button sit on the right with the total. All three buttons share
          one size so the row reads as one control group. */}
      <div className="mt-1 flex items-center gap-2">
        <button type="button" className={hudAccent} onClick={controller.toggle} aria-label={controller.playing || controller.starting ? translate('暂停') : translate('播放')}>
          <PlayGlyph playing={controller.playing} starting={controller.starting} />
        </button>
        <span className="plip-video-hud-time shrink-0 tabular-nums text-white/60">
          {formatDuration(scrubPreview ?? controller.currentTime)}
        </span>
        <div className="flex flex-1 items-center justify-end gap-1.5">
          <div className="relative flex shrink-0">
            <button
              type="button"
              onClick={() => setRateMenuOpen((open) => !open)}
              aria-expanded={rateMenuOpen}
              aria-label={`${translate('播放速度')} ${controller.rate}×`}
              className={`${hudButton} font-semibold tabular-nums`}
            >
              {controller.rate}×
            </button>
            {rateMenuOpen && (
              <div className="plip-video-hud-menu absolute bottom-7 right-0 z-30 w-16 overflow-hidden rounded-lg bg-black/85 py-1 backdrop-blur">
                {RATES.map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => { controller.setRate(value); setRateMenuOpen(false); }}
                    className={`block w-full px-2.5 py-1 text-right tabular-nums transition ${
                      value === controller.rate ? 'bg-white/15 font-semibold text-[var(--plip-accent)]' : 'text-white/80 hover:bg-white/10'
                    }`}
                  >
                    {value}×
                  </button>
                ))}
              </div>
            )}
          </div>
          {onZoomOut && (
            <button
              type="button"
              onClick={onZoomOut}
              disabled={!canZoomOut}
              aria-label={translate('缩小视频')}
              title={translate('缩小视频')}
              className={`${hudButton} disabled:opacity-35`}
            >
              <svg viewBox="0 0 24 24" className="plip-video-hud-icon fill-current" aria-hidden="true"><path d="M5 11h14v2H5z" /></svg>
            </button>
          )}
          {onZoomIn && (
            <button
              type="button"
              onClick={onZoomIn}
              disabled={!canZoomIn}
              aria-label={translate('放大视频')}
              title={translate('放大视频')}
              className={`${hudButton} disabled:opacity-35`}
            >
              <svg viewBox="0 0 24 24" className="plip-video-hud-icon fill-current" aria-hidden="true"><path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z" /></svg>
            </button>
          )}
          {onDownloadLocal && (
            <button
              type="button"
              onClick={onDownloadLocal}
              aria-label={translate('下载到本地播放')}
              title={translate('下载到本地播放')}
              className={hudButton}
            >
              <svg viewBox="0 0 24 24" className="plip-video-hud-icon fill-current" aria-hidden="true">
                <path d="M12 3a1 1 0 0 1 1 1v9.59l2.3-2.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.42L11 13.59V4a1 1 0 0 1 1-1zm-7 15a1 1 0 0 1 1 1v1h12v-1a1 1 0 1 1 2 0v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1z" />
              </svg>
            </button>
          )}
          {onMinimize && (
            <button
              type="button"
              onClick={onMinimize}
              aria-label={miniMode ? translate('显示视频') : translate('收起视频')}
              title={miniMode ? translate('显示视频') : translate('收起视频')}
              className={hudButton}
            >
              <PipGlyph corner={miniMode ? 'bl' : 'br'} />
            </button>
          )}
          <span className="plip-video-hud-time shrink-0 tabular-nums text-white/60">
            {formatDuration(controller.duration)}
          </span>
        </div>
      </div>
    </div>
  );
});

export const VideoReadingSurface = memo(function VideoReadingSurface({
  controller, bookTitle, renderCue, contentRef, onContentMouseUp, fontSize, fontClass, lineHeight, macOverlayTitlebar, onToggleControls, controlsVisible, ttsActiveCue,
  collapsed, onPlaybackStart, audioNarrationPlaying, bookId, mediaPluginId, sourceUrl, onDownloaded, onUpdateBook, onPickSubtitleFile, addingSubtitle, subtitleError,
  searchJumpTick, mediaActions = youtubePlaybackActions,
}: VideoReadingSurfaceProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const hideTimer = useRef(0);
  // HUD shows while paused, on pointer hover, and for a few seconds after any tap.
  const [hudVisible, setHudVisible] = useState(true);
  // Off the reading page the window is the whole player, so its controls stay up.
  const [pageParked, setPageParked] = useState(false);
  useEffect(() => {
    const unsubscribe = subscribeDesktopReaderParked(setPageParked);
    return () => { unsubscribe(); };
  }, []);
  useEffect(() => {
    const slotVideo = document.querySelector('#plip-video-slot video');
    if (slotVideo instanceof HTMLVideoElement) clearStrayReadingVideos(slotVideo);
  }, [controller.sourceUrl]);
  const [, forceRender] = useState(0);
  const miniModeRef = useRef(false);
  // The video's own width ÷ height. The floating window keeps this shape, so
  // resizing scales the picture instead of stretching the player box.
  const [videoRatio, setVideoRatio] = useState(DEFAULT_VIDEO_RATIO);
  // The desktop picture is not a React node, so the ratio is read off the
  // shared element once it has been placed in the slot.
  useEffect(() => {
    const video = slotRef.current?.querySelector('video');
    if (!video) return;
    const apply = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoRatio(video.videoWidth / video.videoHeight);
      }
    };
    apply();
    video.addEventListener('loadedmetadata', apply);
    return () => video.removeEventListener('loadedmetadata', apply);
  }, [controller.sourceUrl]);
  const scheduleHudHide = useCallback((delayMs = 4500) => {
    window.clearTimeout(hideTimer.current);
    if (pageParked) return;
    hideTimer.current = window.setTimeout(() => setHudVisible(false), delayMs);
  }, [pageParked]);

  // Auto-hide the HUD after inactivity (both while playing and paused)
  // so its bottom gradient never stays parked over the video's own subtitles.
  // Off the page the controls are the only way to drive this window, so they stay.
  useEffect(() => {
    setHudVisible(true);
    if (pageParked) {
      window.clearTimeout(hideTimer.current);
      return;
    }
    scheduleHudHide();
    return () => window.clearTimeout(hideTimer.current);
  }, [controller.playing, pageParked, scheduleHudHide]);

  const revealHud = useCallback(() => {
    setHudVisible(true);
    scheduleHudHide();
  }, [scheduleHudHide]);

  const hideHudSoon = useCallback(() => {
    scheduleHudHide(1200);
  }, [scheduleHudHide]);

  const {
    floatRef,
    floatBounds,
    canZoomIn,
    canZoomOut,
    onDragStart,
    onResizeStart,
    onResizeMove,
    onResizeEnd,
    zoomBy,
  } = useVideoFloatWindow({
    videoRatio,
    controller,
    revealHud,
  });

  const {
    downloadPhase,
    setDownloadPhase,
    downloadPercent,
    downloadMessage,
    setDownloadMessage,
    restrictedVideo,
    setRestrictedVideo,
    loginWindowOpen,
    setLoginWindowOpen,
    startDownload,
    openInAppLoginWindow,
    openLoginWindow,
    saveCookiesAndDownload,
  } = useVideoDownloadFlow({
    bookId,
    bookTitle,
    youtubeVideoId: controller.youtubeVideoId,
    embedBlocked: Boolean(controller.embedBlocked),
    restricted: Boolean(controller.restricted),
    mediaActions,
    onDownloaded,
    onUpdateBook,
  });

  const [followResumeTick, setFollowResumeTick] = useState(0);
  const lastPlaybackTimeRef = useRef(controller.currentTime);
  const wasPlaybackActiveRef = useRef(controller.playing);
  // A seek (large jump in playback time) or pressing play from pause means the
  // user wants the transcript to re-center on the active line; keeping this
  // counter here lets TranscriptList stay decoupled from 250ms currentTime ticks.
  useEffect(() => {
    const previous = lastPlaybackTimeRef.current;
    lastPlaybackTimeRef.current = controller.currentTime;
    const justStarted = controller.playing && !wasPlaybackActiveRef.current;
    wasPlaybackActiveRef.current = controller.playing;
    if (justStarted || Math.abs(controller.currentTime - previous) > 3) {
      setFollowResumeTick((tick) => tick + 1);
    }
  }, [controller.currentTime, controller.playing]);

  useEffect(() => {
    if (controller.youtubeVideoId && hostRef.current) {
      controller.register(hostRef.current as unknown as HTMLMediaElement);
    }
  }, [controller.register, controller.youtubeVideoId]);

  const wasVideoPlayingRef = useRef(controller.playing);
  useEffect(() => {
    if (controller.playing && !wasVideoPlayingRef.current) onPlaybackStart?.();
    wasVideoPlayingRef.current = controller.playing;
  }, [controller.playing, onPlaybackStart]);
  useEffect(() => {
    if (audioNarrationPlaying && controller.playing) controller.pause();
  }, [audioNarrationPlaying, controller.pause, controller.playing]);


  const [desktopJob, setDesktopJob] = useState<DesktopComputeJob | null>(null);
  const [desktopResultLocal, setDesktopResultLocal] = useState(false);
  const [desktopJobBusy, setDesktopJobBusy] = useState(false);
  const cloudConnected = useCloudDriveConnected();
  const canDelegateToDesktop = Boolean(cloudConnected && bookId && controller.youtubeVideoId && !canRunDesktopComputeJobs());
  const hasOnlineDesktop = useHasOnlineDesktop();
  const liveProgress = useLiveJobProgress(desktopJob?.id);

  useEffect(() => {
    if (!canDelegateToDesktop || !bookId) {
      setDesktopJob(null);
      return;
    }
    let active = true;
    const refresh = () => {
      void getDesktopComputeJobForBook(bookId)
        .then((job) => { if (active) setDesktopJob(job ?? null); })
        .catch(() => {});
    };
    refresh();
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    window.addEventListener('plip:library-synced', refresh);
    return () => {
      active = false;
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
      window.removeEventListener('plip:library-synced', refresh);
    };
  }, [bookId, canDelegateToDesktop]);

  useEffect(() => {
    if (!desktopJob || desktopJob.status !== 'done') {
      setDesktopResultLocal(false);
      return;
    }
    let active = true;
    void desktopTextResultIsLocal(desktopJob)
      .then((ready) => { if (active) setDesktopResultLocal(ready); })
      .catch(() => { if (active) setDesktopResultLocal(false); });
    return () => { active = false; };
  }, [desktopJob]);

  const queueDesktopTranscript = useCallback(async () => {
    if (!cloudConnected || !bookId || !controller.youtubeVideoId || desktopJobBusy) return;
    setDesktopJobBusy(true);
    try {
      const job = await mediaActions.delegateTranscriptToDesktop({
        bookId,
        bookTitle,
        mediaId: controller.youtubeVideoId,
      });
      setDesktopJob(job);
    } finally {
      setDesktopJobBusy(false);
    }
  }, [bookId, bookTitle, cloudConnected, controller.youtubeVideoId, desktopJobBusy, mediaActions]);

  const triggerCloudSync = useCallback(() => {
    window.dispatchEvent(new Event('plip:request-cloud-sync'));
  }, []);

  const desktopJobSlot = useMemo(() => (canDelegateToDesktop ? (
    <div className="space-y-2 border-t border-[var(--plip-border)] pt-2.5 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-[var(--plip-ink)]">
          {translate('由桌面端生成字幕')}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[10.5px] text-[var(--plip-ink-soft)]">
          <span
            className={`size-1.5 rounded-full ${hasOnlineDesktop ? 'bg-emerald-500' : 'bg-[var(--plip-ink-muted)]/50'}`}
            aria-hidden="true"
          />
          {hasOnlineDesktop ? translate('桌面端在线') : translate('桌面端离线')}
        </span>
      </div>
      {desktopJob?.status === 'pending' ? (
        <>
          <p className="leading-relaxed text-[var(--plip-ink-soft)]">
            {hasOnlineDesktop
              ? translate('已交给桌面端，等待开始…')
              : translate('已交给桌面端。打开桌面端 Plip 后会自动识别并传回字幕。')}
          </p>
          <button
            type="button"
            onClick={triggerCloudSync}
            className="inline-flex min-h-8 w-full cursor-pointer items-center justify-center rounded-lg bg-[var(--plip-accent-soft)] px-2.5 font-medium text-[var(--plip-accent)] hover:opacity-85"
          >
            {translate('刷新')}
          </button>
        </>
      ) : desktopJob?.status === 'running' || liveProgress ? (
        <>
          <p className="leading-relaxed text-[var(--plip-ink-soft)]">
            {liveProgress?.message || translate('桌面端正在识别语音并生成字幕…')}
          </p>
          {liveProgress && (
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
              <div
                className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                style={{ width: `${Math.max(5, Math.round(liveProgress.progress * 100))}%` }}
              />
            </div>
          )}
          <button
            type="button"
            onClick={triggerCloudSync}
            className="inline-flex min-h-8 w-full cursor-pointer items-center justify-center rounded-lg bg-[var(--plip-accent-soft)] px-2.5 font-medium text-[var(--plip-accent)] hover:opacity-85"
          >
            {translate('刷新')}
          </button>
        </>
      ) : desktopJob?.status === 'done' ? (
        <>
          <p className="leading-relaxed text-[var(--plip-ink-soft)]">
            {desktopResultLocal
              ? translate('已完成（{count} 句字幕）', { count: desktopJob.cueCount ?? 0 })
              : translate('桌面端已完成，正在同步到本机')}
          </p>
          <button
            type="button"
            onClick={triggerCloudSync}
            className="inline-flex min-h-8 w-full cursor-pointer items-center justify-center rounded-lg bg-[var(--plip-accent-soft)] px-2.5 font-medium text-[var(--plip-accent)] hover:opacity-85"
          >
            {translate('刷新')}
          </button>
        </>
      ) : (
        <>
          <p className="leading-relaxed text-[var(--plip-ink-muted)]">
            {desktopJob?.status === 'failed' && desktopJob.error
              ? desktopJob.error
              : translate('由桌面端识别语音，完成后自动传回字幕。')}
          </p>
          <button
            type="button"
            disabled={desktopJobBusy}
            onClick={() => void queueDesktopTranscript()}
            className="inline-flex min-h-8 w-full cursor-pointer items-center justify-center rounded-lg bg-[var(--plip-accent)] px-3 font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {desktopJobBusy
              ? translate('正在提交…')
              : desktopJob?.status === 'failed'
                ? translate('再试一次')
                : translate('由桌面端生成字幕')}
          </button>
        </>
      )}
    </div>
  ) : null), [
    canDelegateToDesktop, desktopJob, desktopJobBusy, desktopResultLocal,
    hasOnlineDesktop, liveProgress, queueDesktopTranscript, triggerCloudSync,
  ]);

  const hasCues = controller.chapters.some((chapter) => chapter.cues.length > 0);
  const isExternalNonYoutubePlugin = Boolean(mediaPluginId && mediaPluginId !== YOUTUBE_SOURCE_PLUGIN_ID);
  const openExternalLabel = isExternalNonYoutubePlugin
    ? translate('打开原链接')
    : translate('在 YouTube 中打开');
  const signInLabel = isExternalNonYoutubePlugin
    ? translate('登录账号')
    : translate('登录 YouTube');
  const externalLinkHref =
    isExternalNonYoutubePlugin && sourceUrl?.startsWith('https://')
      ? sourceUrl
      : controller.youtubeVideoId
        ? mediaActions.externalWatchUrl(controller.youtubeVideoId)
        : (sourceUrl?.startsWith('https://') ? sourceUrl : undefined);
  const genericEmbedUrl =
    !controller.sourceUrl
    && !controller.youtubeVideoId
    && controller.mediaEmbedUrl?.startsWith('https://')
      ? controller.mediaEmbedUrl
      : undefined;

  // The surface is a named container so the HUD can shrink with the floating
  // window instead of overflowing it.
  const playerSurface = (
    <div className="plip-video-hud-container absolute inset-0 flex items-center justify-center overflow-hidden bg-black">
      {controller.sourceUrl && !controller.youtubeVideoId && !genericEmbedUrl && !canBackgroundLocalVideo() ? (
        // The element is shared and parked outside the reader on the way out,
        // so this slot only marks where the picture sits while the page is open.
        <div
          id="plip-video-slot"
          ref={slotRef}
          className="h-full w-full"
          onClick={(event) => { event.stopPropagation(); revealHud(); }}
        />
      ) : controller.sourceUrl && !controller.youtubeVideoId && !genericEmbedUrl ? (
        <video
          ref={controller.register}
          src={controller.sourceUrl}
          title={bookTitle}
          className="h-full w-full object-contain"
          playsInline
          preload="auto"
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              setVideoRatio(video.videoWidth / video.videoHeight);
            }
          }}
          onClick={(event) => { event.stopPropagation(); revealHud(); }}
        />
      ) : null}
      {controller.youtubeVideoId && (
        <div
          id="plip-yt-host"
          ref={hostRef}
          className="h-full w-full"
          onMouseMove={revealHud}
          onClick={(event) => event.stopPropagation()}
        />
      )}
      {genericEmbedUrl && (
        <iframe
          src={genericEmbedUrl}
          title={bookTitle}
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
          allow="autoplay; fullscreen; picture-in-picture"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
          className="h-full w-full border-0"
        />
      )}
      {(() => {
        const isRestricted = Boolean(controller.youtubeVideoId)
          && (controller.embedBlocked || controller.restricted || restrictedVideo || downloadPhase !== 'idle');
        if (!controller.unavailable && !isRestricted) return null;
        return (
        <div className="absolute inset-0 z-30 m-auto flex h-fit max-h-[calc(100%-12px)] w-fit max-w-[calc(100%-12px)] flex-col items-center gap-1.5 overflow-y-auto overscroll-contain rounded-2xl bg-[var(--plip-surface)] p-3 text-xs shadow-[var(--plip-shadow)]" role="status">
          {isRestricted ? (
            <>
              <span className="max-w-[260px] text-center leading-5 text-[var(--plip-ink)]">
                {downloadPhase === 'unsupported'
                  ? translate('该视频不允许在本应用内直接播放。')
                  : (restrictedVideo || controller.restricted)
                    ? translate('该视频是频道会员专属内容，正在自动下载以便本地播放。')
                    : translate('该视频不允许内嵌播放，正在自动下载以便本地播放。')}
              </span>
              {downloadPhase === 'idle' && (
                <>
                  <span className="max-w-[260px] text-center leading-4 text-[var(--plip-ink-soft)]">{translate('下载后可在本应用内直接播放，无需再受内嵌限制。')}</span>
                  <button
                    type="button"
                    className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-accent)] px-3 font-medium text-white cursor-pointer hover:opacity-90"
                    onClick={() => void startDownload()}
                  >
                    {translate('下载到本地播放')}
                  </button>
                  <button
                    type="button"
                    className="inline-flex min-h-6 items-center rounded-md px-2 text-[var(--plip-ink-soft)] cursor-pointer hover:text-[var(--plip-ink)]"
                    onClick={() => { setDownloadPhase('login'); setDownloadMessage(''); }}
                  >
                    {signInLabel}
                  </button>
                </>
              )}
              {downloadPhase === 'unsupported' && (
                <span className="max-w-[260px] text-center leading-4 text-[var(--plip-ink-soft)]">
                  {translate('当前平台不支持下载 YouTube 视频，请改用字幕导入。')}
                </span>
              )}
              {downloadPhase === 'login' && (
                <>
                  <span className="max-w-[260px] text-center leading-4 text-[var(--plip-ink-soft)]">{translate('下载会员或受限视频需要先登录 YouTube。')}</span>
                  <button
                    type="button"
                    className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-accent)] px-3 font-medium text-white cursor-pointer hover:opacity-90"
                    onClick={() => void openInAppLoginWindow()}
                  >
                    {isExternalNonYoutubePlugin ? translate('登录账号') : translate('应用内登录 YouTube')}
                  </button>
                  {!loginWindowOpen ? (
                    <button
                      type="button"
                      className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-accent-soft)] px-3 font-medium text-[var(--plip-accent)] cursor-pointer hover:opacity-85"
                      onClick={() => void openLoginWindow()}
                    >
                      {isExternalNonYoutubePlugin ? translate('登录账号') : translate('在浏览器中登录 YouTube')}
                    </button>
                  ) : (
                    <span className="max-w-[260px] text-center leading-4 text-[var(--plip-ink-soft)]">
                      {translate('在浏览器中完成登录（含通行密钥），然后回到这里读取登录状态。')}
                    </span>
                  )}
                  <button
                    type="button"
                    className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-surface-muted)] px-3 font-medium text-[var(--plip-ink)] cursor-pointer hover:opacity-85"
                    onClick={() => void saveCookiesAndDownload()}
                  >
                    {translate('我已登录，保存并下载')}
                  </button>
                  <button
                    type="button"
                    className="inline-flex min-h-6 items-center rounded-md px-2 text-[var(--plip-ink-soft)] cursor-pointer hover:text-[var(--plip-ink)]"
                    onClick={() => { setLoginWindowOpen(false); setDownloadPhase('idle'); }}
                  >
                    {translate('取消')}
                  </button>
                </>
              )}
              {downloadPhase === 'running' && (
                <>
                  <span className="text-[var(--plip-ink)]">{translate('下载中…')} {Math.round(downloadPercent)}%</span>
                  <div className="h-1.5 w-[200px] overflow-hidden rounded-full bg-[var(--plip-border)]">
                    <div className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-200" style={{ width: `${Math.min(100, Math.max(0, downloadPercent))}%` }} />
                  </div>
                  {downloadMessage && (
                    <span className="max-w-[260px] text-center leading-4 text-[var(--plip-ink-soft)]">{downloadMessage}</span>
                  )}
                </>
              )}
              {downloadPhase === 'done' && (
                <span className="text-[var(--plip-ink)]">{translate('下载完成，正在切换到本地播放…')}</span>
              )}
              {downloadPhase === 'error' && (
                <>
                  <span className="max-w-[260px] break-words text-center leading-4 text-[var(--plip-ink)]">{translate('下载失败')}{downloadMessage ? `：${downloadMessage}` : ''}</span>
                  <button
                    type="button"
                    className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-accent)] px-3 font-medium text-white cursor-pointer hover:opacity-90"
                    onClick={() => void startDownload()}
                  >
                    {translate('重新下载')}
                  </button>
                </>
              )}
              {externalLinkHref && (
                <a
                  href={externalLinkHref}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-accent-soft)] px-3 font-medium text-[var(--plip-accent)] cursor-pointer hover:opacity-85"
                >
                  {openExternalLabel}
                </a>
              )}
            </>
          ) : (
            <>
              <span className="text-[var(--plip-ink)]">{translate('无法加载媒体文件。')}</span>
              <button type="button" className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-accent-soft)] px-3 font-medium text-[var(--plip-accent)] cursor-pointer hover:opacity-85" onClick={controller.retry}>
                {translate('重试')}
              </button>
              {isExternalNonYoutubePlugin && externalLinkHref && (
                <a
                  href={externalLinkHref}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-7 items-center rounded-md bg-[var(--plip-accent-soft)] px-3 font-medium text-[var(--plip-accent)] cursor-pointer hover:opacity-85"
                >
                  {openExternalLabel}
                </a>
              )}
            </>
          )}
        </div>
        );
      })()}
      {!controller.sourceUrl && !controller.youtubeVideoId && !genericEmbedUrl && !controller.unavailable && (
        <div className="text-xs text-white/70">{translate('正在打开媒体…')}</div>
      )}
      {!genericEmbedUrl && (
      <Hud
        controller={controller}
        visible={hudVisible}
        miniMode={miniModeRef.current}
        onMinimize={() => { miniModeRef.current = !miniModeRef.current; forceRender((n) => n + 1); }}
        onZoomIn={() => zoomBy(1.25)}
        onZoomOut={() => zoomBy(0.8)}
        canZoomIn={canZoomIn}
        canZoomOut={canZoomOut}
        onDownloadLocal={
          controller.youtubeVideoId && !isAndroidRuntime() && !isIosRuntime()
            ? () => {
              setRestrictedVideo(true);
              void startDownload();
            }
            : undefined
        }
      />
      )}
    </div>
  );

  // The window is shown unless the parent collapses it (toggle in the page top bar).
  const floatCollapsed = collapsed ?? false;

  const renderResizeGrip = (corner: ResizeCorner) => {
    const isWest = corner === 'nw' || corner === 'sw';
    const isNorth = corner === 'nw' || corner === 'ne';
    const cursor = isNorth === isWest ? 'cursor-nwse-resize' : 'cursor-nesw-resize';
    const pos = `${isNorth ? 'top-0' : 'bottom-0'} ${isWest ? 'left-0' : 'right-0'}`;
    // The grip sits above the HUD (z-20) so the bottom corners stay reachable:
    // otherwise the control bar swallowed their hit area and only the top
    // corners could be dragged. The bottom grips stay a thin strip along the
    // very edge so they never cover the HUD buttons.
    const size = isNorth ? 'h-4 w-4' : 'h-2.5 w-4';
    return (
      <div
        key={corner}
        data-float-resize={corner}
        onPointerDown={(event) => onResizeStart(corner, event)}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
        aria-label={translate('调整视频大小')}
        className={`absolute ${pos} z-30 ${size} ${cursor} touch-none`}
      />
    );
  };

  // Local/direct video stays in the dedicated app-level portal on every platform
  // (desktop + iOS/Android), outside `.plip-reader-screen`. That way parking the
  // reader (`inert`, `aria-hidden`, z-index drop) or iOS swipe-back transforms
  // never touch the `<video>` ancestor chain and never trigger WebKit auto-pause.
  const floatOutside = !controller.youtubeVideoId && !genericEmbedUrl;
  const videoPortalTarget = typeof document !== 'undefined'
    ? (document.getElementById('plip-video-portal') ?? document.body)
    : null;
  const floatLayer = (
    <div className="plip-video-float">
      {!floatCollapsed && !pageParked && miniModeRef.current && (
        <div
          className="fixed bottom-3 left-1/2 z-40 flex w-[min(560px,calc(100vw-32px))] -translate-x-1/2 items-center gap-2 rounded-full bg-black/85 px-3 py-2 text-white/80 shadow-lg backdrop-blur"
          onClick={(event) => event.stopPropagation()}
        >
          <button type="button" onClick={controller.toggle} aria-label={controller.playing || controller.starting ? translate('暂停') : translate('播放')} className="shrink-0 rounded-full p-1 hover:bg-white/15">
            <PlayGlyph playing={controller.playing} starting={controller.starting} className="h-3.5 w-3.5" />
          </button>
          <span className="min-w-0 flex-1 truncate text-[10px]">{bookTitle}</span>
          <span className="shrink-0 text-[9px] tabular-nums text-white/60">
            {formatDuration(controller.currentTime)} / {formatDuration(controller.duration)}
          </span>
          <button type="button" onClick={() => { miniModeRef.current = false; forceRender((n) => n + 1); }} aria-label={translate('显示视频')} title={translate('显示视频')} className="shrink-0 rounded-full p-1 text-white/80 hover:bg-white/15 hover:text-white">
            <PipGlyph corner="bl" />
          </button>
        </div>
      )}
      {/* The floating window stays mounted in mini mode and when the reader is
          parked: only its z-index drops behind the opaque page so WebKit keeps
          the hardware video layer alive without pausing playback. */}
      {!floatCollapsed && (
        <div
          ref={floatRef}
          onMouseMove={revealHud}
          onMouseLeave={hideHudSoon}
          onPointerDownCapture={revealHud}
          className={`plip-video-float-box fixed overflow-hidden rounded-xl bg-black shadow-[0_10px_36px_rgba(0,0,0,0.45)] ring-1 ring-black/20 ${
            pageParked || miniModeRef.current ? 'plip-video-float-mini pointer-events-none z-0' : 'z-40'
          }`}
          style={{ left: floatBounds.left, top: floatBounds.top, width: floatBounds.width, height: floatBounds.height }}
        >
          <div
            data-float-drag
            onPointerDown={(event) => {
              const target = event.target as HTMLElement;
              if (target.closest('input, button, a, [role="slider"], .plip-media-range, iframe')) return;
              if ((event.target as HTMLElement).closest('[data-float-grip]')) return;
              onDragStart(event, Boolean(genericEmbedUrl));
            }}
            onMouseMove={revealHud}
            className={
              genericEmbedUrl
                ? 'absolute inset-x-4 top-0 z-20 h-5 touch-none cursor-grab active:cursor-grabbing'
                : 'absolute inset-0 z-10 touch-none cursor-grab active:cursor-grabbing'
            }
          />
          <div className="relative h-full w-full">{playerSurface}</div>
          {(['nw', 'ne', 'sw', 'se'] as const).map(renderResizeGrip)}
        </div>
      )}
    </div>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-[var(--plip-surface)]" data-media-mode={hasCues ? 'subtitled' : 'plain'}>
      {/*
        Floating design: the transcript IS the reading surface and fills the stage;
        the video lives in a draggable PiP-style window pinned to a corner. Collapsible
        so it fully disappears when you just want to read.
      */}
      <div className={`relative z-[1] flex min-h-0 flex-1 flex-col bg-[var(--plip-surface)] transition-[padding] duration-200 ${
        macOverlayTitlebar
          ? (controlsVisible !== false ? 'pointer-fine:pt-9' : 'pointer-fine:pt-1')
          : (controlsVisible ? 'pt-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+2.75rem)]' : '')
      }`}>
        {/* Toolbar actions (collapse / subtitle / fullscreen) live in the reading-page
            top bar — this surface renders only the transcript + floating video. */}
        {/* Must be a flex column: the transcript list relies on flex-1 + min-h-0
            to bound its height. Inside a plain block this div grew to the full
            content height, so the reader root scrolled instead of the list —
            dragging the pinned top bar and floating bottom HUD off screen. */}
        <div className="flex min-h-0 flex-1 flex-col">
          {hasCues ? (
            <VideoTranscriptList
              chapters={controller.chapters}
              chapterIndex={controller.chapterIndex}
              activeCueIndex={controller.activeCueIndex}
              seekToCue={controller.seekToCue}
              followResumeTick={followResumeTick}
              searchJumpTick={searchJumpTick}
              renderCue={renderCue}
              contentRef={contentRef}
              onContentMouseUp={onContentMouseUp}
              fontSize={fontSize}
              onToggleControls={onToggleControls}
              fontClass={fontClass}
              lineHeight={lineHeight}
              ttsActiveCue={ttsActiveCue}
              desktopJobSlot={desktopJobSlot}
              edgeToEdge={!macOverlayTitlebar && !controlsVisible}
            />
          ) : (
            <div className="m-auto max-w-[260px] px-5 pt-10 text-center text-[11px] leading-5 text-[var(--plip-ink-muted)]">
              {translate('该媒体暂无字幕文本，可直接播放。')}
              {onPickSubtitleFile && (
                <div className="mt-3">
                  <button
                    type="button"
                    disabled={addingSubtitle}
                    onClick={onPickSubtitleFile}
                    className="inline-flex min-h-7 items-center rounded-lg bg-[var(--plip-accent-soft)] px-3 text-[11px] font-medium text-[var(--plip-accent)] disabled:opacity-40 cursor-pointer hover:opacity-85"
                  >
                    {addingSubtitle ? translate('正在解析字幕…') : translate('添加字幕文件')}
                  </button>
                  {subtitleError && (
                    <p role="alert" className="mt-2 text-[10px] text-[var(--plip-danger)]">{subtitleError}</p>
                  )}
                </div>
              )}
              <p className="mt-2 text-[10px]">{translate('支持 srt / vtt / ass，导入后可搜索、划句翻译与加入生词本。')}</p>
            </div>
          )}
        </div>
      </div>

      {floatOutside && videoPortalTarget ? createPortal(floatLayer, videoPortalTarget) : floatLayer}
    </div>
  );
});
