import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { claimGlobalPlayback, releaseGlobalPlayback } from '../../audio/globalPlaybackCoordinator';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../../native/tauriBridge';
import { playbackArtwork } from './artwork';
import {
  applyDesktop,
  cancelVideoPlaybackHold,
  claimReadingVideo,
  dismissParkedReadingPage,
  hideHeldVideo,
  isVideoPlaybackHeld,
  keepEngineVisible,
  readDesktop,
  releaseRetained,
} from './desktopDomAdapter';
import {
  canPushNativeSync,
  canTakeoverNative,
  shouldDetachOnClose,
  transitionNativeHandoff,
} from './fsm';
import {
  androidBridge,
  commandBody,
  fetchNativeStatus,
  sendNative,
  takeoverNative,
} from './nativeTransport';
import {
  desktopVideoRuntime,
  isDomControlledSession,
  playbackTitle,
  publishDetached,
  rememberReadingVideo,
  usesNativeIosNowPlaying,
  usesNativeVideoBackground,
  videoRuntime,
} from './state';
import type {
  Clock,
  DetachedVideoSession,
  LocalVideoBackgroundHandle,
  NativeHandoffEvent,
  NativeHandoffPhase,
  VideoHandoff,
  VideoMeta,
} from './types';
import {
  bindWebNowPlaying,
  clearWebNowPlaying,
  publishWebNowPlaying,
  publishWebProgress,
  syncReadingNowPlaying,
} from './webMediaSession';

async function sendControl(
  kind: 'sync' | 'detach' | 'disarm',
  session: DetachedVideoSession | { session: number },
  forceSeek = false,
) {
  if (isDomControlledSession()) {
    applyDesktop(kind, session);
    return;
  }
  await sendNative(kind, session, forceSeek);
}

function pauseDetachedVideoSession() {
  const current = videoRuntime.detached;
  if (!current || !current.playing) return;
  const video = isDomControlledSession() ? claimReadingVideo() : null;
  const position = video && Number.isFinite(video.currentTime) ? video.currentTime : current.position;
  patchDetached({ playing: false, position });
}

function patchDetached(patch: Partial<DetachedVideoSession>, forceSeek = false) {
  const current = videoRuntime.detached;
  if (!current) return;
  const next = { ...current, ...patch };
  if (next.playing) {
    claimGlobalPlayback({
      id: 'video-playback',
      keepElement: isDomControlledSession() ? claimReadingVideo() : null,
      stop: pauseDetachedVideoSession,
    });
  } else {
    releaseGlobalPlayback('video-playback', pauseDetachedVideoSession);
  }
  publishDetached(next);
  void sendControl('sync', next, forceSeek);
}

function adoptDetached(fallback?: DetachedVideoSession | null) {
  if (videoRuntime.detached || !fallback) return;
  const video = claimReadingVideo();
  if (video?.dataset.plipBookId && video.dataset.plipBookId !== fallback.bookId) return;
  videoRuntime.detached = fallback;
  videoRuntime.desktopLive = true;
  if (!videoRuntime.shownBookId) videoRuntime.shownBookId = fallback.bookId;
  if (video && !video.dataset.plipBookId) video.dataset.plipBookId = fallback.bookId;
  rememberReadingVideo();
  desktopVideoRuntime.detached = videoRuntime.detached;
  desktopVideoRuntime.desktopLive = videoRuntime.desktopLive;
}

export function toggleDetachedVideo(fallback?: DetachedVideoSession | null) {
  adoptDetached(fallback);
  const current = videoRuntime.detached;
  if (!current) return;
  const video = isDomControlledSession() ? claimReadingVideo() : null;
  const playingNow = video ? (!video.paused && !video.ended) : current.playing;
  const position = video && Number.isFinite(video.currentTime) ? video.currentTime : current.position;
  patchDetached({ playing: !playingNow, position });
}

export function skipDetachedVideo(delta: number, fallback?: DetachedVideoSession | null) {
  adoptDetached(fallback);
  const current = videoRuntime.detached;
  if (!current) return;
  const video = isDomControlledSession() ? claimReadingVideo() : null;
  const basePosition = video && Number.isFinite(video.currentTime) ? video.currentTime : current.position;
  const limit = current.duration > 0 ? current.duration : Number.POSITIVE_INFINITY;
  patchDetached({ position: Math.min(limit, Math.max(0, basePosition + delta)) }, true);
}

export function stopDetachedVideo(fallback?: DetachedVideoSession | null) {
  adoptDetached(fallback);
  const current = videoRuntime.detached;
  if (!current) return;
  releaseGlobalPlayback('video-playback', pauseDetachedVideoSession);
  if (videoRuntime.readerPageParked) {
    dismissParkedReadingPage();
    return;
  }
  if (!usesNativeVideoBackground()) {
    applyDesktop('disarm', current);
    publishDetached(null);
    return;
  }
  publishDetached(null);
  clearWebNowPlaying();
  void sendNative('disarm', current);
}

/**
 * Opening a different video turns this one off. Opening the same video leaves
 * it playing: that is how the shelf bar comes back to the page.
 */
export function releaseDesktopVideoForBook(nextBookId: string) {
  const liveId = videoRuntime.shownBookId || videoRuntime.heldBookId || videoRuntime.detached?.bookId || null;
  if (!liveId || liveId === nextBookId) return;
  if (usesNativeVideoBackground() && !videoRuntime.readerPageParked) {
    stopDetachedVideo();
    return;
  }
  cancelVideoPlaybackHold();
  const video = videoRuntime.readingVideo;
  videoRuntime.desktopLive = false;
  videoRuntime.heldBookId = null;
  videoRuntime.pageBarSession = 0;
  if (videoRuntime.sessionPlayedBookId === liveId) videoRuntime.sessionPlayedBookId = null;
  if (usesNativeVideoBackground() && videoRuntime.activeNativeSession) {
    void sendNative('disarm', { session: videoRuntime.activeNativeSession });
  }
  if (video && video.style.position === 'fixed') {
    video.pause();
    hideHeldVideo(video);
  } else if (video) {
    videoRuntime.dropBookId = liveId;
    video.pause();
  }
  releaseRetained();
  if (videoRuntime.readerPageParked) videoRuntime.dismissGeneration += 1;
  if (videoRuntime.detached || videoRuntime.readerPageParked) {
    clearWebNowPlaying();
    publishDetached(null);
  }
  releaseGlobalPlayback('video-playback');
}

export async function refreshDetachedVideo() {
  const current = videoRuntime.detached;
  if (!current) return;
  if (isDomControlledSession()) {
    if (videoRuntime.desktopApplying) return;
    const snap = readDesktop();
    if (!videoRuntime.detached || videoRuntime.detached.session !== current.session) return;
    if (!snap?.active) {
      const video = videoRuntime.readingVideo;
      if (videoRuntime.readerPageParked && video && !video.ended && (video.currentSrc || video.src)) return;
      if (video) hideHeldVideo(video);
      videoRuntime.heldBookId = null;
      publishDetached(null);
      clearWebNowPlaying();
      return;
    }
    const nextRate = snap.rate > 0 ? snap.rate : current.rate;
    const nextDuration = snap.duration && snap.duration > 0 ? snap.duration : current.duration;
    // Skip publishing no-op ticks while paused so subscribers don't re-render every second.
    if (
      snap.time === current.position
      && snap.playing === current.playing
      && nextRate === current.rate
      && nextDuration === current.duration
    ) {
      return;
    }
    const next = {
      ...current,
      position: snap.time,
      playing: snap.playing,
      rate: nextRate,
      duration: nextDuration,
    };
    publishDetached(next);
    publishWebProgress(next);
    return;
  }
  try {
    const snap = await fetchNativeStatus();
    const latest = videoRuntime.detached;
    if (!latest || latest.session !== current.session) return;
    if (latest !== current) return;
    if (!snap?.active) {
      if (performance.now() - videoRuntime.detachedAt < 2000) return;
      if (videoRuntime.detached === current) {
        releaseGlobalPlayback('video-playback', pauseDetachedVideoSession);
        publishDetached(null);
      }
      return;
    }
    if (snap.playing && !latest.playing) {
      claimGlobalPlayback({
        id: 'video-playback',
        stop: pauseDetachedVideoSession,
      });
    } else if (!snap.playing && latest.playing) {
      releaseGlobalPlayback('video-playback', pauseDetachedVideoSession);
    }
    publishDetached({
      ...latest,
      position: Number.isFinite(snap.time) ? snap.time : latest.position,
      playing: Boolean(snap.playing),
      rate: snap.rate > 0 ? snap.rate : latest.rate,
      duration: snap.duration && snap.duration > 0 ? snap.duration : latest.duration,
    });
  } catch {
    // Keep the clock the bar already has.
  }
}

videoRuntime.pollCallback = () => { void refreshDetachedVideo(); };

export function bindLocalVideoBackground(options: {
  element: HTMLMediaElement;
  meta: () => VideoMeta;
  rate: () => number;
  duration: () => number;
  initialPosition?: () => number;
  onHandoff: (snap: VideoHandoff) => void;
  onNativeSync?: (snap: VideoHandoff) => void;
}): LocalVideoBackgroundHandle {
  const session = ++videoRuntime.nextSession;
  const bindGeneration = ++videoRuntime.latestBindGeneration;
  const element = options.element;
  const initialBookId = options.meta().bookId;
  const srcHint = element.currentSrc || element.getAttribute('src') || '';
  const isLocalArchiveSrc = srcHint.startsWith('plipmedia:') || srcHint.includes('plipmedia.localhost');

  let iosAudioMaster = usesNativeIosNowPlaying() && isLocalArchiveSrc;
  let phase: NativeHandoffPhase = 'idle';
  const step = (event: NativeHandoffEvent) => {
    phase = transitionNativeHandoff(phase, event);
    return phase;
  };
  let armPromise: Promise<boolean> | null = null;
  let lastPush = 0;
  let lastPauseAt = 0;
  let lastExplicitSeekAt = 0;
  let lastExplicitSeekTarget = 0;
  let ignorePause = false;
  let wasDropped = false;
  let wantsPlayback = !element.paused && !element.ended;

  const isStale = () => phase === 'closed' || bindGeneration !== videoRuntime.latestBindGeneration;

  if (element instanceof HTMLVideoElement) {
    videoRuntime.readingVideo = element;
    videoRuntime.shownBookId = initialBookId;
    element.dataset.plipBookId = initialBookId;
    rememberReadingVideo();
  }
  if (wantsPlayback) videoRuntime.sessionPlayedBookId = initialBookId;
  videoRuntime.activeNativeSession = session;

  const pending = videoRuntime.detached;
  if (pending && pending.bookId !== initialBookId) {
    publishDetached(null);
    void sendNative('disarm', pending);
  }

  const initialTime = () => {
    if (Number.isFinite(element.currentTime) && element.currentTime > 0) return element.currentTime;
    const saved = options.initialPosition?.() ?? 0;
    return Number.isFinite(saved) && saved > 0 ? saved : 0;
  };

  const clock = (overridePosition?: number, overrideRate?: number): Clock => ({
    session,
    position: overridePosition !== undefined && Number.isFinite(overridePosition)
      ? Math.max(0, overridePosition)
      : (iosAudioMaster && videoRuntime.iosNativeMasterState && Number.isFinite(videoRuntime.iosNativeMasterState.time)
        ? videoRuntime.iosNativeMasterState.time
        : initialTime()),
    rate: overrideRate !== undefined && Number.isFinite(overrideRate) && overrideRate > 0
      ? overrideRate
      : options.rate(),
    duration: Number.isFinite(element.duration) && element.duration > 0 ? element.duration : options.duration(),
    subtitle: options.meta().subtitle,
  });

  const described = (timing: Clock, playing: boolean): DetachedVideoSession => {
    const meta = options.meta();
    return {
      bookId: meta.bookId,
      title: playbackTitle(meta.title, meta.subtitle),
      author: meta.author,
      subtitle: meta.subtitle,
      coverDataUrl: playbackArtwork(element instanceof HTMLVideoElement ? element : null, meta.bookId, meta.coverDataUrl),
      privateBook: meta.privateBook,
      position: timing.position,
      duration: timing.duration,
      rate: timing.rate,
      playing,
      session,
    };
  };

  const fallbackToWebViewAudio = () => {
    if (!iosAudioMaster) return;
    iosAudioMaster = false;
    step('mark_unsupported');
    if (videoRuntime.iosNativeMasterBookId === initialBookId) {
      videoRuntime.iosNativeMasterBookId = null;
      videoRuntime.iosNativeMasterState = null;
      videoRuntime.iosNativeMasterParkSync = null;
    }
    element.muted = false;
    if (wantsPlayback && element.paused && !element.ended) {
      void element.play().catch(() => {});
    }
  };

  const syncMutedVideoPicture = (snap: VideoHandoff) => {
    if (!iosAudioMaster || isStale()) return;
    if (snap.unsupported) {
      fallbackToWebViewAudio();
      return;
    }
    videoRuntime.iosNativeMasterState = snap;
    if (!snap.active || snap.ended) {
      wantsPlayback = false;
      ignorePause = true;
      if (!element.paused) element.pause();
      ignorePause = false;
      if (snap.ended && Number.isFinite(snap.time) && snap.time >= 0) {
        element.currentTime = snap.time;
      }
      options.onNativeSync?.({ ...snap, playing: false });
      if (snap.ended && videoRuntime.readerPageParked) dismissParkedReadingPage();
      return;
    }
    wantsPlayback = Boolean(snap.playing);
    if (snap.playing) videoRuntime.sessionPlayedBookId = options.meta().bookId;
    if (videoRuntime.readerPageParked && videoRuntime.detached?.bookId === options.meta().bookId) {
      publishDetached({
        ...videoRuntime.detached,
        position: Number.isFinite(snap.time) ? snap.time : videoRuntime.detached.position,
        playing: Boolean(snap.playing),
        rate: snap.rate > 0 ? snap.rate : videoRuntime.detached.rate,
        duration: snap.duration && snap.duration > 0 ? snap.duration : videoRuntime.detached.duration,
      });
    }
    const stalePreSeekTick = performance.now() - lastExplicitSeekAt < 400
      && Math.abs(snap.time - lastExplicitSeekTarget) > 0.35;
    if (!stalePreSeekTick) {
      if (document.hidden || videoRuntime.readerPageParked) {
        ignorePause = true;
        if (!element.paused) element.pause();
        ignorePause = false;
      } else if (!snap.playing) {
        ignorePause = true;
        if (!element.paused) element.pause();
        ignorePause = false;
        if (Number.isFinite(snap.time) && Math.abs(element.currentTime - snap.time) > 0.12) {
          element.currentTime = snap.time;
        }
      } else {
        if (!element.muted) element.muted = true;
        const targetRate = snap.rate > 0 ? snap.rate : options.rate();
        if (element.paused) {
          if (Number.isFinite(snap.time) && Math.abs(element.currentTime - snap.time) > 0.08) {
            element.currentTime = snap.time;
          }
          element.playbackRate = targetRate;
          void element.play().catch(() => {});
        } else if (Number.isFinite(snap.time)) {
          const drift = element.currentTime - snap.time;
          if (Math.abs(drift) > 0.35) {
            element.currentTime = snap.time;
            element.playbackRate = targetRate;
          } else if (Math.abs(drift) > 0.05) {
            const correction = Math.max(-0.06, Math.min(0.06, -drift * 0.25));
            element.playbackRate = Math.max(0.5, Math.min(2.5, targetRate * (1 + correction)));
          } else if (Math.abs(element.playbackRate - targetRate) > 0.005) {
            element.playbackRate = targetRate;
          }
        }
      }
      options.onNativeSync?.(snap);
    }
  };

  if (iosAudioMaster) {
    element.muted = true;
    videoRuntime.iosNativeMasterBookId = initialBookId;
    videoRuntime.iosNativeMasterState = {
      active: false,
      playing: wantsPlayback,
      time: initialTime(),
      rate: options.rate(),
      duration: options.duration(),
    };
    videoRuntime.iosNativeMasterParkSync = (parked) => {
      if (!iosAudioMaster || isStale()) return;
      if (parked) {
        ignorePause = true;
        if (!element.paused) element.pause();
        ignorePause = false;
        return;
      }
      const snap = videoRuntime.iosNativeMasterState;
      if (snap?.active) syncMutedVideoPicture(snap);
    };
  }

  const armIosMaster = (playing: boolean, position?: number, rate?: number): Promise<boolean> => {
    if (phase === 'armed') return Promise.resolve(true);
    if (armPromise) return armPromise;
    if (isStale() || phase === 'unsupported') return Promise.resolve(false);
    const state = described(clock(position, rate), playing);
    if (state.title) element.title = state.title;
    step('start_arm');
    armPromise = invoke('video_background_arm', {
      request: {
        ...commandBody(state),
        bookId: state.bookId,
        coverDataUrl: state.coverDataUrl,
        privateBook: state.privateBook,
      },
    }).then(() => {
      armPromise = null;
      if (isStale()) {
        if (wasDropped) void sendNative('disarm', { session });
        else void sendNative('detach', videoRuntime.detached?.session === session ? videoRuntime.detached : state);
        return false;
      }
      step('arm_ok');
      return true;
    }).catch((error) => {
      armPromise = null;
      step('arm_failed');
      console.warn('[videoBackground] iOS native audio arm failed', error);
      fallbackToWebViewAudio();
      return false;
    });
    return armPromise;
  };

  const syncIosMaster = async (
    playing: boolean,
    opts?: { position?: number; rate?: number; forceSeek?: boolean },
  ) => {
    if (!iosAudioMaster || isStale()) return;
    wantsPlayback = playing;
    if (playing) videoRuntime.sessionPlayedBookId = options.meta().bookId;
    const ready = phase === 'armed' ? true : await armIosMaster(playing, opts?.position, opts?.rate);
    if (!ready || !iosAudioMaster || isStale()) return;
    const state = described(clock(opts?.position, opts?.rate), wantsPlayback);
    if (state.title) element.title = state.title;
    try {
      await invoke('video_background_sync', {
        request: commandBody(state, Boolean(opts?.forceSeek)),
      });
    } catch (error) {
      console.warn('[videoBackground] iOS native audio sync failed', error);
    }
  };

  const push = async (playing: boolean, force = false) => {
    if (iosAudioMaster || isStale()) return;
    if (!canPushNativeSync(phase)) return;
    const now = performance.now();
    if (!force && phase === 'armed' && now - lastPush < 800) return;
    lastPush = now;
    const timing = clock();
    const state = described(timing, playing);
    if (state.title) element.title = state.title;
    publishWebNowPlaying(state);
    if (phase === 'unsupported') return;
    try {
      if (phase === 'idle') {
        if (isAndroidRuntime()) {
          const native = androidBridge();
          if (!native) return;
          step('start_arm');
          const file = await invoke<{ path: string; mime: string }>('video_background_file', { bookId: state.bookId });
          if (isStale()) {
            step('arm_failed');
            return;
          }
          const accepted = native.arm(JSON.stringify({
            ...commandBody(state),
            path: file.path,
            mime: file.mime,
            bookId: state.bookId,
            coverDataUrl: state.coverDataUrl,
            privateBook: state.privateBook,
          }));
          if (!accepted) {
            step('mark_unsupported');
            return;
          }
          if (isStale()) {
            if (wasDropped) void sendNative('disarm', { session });
            else void sendNative('detach', videoRuntime.detached?.session === session ? videoRuntime.detached : state);
            return;
          }
          step('arm_ok');
          return;
        }
        step('start_arm');
        await invoke('video_background_arm', {
          request: {
            ...commandBody(state),
            bookId: state.bookId,
            coverDataUrl: state.coverDataUrl,
            privateBook: state.privateBook,
          },
        });
        if (isStale()) {
          if (wasDropped) void sendNative('disarm', { session });
          else void sendNative('detach', videoRuntime.detached?.session === session ? videoRuntime.detached : state);
          return;
        }
        step('arm_ok');
        return;
      }
      if (isAndroidRuntime()) androidBridge()?.sync(JSON.stringify(commandBody(state)));
      else await invoke('video_background_sync', { request: commandBody(state) });
    } catch (error) {
      step('arm_failed');
      console.warn('[videoBackground] native handoff arm/sync failed', error);
      if (String(error).includes('unsupported')) step('mark_unsupported');
    }
  };

  const wasPlaying = () => wantsPlayback || (document.visibilityState === 'hidden' && performance.now() - lastPauseAt < 500);

  const onPlay = () => {
    if (iosAudioMaster || ignorePause || document.visibilityState === 'hidden') return;
    wantsPlayback = true;
    videoRuntime.sessionPlayedBookId = options.meta().bookId;
    void push(true, true);
  };
  videoRuntime.activeNativeNotifyPause = () => {
    if (isStale()) return;
    wantsPlayback = false;
    if (iosAudioMaster) void syncIosMaster(false);
    else void push(false, true);
  };
  const onEnded = () => {
    if (iosAudioMaster) return;
    wantsPlayback = false;
    void push(false, true);
    if (videoRuntime.readerPageParked) dismissParkedReadingPage();
  };
  const isPageInactive = () => document.hidden || document.visibilityState !== 'visible' || !document.hasFocus();

  const onPause = () => {
    if (iosAudioMaster || ignorePause) return;
    lastPauseAt = performance.now();
    if (isPageInactive() || isVideoPlaybackHeld()) return;
    window.setTimeout(() => {
      if (phase === 'closed' || isPageInactive() || isVideoPlaybackHeld()) return;
      if (element.paused) {
        wantsPlayback = false;
        void push(false, true);
      }
    }, 200);
  };
  const onSeeked = () => {
    if (iosAudioMaster || document.visibilityState === 'hidden') return;
    void push(wantsPlayback, true);
  };
  const onRate = () => {
    if (iosAudioMaster || document.visibilityState === 'hidden') return;
    void push(wantsPlayback, true);
  };
  const onHide = () => {
    if (iosAudioMaster) {
      ignorePause = true;
      if (!element.paused) element.pause();
      ignorePause = false;
      return;
    }
    if (!wasPlaying()) {
      void push(false, true);
      return;
    }
    ignorePause = true;
    element.pause();
    ignorePause = false;
    wantsPlayback = true;
    void push(true, true);
  };

  let taking = false;
  const take = async () => {
    if (isStale() || !canTakeoverNative(phase) || taking) return;
    if (iosAudioMaster) {
      taking = true;
      try {
        const snap = await invoke<VideoHandoff>('video_background_status');
        if (!iosAudioMaster || isStale() || !snap?.active) return;
        syncMutedVideoPicture(snap);
      } catch {
        // Keep current picture; pushed ticks will reconcile immediately.
      } finally {
        taking = false;
      }
      return;
    }
    taking = true;
    try {
      const snap = await takeoverNative();
      if (isStale() || !snap?.active) return;
      if (videoRuntime.readerPageParked && element instanceof HTMLVideoElement) keepEngineVisible(element);
      wantsPlayback = Boolean(snap.playing);
      options.onHandoff(snap);
      void push(wantsPlayback, true);
      if (videoRuntime.readerPageParked && videoRuntime.detached?.bookId === options.meta().bookId) {
        publishDetached({
          ...videoRuntime.detached,
          position: Number.isFinite(snap.time) ? snap.time : videoRuntime.detached.position,
          playing: Boolean(snap.playing),
          rate: snap.rate > 0 ? snap.rate : videoRuntime.detached.rate,
          duration: snap.duration && snap.duration > 0 ? snap.duration : videoRuntime.detached.duration,
        });
      }
    } catch {
      // The page keeps the playhead it already has.
    } finally {
      taking = false;
    }
  };

  const onVisible = () => {
    if (document.visibilityState === 'visible') {
      void take();
    } else if (iosAudioMaster) {
      ignorePause = true;
      if (!element.paused) element.pause();
      ignorePause = false;
    } else if (isIosRuntime() && wasPlaying()) {
      ignorePause = true;
      if (!element.paused) element.pause();
      ignorePause = false;
      wantsPlayback = true;
    }
  };
  const onFocus = () => {
    if (!document.hidden) void take();
  };

  if (iosAudioMaster) {
    if (pending && pending.bookId === initialBookId) {
      wantsPlayback = Boolean(pending.playing);
      if (pending.playing) videoRuntime.sessionPlayedBookId = initialBookId;
      publishDetached(null);
      void armIosMaster(wantsPlayback, pending.position, pending.rate).then((ok) => {
        if (ok) void take();
      });
    } else {
      void armIosMaster(wantsPlayback, initialTime(), options.rate());
    }
  } else if (pending && pending.bookId === options.meta().bookId) {
    step('start_reclaim');
    void (async () => {
      try {
        const snap = await takeoverNative();
        if (isStale()) return;
        if (videoRuntime.detached?.bookId === pending.bookId) publishDetached(null);
        step('finish_reclaim');
        if (snap?.active) {
          wantsPlayback = Boolean(snap.playing);
          if (snap.playing) videoRuntime.sessionPlayedBookId = options.meta().bookId;
          options.onHandoff(snap);
          void push(wantsPlayback, true);
        }
      } catch {
        if (videoRuntime.detached?.bookId === pending.bookId) publishDetached(null);
      } finally {
        step('finish_reclaim');
      }
    })();
  }

  if (element instanceof HTMLVideoElement) syncReadingNowPlaying(element, options.meta(), options.rate());
  bindWebNowPlaying(element);
  element.addEventListener('play', onPlay);
  element.addEventListener('playing', onPlay);
  element.addEventListener('pause', onPause);
  element.addEventListener('ended', onEnded);
  element.addEventListener('seeked', onSeeked);
  element.addEventListener('ratechange', onRate);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pagehide', onHide);
  window.addEventListener('pageshow', onVisible);
  window.addEventListener('focus', onFocus);

  let stopResume: Promise<UnlistenFn> | null = null;
  let stopHandoff: Promise<UnlistenFn> | null = null;
  if (isTauriApp()) {
    stopResume = listen('tauri://resumed', () => { void take(); });
    if (isIosRuntime()) {
      stopHandoff = listen<VideoHandoff>('video-background-handoff', (event) => {
        if (iosAudioMaster) {
          if (event.payload) syncMutedVideoPicture(event.payload);
        } else {
          void take();
        }
      });
    }
  }
  const timer = window.setInterval(() => {
    if (iosAudioMaster) return;
    if (!element.paused && !element.ended) {
      wantsPlayback = true;
      videoRuntime.sessionPlayedBookId = options.meta().bookId;
      void push(true);
    }
  }, 1000);
  if (!iosAudioMaster && wantsPlayback) void push(true, true);

  return {
    isNativeAudioMaster: () => iosAudioMaster && phase !== 'closed',
    play: () => {
      if (!iosAudioMaster || phase === 'closed') return;
      const master = videoRuntime.iosNativeMasterState;
      const knownDuration = master?.duration && master.duration > 0
        ? master.duration
        : (Number.isFinite(element.duration) && element.duration > 0 ? element.duration : options.duration());
      let targetPos = performance.now() - lastExplicitSeekAt < 500
        ? lastExplicitSeekTarget
        : (master && master.active && Number.isFinite(master.time) ? master.time : initialTime());
      const restartFromZero = Boolean(master?.ended)
        || (knownDuration > 0 && targetPos >= knownDuration - 0.25);
      if (restartFromZero) {
        targetPos = 0;
        lastExplicitSeekAt = performance.now();
        lastExplicitSeekTarget = 0;
      }
      element.muted = true;
      if (Number.isFinite(targetPos) && Math.abs(element.currentTime - targetPos) > 0.15) {
        element.currentTime = targetPos;
      }
      element.playbackRate = options.rate();
      if (!document.hidden && !videoRuntime.readerPageParked) void element.play().catch(() => {});
      void syncIosMaster(true, { position: targetPos, rate: options.rate(), forceSeek: restartFromZero });
    },
    pause: () => {
      if (!iosAudioMaster || phase === 'closed') return;
      ignorePause = true;
      if (!element.paused) element.pause();
      ignorePause = false;
      void syncIosMaster(false);
    },
    seek: (seconds: number) => {
      if (!iosAudioMaster || phase === 'closed') return;
      const target = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
      lastExplicitSeekAt = performance.now();
      lastExplicitSeekTarget = target;
      element.currentTime = target;
      if (videoRuntime.iosNativeMasterState) {
        videoRuntime.iosNativeMasterState = { ...videoRuntime.iosNativeMasterState, time: target };
      }
      void syncIosMaster(wantsPlayback, { position: target, forceSeek: true });
    },
    setRate: (rate: number) => {
      if (!iosAudioMaster || phase === 'closed') return;
      const applied = Number.isFinite(rate) && rate > 0 ? rate : 1;
      element.defaultPlaybackRate = applied;
      element.playbackRate = applied;
      if (videoRuntime.iosNativeMasterState) {
        videoRuntime.iosNativeMasterState = { ...videoRuntime.iosNativeMasterState, rate: applied };
      }
      void syncIosMaster(wantsPlayback, { rate: applied });
    },
    unbind: () => {
      const phaseBeforeClose = phase;
      step('close');
      window.clearInterval(timer);
      if (videoRuntime.iosNativeMasterBookId === initialBookId) {
        videoRuntime.iosNativeMasterBookId = null;
        videoRuntime.iosNativeMasterState = null;
        videoRuntime.iosNativeMasterParkSync = null;
      }
      if (iosAudioMaster) element.muted = false;
      if (videoRuntime.activeNativeSession === session) {
        videoRuntime.activeNativeSession = 0;
        videoRuntime.activeNativeNotifyPause = null;
      }
      const meta = options.meta();
      const dropped = videoRuntime.discardReadingVideo || videoRuntime.dropBookId === meta.bookId;
      wasDropped = dropped;
      videoRuntime.discardReadingVideo = false;
      if (videoRuntime.dropBookId === meta.bookId) videoRuntime.dropBookId = null;
      if (videoRuntime.sessionPlayedBookId === meta.bookId) videoRuntime.sessionPlayedBookId = null;
      if (videoRuntime.readingVideo === element) {
        videoRuntime.readingVideo = null;
        if (videoRuntime.shownBookId === meta.bookId) videoRuntime.shownBookId = null;
        rememberReadingVideo();
      }
      element.removeEventListener('play', onPlay);
      element.removeEventListener('playing', onPlay);
      element.removeEventListener('pause', onPause);
      element.removeEventListener('ended', onEnded);
      element.removeEventListener('seeked', onSeeked);
      element.removeEventListener('ratechange', onRate);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('focus', onFocus);
      void stopResume?.then((unlisten) => unlisten()).catch(() => {});
      void stopHandoff?.then((unlisten) => unlisten()).catch(() => {});

      const action = shouldDetachOnClose(phaseBeforeClose, dropped);
      if (action === 'none' || action === 'disarm') {
        if (action === 'disarm') void sendNative('disarm', { session });
        clearWebNowPlaying();
        return;
      }
      videoRuntime.desktopLive = false;
      videoRuntime.heldBookId = null;
      videoRuntime.pageBarSession = 0;
      const state = described(clock(), wantsPlayback && !element.ended);
      if (state.playing) {
        claimGlobalPlayback({
          id: 'video-playback',
          stop: pauseDetachedVideoSession,
        });
      }
      publishDetached(state);
      // If arming is still in flight (`defer_to_arm`), its completion handler
      // sends the single detach/disarm with the fresh `detached` state.
      if (action === 'detach') void sendNative('detach', state);
    },
  };
}
