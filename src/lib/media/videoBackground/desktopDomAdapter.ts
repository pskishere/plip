import { claimGlobalPlayback, releaseGlobalPlayback } from '../../audio/globalPlaybackCoordinator';
import { playbackArtwork } from './artwork';
import { sendNative } from './nativeTransport';
import {
  canBackgroundLocalVideo,
  isIosNativeMasterActive,
  playbackTitle,
  publishDetached,
  rememberReadingVideo,
  usesNativeVideoBackground,
  videoRuntime,
} from './state';
import type {
  DetachedVideoSession,
  ParkedVideoRequest,
  ReadingVideoPlacement,
  VideoHandoff,
} from './types';
import { clearWebNowPlaying, publishWebNowPlaying } from './webMediaSession';

/** The element in the floating window, even if this module was reloaded out from under it. */
export function claimReadingVideo(): HTMLVideoElement | null {
  if (videoRuntime.readingVideo?.isConnected) return videoRuntime.readingVideo;
  const found = typeof document === 'undefined'
    ? null
    : document.querySelector('#plip-video-slot video, .plip-video-float video');
  if (!(found instanceof HTMLVideoElement)) return null;
  videoRuntime.readingVideo = found;
  if (!videoRuntime.shownBookId && found.dataset.plipBookId) {
    videoRuntime.shownBookId = found.dataset.plipBookId;
  }
  rememberReadingVideo();
  return found;
}

/**
 * The reading-page window is still the player. Leaving the page keeps that
 * window mounted instead of tearing down playback — including on mobile while
 * the app stays in the foreground.
 */
export function desktopReadingVideoBook(): string | null {
  const video = claimReadingVideo();
  if (!video || !videoRuntime.shownBookId || !video.isConnected) return null;
  if (video.ended) return null;
  if (!(video.currentSrc || video.src)) return null;
  if (video.paused && videoRuntime.sessionPlayedBookId !== videoRuntime.shownBookId && video.currentTime < 0.35) {
    return null;
  }
  if (canBackgroundLocalVideo() && video.paused && videoRuntime.sessionPlayedBookId !== videoRuntime.shownBookId) {
    return null;
  }
  return videoRuntime.shownBookId;
}

/**
 * Remember that this video was playing before the page is hidden.
 * Call it in the click, before React hides the page.
 */
export function armReadingPageHold() {
  const video = claimReadingVideo();
  if (video && !video.paused && !video.ended) videoRuntime.holdPlaying = true;
}

function releaseMoveHold() {
  videoRuntime.moveHoldToken += 1;
  if (videoRuntime.moveHoldVideo && videoRuntime.moveHoldListener) {
    videoRuntime.moveHoldVideo.removeEventListener('pause', videoRuntime.moveHoldListener);
  }
  videoRuntime.moveHoldListener = null;
  videoRuntime.moveHoldVideo = null;
}

function releaseReadingPageHold() {
  videoRuntime.holdPlaying = false;
  videoRuntime.holdToken += 1;
  const video = videoRuntime.readingVideo;
  if (video && videoRuntime.holdListener) {
    video.removeEventListener('pause', videoRuntime.holdListener);
  }
  videoRuntime.holdListener = null;
}

/** Cancel any automatic resume hold when the user explicitly pauses playback. */
export function cancelVideoPlaybackHold() {
  releaseReadingPageHold();
  releaseMoveHold();
}

/** Whether a page-hide or reparenting hold is currently protecting playback from an engine pause. */
export function isVideoPlaybackHeld(): boolean {
  return videoRuntime.holdPlaying || videoRuntime.moveHoldListener !== null;
}

function reparentVideo(video: HTMLVideoElement, parent: HTMLElement) {
  if (video.parentElement === parent) return;
  const movable = parent as HTMLElement & {
    moveBefore?: (node: Node, child: Node | null) => void;
  };
  if (video.isConnected && typeof movable.moveBefore === 'function') {
    try {
      movable.moveBefore(video, null);
      return;
    } catch {
      // Fall back to appendChild if the browser rejects the move.
    }
  }
  parent.appendChild(video);
}

/**
 * The shelf hides the picture, but the element has to keep a layer.
 * visibility:hidden removes that layer and WebKit pauses the video.
 */
export function keepEngineVisible(video: HTMLVideoElement) {
  const float = video.closest('.plip-video-float');
  if (!(float instanceof HTMLElement)) return;
  if (getComputedStyle(float).visibility !== 'hidden') return;
  float.style.setProperty('visibility', 'visible', 'important');
}

function releaseEngineHide() {
  if (typeof document === 'undefined') return;
  const float = document.querySelector('.plip-video-float');
  if (!(float instanceof HTMLElement)) return;
  float.style.removeProperty('visibility');
}

function preservePlaybackAcrossMove(video: HTMLVideoElement, shouldPlay: boolean) {
  releaseMoveHold();
  if (!shouldPlay || video.ended) return;
  const token = ++videoRuntime.moveHoldToken;
  const until = performance.now() + 250;
  const resume = () => {
    if (token !== videoRuntime.moveHoldToken || video.ended) return;
    if (performance.now() > until) {
      releaseMoveHold();
      return;
    }
    if (!video.paused) return;
    keepEngineVisible(video);
    void video.play().catch(() => {});
  };
  videoRuntime.moveHoldVideo = video;
  videoRuntime.moveHoldListener = resume;
  video.addEventListener('pause', resume);
  resume();
  queueMicrotask(resume);
  requestAnimationFrame(resume);
  window.setTimeout(() => {
    if (token === videoRuntime.moveHoldToken) releaseMoveHold();
  }, 260);
}

function settleReadingPageHold() {
  if (!videoRuntime.holdPlaying || !videoRuntime.readerPageParked) return;
  const video = videoRuntime.readingVideo;
  if (!video || video.ended) return;
  const token = ++videoRuntime.holdToken;
  if (videoRuntime.holdListener) {
    video.removeEventListener('pause', videoRuntime.holdListener);
  }
  const until = performance.now() + 1000;
  const kick = () => {
    if (token !== videoRuntime.holdToken || !videoRuntime.holdPlaying || !videoRuntime.readerPageParked || video.ended) {
      return;
    }
    if (performance.now() > until || !video.paused) return;
    keepEngineVisible(video);
    void video.play().catch(() => {});
  };
  videoRuntime.holdListener = kick;
  video.addEventListener('pause', kick);
  kick();
  requestAnimationFrame(kick);
  window.setTimeout(kick, 50);
  window.setTimeout(() => {
    if (token === videoRuntime.holdToken) releaseReadingPageHold();
  }, 1050);
}

export function releaseRetained() {
  const url = videoRuntime.retainedBlob;
  videoRuntime.retainedBlob = null;
  if (!url) return;
  const video = videoRuntime.readingVideo;
  if (video && (video.src === url || video.currentSrc === url)) {
    video.removeAttribute('src');
    video.load();
  }
  URL.revokeObjectURL(url);
}

export function dismissParkedReadingPage() {
  videoRuntime.dismissGeneration += 1;
  videoRuntime.discardReadingVideo = true;
  cancelVideoPlaybackHold();
  const video = videoRuntime.readingVideo;
  const bookId = videoRuntime.shownBookId || videoRuntime.heldBookId || videoRuntime.detached?.bookId || null;
  if (bookId) videoRuntime.dropBookId = bookId;
  if (videoRuntime.sessionPlayedBookId === bookId) videoRuntime.sessionPlayedBookId = null;
  if (usesNativeVideoBackground() && videoRuntime.activeNativeSession) {
    void sendNative('disarm', { session: videoRuntime.activeNativeSession });
  }
  videoRuntime.desktopLive = false;
  videoRuntime.heldBookId = null;
  videoRuntime.pageBarSession = 0;
  videoRuntime.shownBookId = null;
  rememberReadingVideo();
  video?.pause();
  releaseRetained();
  clearWebNowPlaying();
  publishDetached(null);
}

/** The reading page is hidden and its window is the player on the shelf. */
export function setDesktopReaderParked(parked: boolean) {
  if (videoRuntime.readerPageParked === parked) return;
  videoRuntime.readerPageParked = parked;
  if (parked) settleReadingPageHold();
  else {
    releaseReadingPageHold();
    releaseEngineHide();
  }
  videoRuntime.iosNativeMasterParkSync?.(parked);
  videoRuntime.parkedListeners.forEach((listener) => listener(parked));
}

function sourcesMatch(video: HTMLVideoElement, src: string): boolean {
  if (!src) return false;
  const current = video.currentSrc || video.src;
  if (!current) return false;
  if (current === src) return true;
  try {
    return new URL(current).href === new URL(src, window.location.href).href;
  } catch {
    return false;
  }
}

export function hideHeldVideo(video: HTMLVideoElement) {
  video.onclick = null;
  delete video.dataset.plipHeld;
  if (video.style.position !== 'fixed') return;
  video.className = '';
  video.style.cssText = '';
  video.removeAttribute('aria-hidden');
  video.remove();
}

function ensureReadingVideo(): HTMLVideoElement {
  if (!videoRuntime.readingVideo) {
    const video = document.createElement('video');
    video.playsInline = true;
    video.preload = 'auto';
    video.controls = false;
    video.setAttribute('playsinline', '');
    video.addEventListener('ended', () => {
      if (videoRuntime.readerPageParked) {
        dismissParkedReadingPage();
        return;
      }
      videoRuntime.shownBookId = null;
      rememberReadingVideo();
      if (!videoRuntime.desktopLive) return;
      videoRuntime.desktopLive = false;
      videoRuntime.heldBookId = null;
      hideHeldVideo(video);
      publishDetached(null);
      clearWebNowPlaying();
    });
    videoRuntime.readingVideo = video;
    rememberReadingVideo();
  }
  return videoRuntime.readingVideo;
}

/** Sit the picture just above the shelf bar once that bar has been measured. */
export function repositionHeldVideo() {
  const video = videoRuntime.readingVideo;
  if (!video || !videoRuntime.desktopLive || video.style.position !== 'fixed') return;
  const stage = document.querySelector('[style*="--plip-bottom-chrome-height"]');
  const raw = stage instanceof HTMLElement
    ? stage.style.getPropertyValue('--plip-bottom-chrome-height')
    : '';
  const measured = Number.parseFloat(raw);
  if (Number.isFinite(measured) && measured > 0) {
    video.style.bottom = `${measured + 12}px`;
  }
}

function showHeldVideo(video: HTMLVideoElement, shouldPlay = !video.paused && !video.ended) {
  video.onclick = null;
  video.controls = false;
  video.dataset.plipHeld = '1';
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:180px;z-index:0;pointer-events:none;';
  reparentVideo(video, document.body);
  preservePlaybackAcrossMove(video, shouldPlay);
}

/** A naked corner picture is not the player. Drop any leftover one. */
export function clearStrayReadingVideos(keep: HTMLVideoElement | null) {
  for (const node of document.querySelectorAll('body > video')) {
    if (node === keep) continue;
    const el = node as HTMLVideoElement;
    if (el.dataset.plipReading !== '1' && el.style.position !== 'fixed') continue;
    el.pause();
    el.removeAttribute('src');
    el.load();
    el.remove();
  }
}

function showInSlot(video: HTMLVideoElement, slot: HTMLElement, shouldPlay: boolean) {
  video.onclick = null;
  video.controls = false;
  video.playsInline = true;
  video.dataset.plipReading = '1';
  video.dataset.plipPlaybackId = 'video-playback';
  delete video.dataset.plipHeld;
  video.removeAttribute('aria-hidden');
  video.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#000;';
  reparentVideo(video, slot);
  preservePlaybackAcrossMove(video, shouldPlay);
  clearStrayReadingVideos(video);
}

export function placeReadingVideo(slot: HTMLElement, src: string, bookId: string): ReadingVideoPlacement {
  videoRuntime.parkGeneration += 1;
  const video = ensureReadingVideo();
  const sameSource = sourcesMatch(video, src);
  const continuing = videoRuntime.heldBookId === bookId && Boolean(video.currentSrc || video.src);
  const wasPlaying = (sameSource || continuing) && !video.paused && !video.ended;
  const handoffTime = (sameSource || continuing) && video.currentTime > 0.3 ? video.currentTime : null;
  if (!sameSource && !continuing) {
    if (videoRuntime.detached) {
      videoRuntime.desktopLive = false;
      videoRuntime.heldBookId = null;
      publishDetached(null);
    }
    if (videoRuntime.retainedBlob && videoRuntime.retainedBlob !== src) releaseRetained();
    video.src = src;
  }
  showInSlot(video, slot, wasPlaying);
  videoRuntime.shownBookId = bookId;
  video.dataset.plipBookId = bookId;
  rememberReadingVideo();
  if (videoRuntime.heldBookId === bookId || videoRuntime.detached?.bookId === bookId) {
    videoRuntime.desktopLive = false;
    videoRuntime.heldBookId = null;
    publishDetached(null);
  }
  return { video, handoffTime, wasPlaying };
}

export function parkReadingVideo(video: HTMLVideoElement, request: ParkedVideoRequest) {
  const generation = ++videoRuntime.parkGeneration;
  const dropped = videoRuntime.discardReadingVideo || videoRuntime.dropBookId === request.bookId;
  videoRuntime.discardReadingVideo = false;
  if (videoRuntime.dropBookId === request.bookId) videoRuntime.dropBookId = null;
  const keep = !dropped && request.keep && !video.ended;
  if (!keep) {
    cancelVideoPlaybackHold();
    video.pause();
    hideHeldVideo(video);
    if (videoRuntime.heldBookId === request.bookId) videoRuntime.heldBookId = null;
    if (videoRuntime.shownBookId === request.bookId) {
      videoRuntime.shownBookId = null;
      rememberReadingVideo();
    }
    queueMicrotask(() => {
      if (generation !== videoRuntime.parkGeneration) return;
      if (videoRuntime.detached?.bookId === request.bookId) publishDetached(null);
      clearWebNowPlaying();
    });
    return;
  }
  const src = video.currentSrc || video.src;
  if (src.startsWith('blob:')) {
    if (videoRuntime.retainedBlob && videoRuntime.retainedBlob !== src) {
      URL.revokeObjectURL(videoRuntime.retainedBlob);
    }
    videoRuntime.retainedBlob = src;
  }
  videoRuntime.heldBookId = request.bookId;
  const shouldKeepPlaying = request.playing && !video.ended;
  showHeldVideo(video, shouldKeepPlaying);
  if (shouldKeepPlaying) {
    const pauseParked = () => {
      cancelVideoPlaybackHold();
      video.pause();
      const live = videoRuntime.detached;
      if (live && live.playing) {
        publishDetached({
          ...live,
          playing: false,
          position: Number.isFinite(video.currentTime) ? video.currentTime : live.position,
        });
      }
      releaseGlobalPlayback('video-playback', pauseParked);
    };
    claimGlobalPlayback({
      id: 'video-playback',
      keepElement: video,
      stop: pauseParked,
    });
  }
  queueMicrotask(() => {
    if (generation !== videoRuntime.parkGeneration) return;
    const session: DetachedVideoSession = {
      bookId: request.bookId,
      title: playbackTitle(request.title, request.subtitle),
      author: request.author,
      subtitle: request.subtitle,
      coverDataUrl: playbackArtwork(video, request.bookId, request.coverDataUrl),
      privateBook: request.privateBook,
      position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : request.duration,
      rate: request.rate > 0 ? request.rate : (video.playbackRate || 1),
      playing: request.playing && !video.ended,
      session: ++videoRuntime.nextSession,
    };
    videoRuntime.desktopLive = true;
    publishDetached(session);
    publishWebNowPlaying(session);
    requestAnimationFrame(() => repositionHeldVideo());
  });
}

export function showReadingPageBar(meta: {
  bookId: string;
  title: string;
  author: string;
  subtitle: string;
  coverDataUrl?: string;
  privateBook: boolean;
}) {
  const video = claimReadingVideo();
  if (!video) return;
  if (!videoRuntime.shownBookId) {
    videoRuntime.shownBookId = meta.bookId;
    video.dataset.plipBookId = meta.bookId;
    rememberReadingVideo();
  }
  if (videoRuntime.shownBookId !== meta.bookId) return;
  if (video.ended || !(video.currentSrc || video.src)) return;
  videoRuntime.heldBookId = meta.bookId;
  const master = isIosNativeMasterActive() && videoRuntime.iosNativeMasterBookId === meta.bookId
    ? videoRuntime.iosNativeMasterState
    : null;
  const duration = master && master.duration && master.duration > 0
    ? master.duration
    : (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0);
  const session: DetachedVideoSession = {
    bookId: meta.bookId,
    title: playbackTitle(meta.title, meta.subtitle),
    author: meta.author,
    subtitle: meta.subtitle,
    coverDataUrl: playbackArtwork(video, meta.bookId, meta.coverDataUrl),
    privateBook: meta.privateBook,
    position: master && Number.isFinite(master.time)
      ? master.time
      : (Number.isFinite(video.currentTime) ? video.currentTime : 0),
    duration,
    rate: master && master.rate > 0 ? master.rate : (video.playbackRate > 0 ? video.playbackRate : 1),
    playing: master ? Boolean(master.playing) : (videoRuntime.holdPlaying || (!video.paused && !video.ended)),
    session: master && videoRuntime.activeNativeSession > 0
      ? videoRuntime.activeNativeSession
      : ++videoRuntime.nextSession,
  };
  videoRuntime.pageBarSession = session.session;
  videoRuntime.desktopLive = true;
  publishDetached(session);
}

export function hideReadingPageBar() {
  if (!videoRuntime.pageBarSession || videoRuntime.detached?.session !== videoRuntime.pageBarSession) {
    videoRuntime.pageBarSession = 0;
    return;
  }
  videoRuntime.pageBarSession = 0;
  videoRuntime.desktopLive = false;
  videoRuntime.heldBookId = null;
  publishDetached(null);
}

export function readDesktop(): VideoHandoff | null {
  const video = claimReadingVideo();
  if (!video || !videoRuntime.desktopLive) return null;
  if (video.ended) {
    return { active: false, playing: false, time: video.currentTime, rate: video.playbackRate, duration: video.duration };
  }
  return {
    active: true,
    playing: !video.paused,
    time: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    rate: video.playbackRate > 0 ? video.playbackRate : 1,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
  };
}

export function applyDesktop(
  kind: 'sync' | 'detach' | 'disarm',
  session: DetachedVideoSession | { session: number },
) {
  const video = claimReadingVideo();
  if (kind === 'disarm') {
    cancelVideoPlaybackHold();
    videoRuntime.desktopLive = false;
    videoRuntime.heldBookId = null;
    videoRuntime.shownBookId = null;
    rememberReadingVideo();
    video?.pause();
    if (video) hideHeldVideo(video);
    clearWebNowPlaying();
    releaseRetained();
    releaseGlobalPlayback('video-playback');
    return;
  }
  if (!video || !('position' in session)) {
    if ('playing' in session && session.playing && videoRuntime.detached?.session === session.session) {
      publishDetached({ ...videoRuntime.detached, playing: false });
    }
    return;
  }
  const sameBook = !video.dataset.plipBookId
    || video.dataset.plipBookId === session.bookId
    || videoRuntime.shownBookId === session.bookId
    || videoRuntime.heldBookId === session.bookId;
  if (!videoRuntime.desktopLive && !sameBook) {
    if (session.playing && videoRuntime.detached?.session === session.session) {
      publishDetached({ ...videoRuntime.detached, playing: false });
    }
    return;
  }
  videoRuntime.desktopLive = true;
  videoRuntime.desktopApplying = true;
  const applyToken = ++videoRuntime.desktopApplyToken;
  keepEngineVisible(video);
  if (Math.abs(video.currentTime - session.position) > 0.45) video.currentTime = session.position;
  if (session.rate > 0 && Math.abs(video.playbackRate - session.rate) > 0.01) video.playbackRate = session.rate;
  let settled: Promise<void> = Promise.resolve();
  if (session.playing) {
    const pauseDesktopSession = () => {
      cancelVideoPlaybackHold();
      videoRuntime.activeNativeNotifyPause?.();
      video.pause();
      const live = videoRuntime.detached;
      if (live && live.playing) {
        publishDetached({
          ...live,
          playing: false,
          position: Number.isFinite(video.currentTime) ? video.currentTime : live.position,
        });
      }
      releaseGlobalPlayback('video-playback', pauseDesktopSession);
    };
    claimGlobalPlayback({
      id: 'video-playback',
      keepElement: video,
      stop: pauseDesktopSession,
    });
    settled = video.play().then(() => {
      if (applyToken !== videoRuntime.desktopApplyToken) return;
      const live = videoRuntime.detached;
      if (!live || live.session !== session.session || !live.playing || !video.paused) return;
      publishDetached({
        ...live,
        playing: false,
        position: Number.isFinite(video.currentTime) ? video.currentTime : live.position,
      });
    }, () => {
      if (applyToken !== videoRuntime.desktopApplyToken || !video.paused) return;
      const live = videoRuntime.detached;
      if (!live || live.session !== session.session) return;
      publishDetached({
        ...live,
        playing: false,
        position: Number.isFinite(video.currentTime) ? video.currentTime : live.position,
      });
    });
  } else {
    cancelVideoPlaybackHold();
    videoRuntime.activeNativeNotifyPause?.();
    video.pause();
  }
  publishWebNowPlaying(session);
  const release = () => {
    if (applyToken === videoRuntime.desktopApplyToken) videoRuntime.desktopApplying = false;
  };
  void settled.finally(release);
  window.setTimeout(release, 1500);
}

/** Hide a corner picture left on the shelf by an older build. Playback stays. */
export function concealCornerPlayers() {
  if (typeof document === 'undefined') return;
  for (const node of document.querySelectorAll('body > video')) {
    const el = node as HTMLVideoElement;
    if (el.dataset.plipReading !== '1' && el.style.position !== 'fixed') continue;
    videoRuntime.readingVideo = el;
    if (!videoRuntime.shownBookId && el.dataset.plipBookId) {
      videoRuntime.shownBookId = el.dataset.plipBookId;
    }
    rememberReadingVideo();
    showHeldVideo(el);
    const bookId = videoRuntime.shownBookId;
    if (!bookId || el.ended || !(el.currentSrc || el.src)) continue;
    showReadingPageBar({
      bookId,
      title: el.title || '',
      author: '',
      subtitle: '',
      privateBook: false,
    });
  }
}
