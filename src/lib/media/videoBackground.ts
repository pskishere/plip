import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../native/tauriBridge';

/**
 * Local video keeps playing after the WebView can no longer play it.
 *
 * On a phone the system suspends the WebView element as soon as the app
 * backgrounds, so the playhead is handed to a native player. On the desktop
 * the element itself survives: it is not owned by the reader, and leaving the
 * page only parks it. Either way the in-app bar reads the same session.
 * A streaming YouTube embed has no local file, so it cannot make this handoff.
 */
export function canBackgroundLocalVideo(): boolean {
  return isTauriApp() && (isIosRuntime() || isAndroidRuntime());
}

/** The phone path. Desktop keeps the same element instead of a native player. */
function usesNativeVideoBackground(): boolean {
  return canBackgroundLocalVideo();
}

export interface VideoHandoff {
  active: boolean;
  playing: boolean;
  time: number;
  rate: number;
  duration?: number;
  ended?: boolean;
  unsupported?: boolean;
}

export interface LocalVideoBackgroundHandle {
  unbind: () => void;
  /** True while iOS native AVPlayer continuously owns audio and WebView <video> is muted picture-only. */
  isNativeAudioMaster: () => boolean;
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  setRate: (rate: number) => void;
}

interface VideoMeta {
  bookId: string;
  title: string;
  author: string;
  subtitle: string;
  coverDataUrl?: string;
  privateBook: boolean;
}

/** What the in-app bar shows after the reader has closed. */
export interface DetachedVideoSession {
  bookId: string;
  title: string;
  author: string;
  subtitle: string;
  coverDataUrl?: string;
  privateBook: boolean;
  position: number;
  duration: number;
  rate: number;
  playing: boolean;
  session: number;
}

interface AndroidBridge {
  arm(json: string): boolean;
  sync(json: string): void;
  detach(json: string): void;
  disarm(session: number): void;
  takeover(): string;
  status(): string;
}

interface Clock {
  session: number;
  position: number;
  rate: number;
  duration: number;
  subtitle: string;
}

let nextSession = 0;
/** Monotonic generation solely for `bindLocalVideoBackground` instances, independent of UI bar sessions. */
let latestBindGeneration = 0;
let detached: DetachedVideoSession | null = null;
let detachedAt = 0;
let pollTimer: number | null = null;

/**
 * Hot reload replaces this module but not the element already in the window,
 * and not the shelf's subscription. Keep both on the page so the bar still
 * hears the player it can see.
 */
interface DesktopVideoRuntime {
  listeners: Set<(session: DetachedVideoSession | null) => void>;
  readingVideo: HTMLVideoElement | null;
  shownBookId: string | null;
  /** The shelf session. A reload drops the module bindings but not this object. */
  detached: DetachedVideoSession | null;
  desktopLive: boolean;
}
const desktopVideoRuntime: DesktopVideoRuntime = (() => {
  const host = globalThis as typeof globalThis & { __plipDesktopVideo?: DesktopVideoRuntime };
  host.__plipDesktopVideo ??= {
    listeners: new Set(),
    readingVideo: null,
    shownBookId: null,
    detached: null,
    desktopLive: false,
  };
  return host.__plipDesktopVideo;
})();
const listeners = desktopVideoRuntime.listeners;

/**
 * One element for the whole desktop session. The reader borrows it; leaving
 * the page parks it on the body so playback is not torn down with the route.
 */
let readingVideo: HTMLVideoElement | null = desktopVideoRuntime.readingVideo;
/** The parked element is what the bar controls. False while the reader shows it. */
let desktopLive = desktopVideoRuntime.desktopLive ?? false;
// A hot reload constructs this module again. The bar is still on screen, holding
// the session it was given, so take that session back or its play button no-ops.
detached = desktopVideoRuntime.detached ?? null;
/** Book whose element is parked, set synchronously so a remount can reclaim it. */
let heldBookId: string | null = null;
/** Book the shared element is showing inside the reading-page window. */
let shownBookId: string | null = desktopVideoRuntime.shownBookId;

function rememberReadingVideo() {
  desktopVideoRuntime.readingVideo = readingVideo;
  desktopVideoRuntime.shownBookId = shownBookId;
}

/** The element in the floating window, even if this module was reloaded out from under it. */
function claimReadingVideo(): HTMLVideoElement | null {
  if (readingVideo?.isConnected) return readingVideo;
  const found = typeof document === 'undefined'
    ? null
    : document.querySelector('#plip-video-slot video, .plip-video-float video');
  if (!(found instanceof HTMLVideoElement)) return null;
  readingVideo = found;
  if (!shownBookId && found.dataset.plipBookId) shownBookId = found.dataset.plipBookId;
  rememberReadingVideo();
  return found;
}
/** Blob URL the reader must not revoke while the parked element still plays it. */
let retainedBlob: string | null = null;
/** Bumps on every park and place, so a remount cancels the park it just undid. */
let parkGeneration = 0;
let desktopApplying = false;
let desktopApplyToken = 0;

export function retainedMediaUrl(): string | null {
  return retainedBlob;
}

/**
 * The reading-page window is still the player. Leaving the page keeps that
 * window mounted instead of tearing down playback — including on mobile while
 * the app stays in the foreground, so returning to the bookshelf never pauses
 * for a native player cold start. Native handoff still runs on OS backgrounding
 * or if another book replaces the parked reader.
 */
export function desktopReadingVideoBook(): string | null {
  const video = claimReadingVideo();
  if (!video || !shownBookId || !video.isConnected) return null;
  if (video.ended) return null;
  if (!(video.currentSrc || video.src)) return null;
  if (video.paused && sessionPlayedBookId !== shownBookId && video.currentTime < 0.35) return null;
  if (canBackgroundLocalVideo() && video.paused && sessionPlayedBookId !== shownBookId) return null;
  return shownBookId;
}

/** Tapping the parked picture opens the book. The bar sets this. */
export function setDetachedVideoOpener(opener: ((bookId: string) => void) | null) {
  // The shelf bar opens the book. There is no second picture to tap.
  void opener;
}

let readerPageParked = false;
const parkedListeners = new Set<(parked: boolean) => void>();
/**
 * Playback the user had going at the moment they left. Hiding the page can
 * pause the element after that, and the pause is not theirs.
 */
let holdPlaying = false;
let holdToken = 0;
let holdListener: (() => void) | null = null;
/** Short-lived guard against WebKit auto-pausing a <video> when reparented via appendChild. */
let moveHoldToken = 0;
let moveHoldListener: (() => void) | null = null;
let moveHoldVideo: HTMLVideoElement | null = null;
/** Stop (or the video ending) may close the parked page. Hiding the bar must not. */
let dismissGeneration = 0;
let seenDismiss = 0;
/** The next unmount is a stop, not a handoff, so the element is not kept in a corner. */
let discardReadingVideo = false;
/** This book was replaced by another video. Its unmount must not leave it playing. */
let dropBookId: string | null = null;
/** Book that actually entered playback during this open, so merely opening a resumed video doesn't park it. */
let sessionPlayedBookId: string | null = null;
/** Live native background session armed for the currently mounted mobile reading video. */
let activeNativeSession = 0;
/** Immediately sync a user-initiated mini-bar pause to the armed mobile native session. */
let activeNativeNotifyPause: (() => void) | null = null;
/** Active iOS native-audio-master state (AVPlayer owns audio continuously; <video> renders muted picture). */
let iosNativeMasterBookId: string | null = null;
let iosNativeMasterState: VideoHandoff | null = null;
let iosNativeMasterParkSync: ((parked: boolean) => void) | null = null;

function isIosNativeMasterActive(): boolean {
  return iosNativeMasterBookId !== null;
}

function isDomControlledSession(): boolean {
  if (isIosNativeMasterActive()) return false;
  return !usesNativeVideoBackground() || readerPageParked;
}

/**
 * Remember that this video was playing before the page is hidden.
 * Call it in the click, before React hides the page: the browser can pause
 * the element while applying that hide, and by then `paused` is already true.
 */
export function armReadingPageHold() {
  const video = claimReadingVideo();
  if (video && !video.paused && !video.ended) holdPlaying = true;
}

function releaseMoveHold() {
  moveHoldToken += 1;
  if (moveHoldVideo && moveHoldListener) {
    moveHoldVideo.removeEventListener('pause', moveHoldListener);
  }
  moveHoldListener = null;
  moveHoldVideo = null;
}

/** Cancel any automatic resume hold when the user explicitly pauses playback. */
export function cancelVideoPlaybackHold() {
  releaseReadingPageHold();
  releaseMoveHold();
}

/** Whether a page-hide or reparenting hold is currently protecting playback from an engine pause. */
export function isVideoPlaybackHeld(): boolean {
  return holdPlaying || moveHoldListener !== null;
}

function releaseReadingPageHold() {
  holdPlaying = false;
  holdToken += 1;
  const video = readingVideo;
  if (video && holdListener) video.removeEventListener('pause', holdListener);
  holdListener = null;
}

/**
 * Move a playing <video> without tearing down its media pipeline where supported.
 * `Element.prototype.moveBefore` preserves playback atomically; older WebKit
 * builds fall back to `appendChild`, which can fire an automatic pause.
 */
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

/** Resume immediately if DOM reparenting triggered a browser-internal pause. */
function preservePlaybackAcrossMove(video: HTMLVideoElement, shouldPlay: boolean) {
  releaseMoveHold();
  if (!shouldPlay || video.ended) return;
  const token = ++moveHoldToken;
  const until = performance.now() + 250;
  const resume = () => {
    if (token !== moveHoldToken || video.ended) return;
    if (performance.now() > until) {
      releaseMoveHold();
      return;
    }
    if (!video.paused) return;
    keepEngineVisible(video);
    void video.play().catch(() => {});
  };
  moveHoldVideo = video;
  moveHoldListener = resume;
  video.addEventListener('pause', resume);
  resume();
  queueMicrotask(resume);
  requestAnimationFrame(resume);
  window.setTimeout(() => {
    if (token === moveHoldToken) releaseMoveHold();
  }, 260);
}

/**
 * The shelf hides the picture, but the element has to keep a layer.
 * visibility:hidden removes that layer and WebKit pauses the video; a play()
 * from the bar is then interrupted before a frame, so the click looks dead.
 */
function keepEngineVisible(video: HTMLVideoElement) {
  const float = video.closest('.plip-video-float');
  if (!(float instanceof HTMLElement)) return;
  if (getComputedStyle(float).visibility !== 'hidden') return;
  float.style.setProperty('visibility', 'visible', 'important');
}

/** Drop a shelf-only hide once the reading page is on screen again. */
function releaseEngineHide() {
  if (typeof document === 'undefined') return;
  const float = document.querySelector('.plip-video-float');
  if (!(float instanceof HTMLElement)) return;
  float.style.removeProperty('visibility');
}

/** Start the element again if hiding the page paused it. A user pause cancels this. */
function settleReadingPageHold() {
  if (!holdPlaying || !readerPageParked) return;
  const video = readingVideo;
  if (!video || video.ended) return;
  const token = ++holdToken;
  if (holdListener) video.removeEventListener('pause', holdListener);
  const until = performance.now() + 1000;
  const kick = () => {
    if (token !== holdToken || !holdPlaying || !readerPageParked || video.ended) return;
    if (performance.now() > until || !video.paused) return;
    keepEngineVisible(video);
    void video.play().catch(() => {});
  };
  holdListener = kick;
  video.addEventListener('pause', kick);
  kick();
  requestAnimationFrame(kick);
  window.setTimeout(kick, 50);
}

/** The shelf bar was closed by the user, or the video finished. One close, then it reports false. */
export function takeParkedReaderClose(): boolean {
  if (dismissGeneration === seenDismiss) return false;
  seenDismiss = dismissGeneration;
  return true;
}

function dismissParkedReadingPage() {
  dismissGeneration += 1;
  discardReadingVideo = true;
  cancelVideoPlaybackHold();
  const video = readingVideo;
  const bookId = shownBookId || heldBookId || detached?.bookId || null;
  if (bookId) dropBookId = bookId;
  if (sessionPlayedBookId === bookId) sessionPlayedBookId = null;
  if (usesNativeVideoBackground() && activeNativeSession) {
    void sendNative('disarm', { session: activeNativeSession });
  }
  desktopLive = false;
  heldBookId = null;
  pageBarSession = 0;
  shownBookId = null;
  rememberReadingVideo();
  video?.pause();
  clearWebNowPlaying();
  publish(null);
}

/** The reading page is hidden and its window is the player on the shelf. */
export function setDesktopReaderParked(parked: boolean) {
  if (readerPageParked === parked) return;
  readerPageParked = parked;
  if (parked) settleReadingPageHold();
  else {
    releaseReadingPageHold();
    releaseEngineHide();
  }
  iosNativeMasterParkSync?.(parked);
  parkedListeners.forEach((listener) => listener(parked));
}

export function subscribeDesktopReaderParked(listener: (parked: boolean) => void) {
  parkedListeners.add(listener);
  return () => parkedListeners.delete(listener);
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

function ensureReadingVideo(): HTMLVideoElement {
  if (!readingVideo) {
    const video = document.createElement('video');
    video.playsInline = true;
    video.preload = 'auto';
    video.controls = false;
    video.setAttribute('playsinline', '');
    video.addEventListener('ended', () => {
      if (readerPageParked) {
        dismissParkedReadingPage();
        return;
      }
      shownBookId = null;
      rememberReadingVideo();
      if (!desktopLive) return;
      desktopLive = false;
      heldBookId = null;
      hideHeldVideo(video);
      publish(null);
      clearWebNowPlaying();
    });
    readingVideo = video;
    rememberReadingVideo();
  }
  return readingVideo;
}

function hideHeldVideo(video: HTMLVideoElement) {
  video.onclick = null;
  delete video.dataset.plipHeld;
  // The reading-page window is the player. Taking that element out of the
  // document stops it. Only the old corner thumbnail is removed here.
  if (video.style.position !== 'fixed') return;
  video.className = '';
  video.style.cssText = '';
  video.removeAttribute('aria-hidden');
  video.remove();
}

/** Sit the picture just above the shelf bar once that bar has been measured. */
export function repositionHeldVideo() {
  const video = readingVideo;
  // Only the corner thumbnail is positioned. The reading-page window keeps its
  // own box; moving it would pull the picture out of that window.
  if (!video || !desktopLive || video.style.position !== 'fixed') return;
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
  // The shelf bar is the way back. Keep the element at opacity: 1 behind #root
  // (z-index: 1) so WebKit never culls its compositing layer and pauses playback.
  video.onclick = null;
  video.controls = false;
  video.dataset.plipHeld = '1';
  video.setAttribute('aria-hidden', 'true');
  video.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:180px;z-index:0;pointer-events:none;';
  reparentVideo(video, document.body);
  preservePlaybackAcrossMove(video, shouldPlay);
}

/** Hide a corner picture left on the shelf by an older build. Playback stays. */
function concealCornerPlayers() {
  if (typeof document === 'undefined') return;
  for (const node of document.querySelectorAll('body > video')) {
    const el = node as HTMLVideoElement;
    if (el.dataset.plipReading !== '1' && el.style.position !== 'fixed') continue;
    readingVideo = el;
    if (!shownBookId && el.dataset.plipBookId) shownBookId = el.dataset.plipBookId;
    rememberReadingVideo();
    showHeldVideo(el);
    const bookId = shownBookId;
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

function showInSlot(video: HTMLVideoElement, slot: HTMLElement, shouldPlay: boolean) {
  video.onclick = null;
  video.controls = false;
  video.playsInline = true;
  video.dataset.plipReading = '1';
  delete video.dataset.plipHeld;
  video.removeAttribute('aria-hidden');
  video.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#000;';
  reparentVideo(video, slot);
  preservePlaybackAcrossMove(video, shouldPlay);
  clearStrayReadingVideos(video);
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

function releaseRetained() {
  const url = retainedBlob;
  retainedBlob = null;
  if (!url) return;
  const video = readingVideo;
  if (video && (video.src === url || video.currentSrc === url)) {
    video.removeAttribute('src');
    video.load();
  }
  URL.revokeObjectURL(url);
}

export interface ReadingVideoPlacement {
  video: HTMLVideoElement;
  /** Playhead already on the element, so the reader must not jump back to the saved progress. */
  handoffTime: number | null;
  /** Whether playback was active right before reclaiming the element into the slot. */
  wasPlaying: boolean;
}

/**
 * Put the shared element in the reader slot.
 *
 * The same element comes back from the shelf still playing. Resetting its
 * source would stop it and ask for a new gesture, so a live handoff keeps
 * the source it already has.
 */
export function placeReadingVideo(slot: HTMLElement, src: string, bookId: string): ReadingVideoPlacement {
  parkGeneration += 1;
  const video = ensureReadingVideo();
  const sameSource = sourcesMatch(video, src);
  const continuing = heldBookId === bookId && Boolean(video.currentSrc || video.src);
  const wasPlaying = (sameSource || continuing) && !video.paused && !video.ended;
  const handoffTime = (sameSource || continuing) && video.currentTime > 0.3 ? video.currentTime : null;
  if (!sameSource && !continuing) {
    if (detached) {
      desktopLive = false;
      heldBookId = null;
      publish(null);
    }
    video.src = src;
  }
  showInSlot(video, slot, wasPlaying);
  shownBookId = bookId;
  video.dataset.plipBookId = bookId;
  rememberReadingVideo();
  if (heldBookId === bookId || detached?.bookId === bookId) {
    desktopLive = false;
    heldBookId = null;
    publish(null);
  }
  return { video, handoffTime, wasPlaying };
}

export interface ParkedVideoRequest {
  keep: boolean;
  bookId: string;
  title: string;
  author: string;
  subtitle: string;
  coverDataUrl?: string;
  privateBook: boolean;
  rate: number;
  duration: number;
  playing: boolean;
}

/**
 * Lift the element out of the reader before React deletes the slot.
 *
 * The move is synchronous: deleting the slot pauses and drops the element.
 * Publishing the bar waits a task, so a strict-mode remount can cancel it.
 */
export function parkReadingVideo(video: HTMLVideoElement, request: ParkedVideoRequest) {
  const generation = ++parkGeneration;
  const dropped = discardReadingVideo || dropBookId === request.bookId;
  discardReadingVideo = false;
  if (dropBookId === request.bookId) dropBookId = null;
  const keep = !dropped && request.keep && !video.ended;
  if (!keep) {
    cancelVideoPlaybackHold();
    video.pause();
    hideHeldVideo(video);
    if (heldBookId === request.bookId) heldBookId = null;
    if (shownBookId === request.bookId) {
      shownBookId = null;
      rememberReadingVideo();
    }
    queueMicrotask(() => {
      if (generation !== parkGeneration) return;
      if (detached?.bookId === request.bookId) publish(null);
      clearWebNowPlaying();
    });
    return;
  }
  const src = video.currentSrc || video.src;
  if (src.startsWith('blob:')) retainedBlob = src;
  heldBookId = request.bookId;
  showHeldVideo(video, request.playing && !video.ended);
  queueMicrotask(() => {
    if (generation !== parkGeneration) return;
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
      session: ++nextSession,
    };
    desktopLive = true;
    publish(session);
    // The reading page already published this element. Leaving only moves it,
    // so the system card is left alone unless the frame was not ready yet.
    publishWebNowPlaying(session);
    requestAnimationFrame(() => repositionHeldVideo());
  });
}

/** Session id of the shelf bar shown while the reading page is only hidden. */
let pageBarSession = 0;

/**
 * Show the shelf bar for the reading-page player without moving that player.
 * The picture stays in the floating window; the bar is only the way back.
 */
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
  // A reload drops the book id but leaves the element in the window.
  if (!shownBookId) {
    shownBookId = meta.bookId;
    video.dataset.plipBookId = meta.bookId;
    rememberReadingVideo();
  }
  if (shownBookId !== meta.bookId) return;
  if (video.ended || !(video.currentSrc || video.src)) return;
  heldBookId = meta.bookId;
  const master = isIosNativeMasterActive() && iosNativeMasterBookId === meta.bookId ? iosNativeMasterState : null;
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
    position: master && Number.isFinite(master.time) ? master.time : (Number.isFinite(video.currentTime) ? video.currentTime : 0),
    duration,
    rate: master && master.rate > 0 ? master.rate : (video.playbackRate > 0 ? video.playbackRate : 1),
    // Hiding the page can pause the element before this runs. The click already
    // recorded that it was playing, and the hold starts it again.
    playing: master ? Boolean(master.playing) : (holdPlaying || (!video.paused && !video.ended)),
    session: master && activeNativeSession > 0 ? activeNativeSession : ++nextSession,
  };
  pageBarSession = session.session;
  desktopLive = true;
  publish(session);
}

/** Drop the shelf bar when the reading page is on screen again. The player stays. */
export function hideReadingPageBar() {
  if (!pageBarSession || detached?.session !== pageBarSession) {
    pageBarSession = 0;
    return;
  }
  pageBarSession = 0;
  desktopLive = false;
  heldBookId = null;
  publish(null);
}

function readDesktop(): VideoHandoff | null {
  const video = claimReadingVideo();
  if (!video || !desktopLive) return null;
  if (video.ended) return { active: false, playing: false, time: video.currentTime, rate: video.playbackRate, duration: video.duration };
  return {
    active: true,
    playing: !video.paused,
    time: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    rate: video.playbackRate > 0 ? video.playbackRate : 1,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
  };
}

function applyDesktop(kind: 'sync' | 'detach' | 'disarm', session: DetachedVideoSession | { session: number }) {
  const video = claimReadingVideo();
  if (kind === 'disarm') {
    cancelVideoPlaybackHold();
    desktopLive = false;
    heldBookId = null;
    shownBookId = null;
    rememberReadingVideo();
    video?.pause();
    if (video) hideHeldVideo(video);
    clearWebNowPlaying();
    releaseRetained();
    return;
  }
  if (!video || !('position' in session)) {
    // The bar already flipped to pause. With no element there is nothing to play.
    if ('playing' in session && session.playing && detached?.session === session.session) {
      publish({ ...detached, playing: false });
    }
    return;
  }
  const sameBook = !video.dataset.plipBookId
    || video.dataset.plipBookId === session.bookId
    || shownBookId === session.bookId
    || heldBookId === session.bookId;
  // The bar can still be on screen after a reload cleared `desktopLive`. The
  // element in the window is the one the click has to reach.
  if (!desktopLive && !sameBook) {
    if (session.playing && detached?.session === session.session) {
      publish({ ...detached, playing: false });
    }
    return;
  }
  desktopLive = true;
  desktopApplying = true;
  const applyToken = ++desktopApplyToken;
  keepEngineVisible(video);
  if (Math.abs(video.currentTime - session.position) > 0.45) video.currentTime = session.position;
  if (session.rate > 0 && Math.abs(video.playbackRate - session.rate) > 0.01) video.playbackRate = session.rate;
  let settled: Promise<void> = Promise.resolve();
  if (session.playing) {
    // play() rejects, or WebKit pauses a layer-less element in the same turn.
    // Either way the promise settles before the bar is allowed to trust `paused`.
    settled = video.play().then(() => {
      if (applyToken !== desktopApplyToken) return;
      const live = detached;
      if (!live || live.session !== session.session || !live.playing || !video.paused) return;
      publish({
        ...live,
        playing: false,
        position: Number.isFinite(video.currentTime) ? video.currentTime : live.position,
      });
    }, () => {
      // A seek can reject the promise even though playback continues. Only a
      // video that is still paused was actually refused.
      if (applyToken !== desktopApplyToken || !video.paused) return;
      const live = detached;
      if (!live || live.session !== session.session) return;
      publish({
        ...live,
        playing: false,
        position: Number.isFinite(video.currentTime) ? video.currentTime : live.position,
      });
    });
  } else {
    // A pause from the bar is the user. Don't start the video back up.
    cancelVideoPlaybackHold();
    activeNativeNotifyPause?.();
    video.pause();
  }
  publishWebNowPlaying(session);
  const release = () => {
    if (applyToken === desktopApplyToken) desktopApplying = false;
  };
  void settled.finally(release);
  window.setTimeout(release, 1500);
}

/** The lock screen must name the video. A blank title falls back to the chapter. */
function playbackTitle(title: string, subtitle: string): string {
  const name = title.trim();
  if (name) return name;
  return subtitle.trim();
}

const MAX_FRAME_CACHE = 24;
const frameCache = new Map<string, string>();
const frameSizes = new Map<string, string>();
const taintedFrameBooks = new Set<string>();

function storeFrame(bookId: string, url: string, size: string) {
  if (frameCache.has(bookId)) frameCache.delete(bookId);
  frameCache.set(bookId, url);
  frameSizes.set(bookId, size);
  while (frameCache.size > MAX_FRAME_CACHE) {
    const oldest = frameCache.keys().next().value;
    if (oldest === undefined) break;
    frameCache.delete(oldest);
    frameSizes.delete(oldest);
    fileFrameAsked.delete(oldest);
    taintedFrameBooks.delete(oldest);
  }
}

/**
 * One still from this element. The system card was showing the book cover,
 * which is a different picture, so the card looked like another player.
 *
 * A `plipmedia` video taints the canvas, and with no still the card shows the
 * app icon. The file itself can still spare one frame.
 */
function videoFrame(video: HTMLVideoElement, bookId: string): string | undefined {
  const cached = frameCache.get(bookId);
  if (cached) return cached;
  const captured = captureElementFrame(video, bookId);
  if (captured) return captured;
  requestFileFrame(video, bookId);
  return undefined;
}

function captureElementFrame(video: HTMLVideoElement, bookId: string): string | undefined {
  if (!video.videoWidth || !video.videoHeight || taintedFrameBooks.has(bookId)) return undefined;
  const src = video.currentSrc || video.src;
  // Custom-scheme `plipmedia://` videos are cross-origin to `tauri://localhost`
  // and always taint the canvas; skipping drawImage avoids forcing synchronous
  // GPU VideoToolbox frame readbacks on every sync tick and back transition.
  if (src.startsWith('plipmedia:') || src.includes('plipmedia.localhost')) {
    taintedFrameBooks.add(bookId);
    return undefined;
  }
  try {
    const canvas = document.createElement('canvas');
    const longest = Math.max(video.videoWidth, video.videoHeight);
    const scale = Math.min(1, 512 / longest);
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    // A black frame is what the card showed when the picture was not ready.
    // Leave it uncached so the next tick can take a real one.
    if (!frameHasPicture(context, canvas.width, canvas.height)) return undefined;
    const url = canvas.toDataURL('image/jpeg', 0.72);
    storeFrame(bookId, url, `${canvas.width}x${canvas.height}`);
    return url;
  } catch {
    taintedFrameBooks.add(bookId);
    return undefined;
  }
}

const fileFrameAsked = new Set<string>();

function requestFileFrame(video: HTMLVideoElement, bookId: string) {
  if (usesNativeVideoBackground()) return;
  if (fileFrameAsked.has(bookId)) return;
  if (!video.videoWidth || !video.videoHeight) return;
  if (video.currentTime < 0.35 && !video.paused) return;
  fileFrameAsked.add(bookId);
  const seconds = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke<string>('video_now_playing_frame', { bookId, seconds }))
    .then((url) => {
      if (!url.startsWith('data:image/')) return;
      storeFrame(bookId, url, '512x512');
      if (detached?.bookId === bookId && detached.coverDataUrl !== url) {
        const updated = { ...detached, coverDataUrl: url };
        publish(updated);
        publishWebNowPlaying(updated);
      }
    })
    .catch(() => {
      // One miss leaves the app icon. Asking on every tick would decode the
      // file again and again.
    });
}

/** Prefer a captured frame from the video; fall back to the book cover when canvas capture is tainted. */
function playbackArtwork(video: HTMLVideoElement | null, bookId: string, fallbackCover?: string): string | undefined {
  return (video ? videoFrame(video, bookId) : undefined) || fallbackCover || undefined;
}

/** Letterboxed black bars are fine. A frame with no picture at all is not. */
function frameHasPicture(context: CanvasRenderingContext2D, width: number, height: number): boolean {
  const spots: Array<[number, number]> = [[0.5, 0.5], [0.35, 0.42], [0.65, 0.58], [0.5, 0.32]];
  for (const [px, py] of spots) {
    const pixel = context.getImageData(
      Math.min(width - 1, Math.floor(width * px)),
      Math.min(height - 1, Math.floor(height * py)),
      1,
      1,
    ).data;
    if (pixel[0] > 18 || pixel[1] > 18 || pixel[2] > 18) return true;
  }
  return false;
}

function artworkType(src: string): string {
  const match = /^data:(image\/[a-z0-9.+-]+)/i.exec(src);
  return match?.[1] ?? 'image/jpeg';
}

function artworkSizes(src: string): string {
  for (const [bookId, url] of frameCache) {
    if (url === src) return frameSizes.get(bookId) ?? '512x512';
  }
  return '512x512';
}

/**
 * What the system is already showing. Assigning a new MediaMetadata, even
 * with the same title and picture, makes the Dynamic Island redraw. The
 * reading page and the shelf are one element, so a repeat is not a new item.
 */
let postedFace = '';
let postedArtwork = '';
let postedPlayback: 'playing' | 'paused' | '' = '';

function nowPlayingFace(state: DetachedVideoSession): string {
  // The author stays on the second line. The chapter title changes as the
  // video moves, and swapping the two is what made that line twitch.
  return [
    state.title,
    state.author || state.subtitle,
    state.coverDataUrl ?? '',
  ].join('\0');
}

/**
 * While the picture is still the WebView element, the lock screen and the
 * Dynamic Island read the page's media session. The page title is "Plip", so
 * that is what they showed. Put the video's own name there instead, and only
 * when it actually changed.
 */
/**
 * On iOS native background playback owns MPNowPlayingInfoCenter and
 * MPRemoteCommandCenter directly (matching useAudiobook). Driving WebView's
 * `navigator.mediaSession` in parallel creates a competing MediaRemote session
 * inside WebContent that clears the lock-screen card when WKWebView suspends.
 */
function usesNativeIosNowPlaying(): boolean {
  return usesNativeVideoBackground() && isIosRuntime();
}

function publishWebNowPlaying(state: DetachedVideoSession, force = false) {
  if (usesNativeIosNowPlaying() || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const nowPlaying = navigator.mediaSession;
  // A later tick with no still must not wipe the frame the card already has.
  const cover = state.coverDataUrl || postedArtwork || undefined;
  const face = nowPlayingFace({ ...state, coverDataUrl: cover });
  // Resizing the element on the way out makes the system drop the still and
  // show the app icon. Putting the same still back is the only way to keep it.
  if (force || face !== postedFace) {
    const base = {
      title: state.title,
      artist: state.author || state.subtitle,
      album: state.author,
    };
    try {
      nowPlaying.metadata = new MediaMetadata(cover
        ? { ...base, artwork: [{ src: cover, sizes: artworkSizes(cover), type: artworkType(cover) }] }
        : base);
      postedFace = face;
      if (cover) postedArtwork = cover;
    } catch {
      try {
        nowPlaying.metadata = new MediaMetadata(base);
        postedFace = face;
      } catch { /* ignore */ }
    }
  }
  publishWebProgress(state);
}

/** Playhead only. Rewriting the title or the picture redraws the system card. */
function publishWebProgress(state: Pick<DetachedVideoSession, 'playing' | 'duration' | 'position' | 'rate'>) {
  if (usesNativeIosNowPlaying() || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const nowPlaying = navigator.mediaSession;
  const playback = state.playing ? 'playing' : 'paused';
  try {
    if (playback !== postedPlayback) {
      nowPlaying.playbackState = playback;
      postedPlayback = playback;
    }
    if (state.duration > 0 && Number.isFinite(state.position)) {
      nowPlaying.setPositionState({
        duration: state.duration,
        playbackRate: state.playing ? (state.rate > 0 ? state.rate : 1) : 0,
        position: Math.min(state.duration, Math.max(0, state.position)),
      });
    }
  } catch {
    // A position past the duration is ignored. The title above still stands.
  }
}

/**
 * The system bar reads this while the picture is the page's own video.
 * Leaving the page does not publish again: the same element keeps the session.
 */
export function syncReadingNowPlaying(video: HTMLVideoElement, meta: VideoMeta, rate = video.playbackRate) {
  const title = playbackTitle(meta.title, meta.subtitle);
  if (title) video.title = title;
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  publishWebNowPlaying({
    bookId: meta.bookId,
    title,
    author: meta.author,
    subtitle: meta.subtitle,
    coverDataUrl: playbackArtwork(video, meta.bookId, meta.coverDataUrl),
    privateBook: meta.privateBook,
    position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    duration,
    rate: rate > 0 ? rate : 1,
    playing: !video.paused && !video.ended,
    session: 0,
  });
  bindWebNowPlaying(video);
}

let boundNowPlaying: HTMLMediaElement | null = null;

function bindWebNowPlaying(element: HTMLMediaElement) {
  if (usesNativeIosNowPlaying() || boundNowPlaying === element) return;
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const nowPlaying = navigator.mediaSession;
  const seekBy = (delta: number) => {
    const limit = Number.isFinite(element.duration) ? element.duration : Number.POSITIVE_INFINITY;
    element.currentTime = Math.min(limit, Math.max(0, element.currentTime + delta));
  };
  try {
    nowPlaying.setActionHandler('play', () => { void element.play(); });
    nowPlaying.setActionHandler('pause', () => { element.pause(); });
    nowPlaying.setActionHandler('seekbackward', (details) => { seekBy(-(details.seekOffset || 15)); });
    nowPlaying.setActionHandler('seekforward', (details) => { seekBy(details.seekOffset || 15); });
    nowPlaying.setActionHandler('seekto', (details) => {
      if (details.seekTime != null) element.currentTime = details.seekTime;
    });
    boundNowPlaying = element;
  } catch {
    // The system already seeks the element when a handler is not set.
  }
}

function clearWebNowPlaying() {
  postedFace = '';
  postedArtwork = '';
  postedPlayback = '';
  boundNowPlaying = null;
  if (usesNativeIosNowPlaying() || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = null;
  navigator.mediaSession.playbackState = 'none';
}

function bridge(): AndroidBridge | null {
  if (typeof window === 'undefined') return null;
  const native = (window as unknown as { __plipVideoBackground?: AndroidBridge }).__plipVideoBackground;
  return native ?? null;
}

function publish(next: DetachedVideoSession | null) {
  if (!next) desktopLive = false;
  detached = next;
  desktopVideoRuntime.detached = next;
  desktopVideoRuntime.desktopLive = desktopLive;
  if (next) {
    detachedAt = performance.now();
    // Poll even while the bar is hidden, so a session the native player has
    // dropped (the audiobook took over, playback failed) does not come back.
    if (pollTimer == null && typeof window !== 'undefined') {
      pollTimer = window.setInterval(() => { void refreshDetachedVideo(); }, 1000);
    }
  } else if (pollTimer != null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  for (const listener of listeners) listener(next);
}

export function detachedVideo(): DetachedVideoSession | null {
  return detached;
}

export function subscribeDetachedVideo(listener: (session: DetachedVideoSession | null) => void): () => void {
  listeners.add(listener);
  listener(detached);
  return () => { listeners.delete(listener); };
}

function commandBody(session: DetachedVideoSession, forceSeek = false) {
  return {
    session: session.session,
    position: Number.isFinite(session.position) && session.position >= 0 ? session.position : 0,
    rate: Number.isFinite(session.rate) && session.rate > 0 ? session.rate : 1,
    duration: Number.isFinite(session.duration) && session.duration > 0 ? session.duration : 0,
    playing: Boolean(session.playing),
    subtitle: String(session.subtitle || ''),
    title: String(session.title || ''),
    author: String(session.author || ''),
    ...(forceSeek ? { forceSeek: true } : {}),
  };
}

async function sendNative(
  kind: 'sync' | 'detach' | 'disarm',
  session: DetachedVideoSession | { session: number },
  forceSeek = false,
) {
  if (!usesNativeVideoBackground()) return;
  try {
    if (isAndroidRuntime()) {
      const native = bridge();
      if (!native) return;
      if (kind === 'disarm') native.disarm(session.session);
      else native[kind](JSON.stringify(commandBody(session as DetachedVideoSession)));
      return;
    }
    if (kind === 'disarm') {
      await invoke('video_background_disarm', { session: session.session });
      return;
    }
    await invoke(kind === 'detach' ? 'video_background_detach' : 'video_background_sync', {
      request: commandBody(session as DetachedVideoSession, forceSeek),
    });
  } catch {
    // The bar keeps the last position it showed.
  }
}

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

function patchDetached(patch: Partial<DetachedVideoSession>, forceSeek = false) {
  const current = detached;
  if (!current) return;
  const next = { ...current, ...patch };
  publish(next);
  void sendControl('sync', next, forceSeek);
}

/**
 * The bar can outlive this module: a reload clears `detached` while React still
 * shows the session. Adopt the one the button was rendered with, or the click
 * returns before it ever reaches the element.
 */
function adoptDetached(fallback?: DetachedVideoSession | null) {
  if (detached || !fallback) return;
  const video = claimReadingVideo();
  if (video?.dataset.plipBookId && video.dataset.plipBookId !== fallback.bookId) return;
  detached = fallback;
  desktopLive = true;
  if (!shownBookId) shownBookId = fallback.bookId;
  if (video && !video.dataset.plipBookId) video.dataset.plipBookId = fallback.bookId;
  rememberReadingVideo();
  desktopVideoRuntime.detached = detached;
  desktopVideoRuntime.desktopLive = desktopLive;
}

export function toggleDetachedVideo(fallback?: DetachedVideoSession | null) {
  adoptDetached(fallback);
  const current = detached;
  if (!current) return;
  const video = isDomControlledSession() ? claimReadingVideo() : null;
  // The icon follows the session, which can lag the element. Flip whatever is
  // actually paused, and seek from the element's own clock so play() is not
  // aborted by a jump back to a stale position.
  const playingNow = video ? (!video.paused && !video.ended) : current.playing;
  const position = video && Number.isFinite(video.currentTime) ? video.currentTime : current.position;
  patchDetached({ playing: !playingNow, position });
}

export function skipDetachedVideo(delta: number, fallback?: DetachedVideoSession | null) {
  adoptDetached(fallback);
  const current = detached;
  if (!current) return;
  const video = isDomControlledSession() ? claimReadingVideo() : null;
  const basePosition = video && Number.isFinite(video.currentTime) ? video.currentTime : current.position;
  const limit = current.duration > 0 ? current.duration : Number.POSITIVE_INFINITY;
  patchDetached({ position: Math.min(limit, Math.max(0, basePosition + delta)) }, true);
}

export function stopDetachedVideo(fallback?: DetachedVideoSession | null) {
  adoptDetached(fallback);
  const current = detached;
  if (!current) return;
  if (readerPageParked) {
    dismissParkedReadingPage();
    return;
  }
  if (!usesNativeVideoBackground()) {
    applyDesktop('disarm', current);
    publish(null);
    return;
  }
  publish(null);
  clearWebNowPlaying();
  void sendNative('disarm', current);
}

/**
 * Opening a different video turns this one off. Opening the same video leaves
 * it playing: that is how the shelf bar comes back to the page.
 */
export function releaseDesktopVideoForBook(nextBookId: string) {
  const liveId = shownBookId || heldBookId || detached?.bookId || null;
  if (!liveId || liveId === nextBookId) return;
  if (usesNativeVideoBackground() && !readerPageParked) {
    stopDetachedVideo();
    return;
  }
  cancelVideoPlaybackHold();
  const video = readingVideo;
  desktopLive = false;
  heldBookId = null;
  pageBarSession = 0;
  if (sessionPlayedBookId === liveId) sessionPlayedBookId = null;
  if (usesNativeVideoBackground() && activeNativeSession) {
    void sendNative('disarm', { session: activeNativeSession });
  }
  if (video && video.style.position === 'fixed') {
    video.pause();
    hideHeldVideo(video);
  } else if (video) {
    dropBookId = liveId;
    video.pause();
  }
  if (readerPageParked) dismissGeneration += 1;
  if (detached || readerPageParked) {
    clearWebNowPlaying();
    publish(null);
  }
}

async function refreshDetachedVideo() {
  const current = detached;
  if (!current) return;
  if (isDomControlledSession()) {
    if (desktopApplying) return;
    const snap = readDesktop();
    if (!detached || detached.session !== current.session) return;
    if (!snap?.active) {
      const video = readingVideo;
      // The page hide can look like the session dropped. A video that is still
      // in its window has not ended, so the bar must not take it out.
      if (readerPageParked && video && !video.ended && (video.currentSrc || video.src)) return;
      if (video) hideHeldVideo(video);
      heldBookId = null;
      publish(null);
      clearWebNowPlaying();
      return;
    }
    const next = {
      ...current,
      position: snap.time,
      playing: snap.playing,
      rate: snap.rate > 0 ? snap.rate : current.rate,
      duration: snap.duration && snap.duration > 0 ? snap.duration : current.duration,
    };
    publish(next);
    // Progress only. The title and picture stay the ones the reader already set.
    publishWebProgress(next);
    return;
  }
  try {
    const snap = isAndroidRuntime()
      ? JSON.parse(bridge()?.status() || '{"active":false}') as VideoHandoff
      : await invoke<VideoHandoff>('video_background_status');
    const latest = detached;
    if (!latest || latest.session !== current.session) return;
    // A skip or pause published while this read was in flight. Keep it.
    if (latest !== current) return;
    if (!snap?.active) {
      // Detach and the native player land on the main thread after this call.
      if (performance.now() - detachedAt < 2000) return;
      if (detached === current) publish(null);
      return;
    }
    publish({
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

async function takeoverNative(): Promise<VideoHandoff> {
  if (isAndroidRuntime()) {
    return JSON.parse(bridge()?.takeover() || '{"active":false}') as VideoHandoff;
  }
  return invoke<VideoHandoff>('video_background_takeover');
}

export function bindLocalVideoBackground(options: {
  element: HTMLMediaElement;
  meta: () => VideoMeta;
  rate: () => number;
  duration: () => number;
  initialPosition?: () => number;
  onHandoff: (snap: VideoHandoff) => void;
  onNativeSync?: (snap: VideoHandoff) => void;
}): LocalVideoBackgroundHandle {
  const session = ++nextSession;
  const bindGeneration = ++latestBindGeneration;
  const element = options.element;
  const initialBookId = options.meta().bookId;
  const srcHint = element.currentSrc || element.getAttribute('src') || '';
  const isLocalArchiveSrc = srcHint.startsWith('plipmedia:') || srcHint.includes('plipmedia.localhost');
  let iosAudioMaster = usesNativeIosNowPlaying() && isLocalArchiveSrc;
  let armed = false;
  let arming = false;
  let armPromise: Promise<boolean> | null = null;
  let unsupported = false;
  let lastPush = 0;
  let lastPauseAt = 0;
  let lastExplicitSeekAt = 0;
  let lastExplicitSeekTarget = 0;
  let ignorePause = false;
  let closed = false;
  let wasDropped = false;
  // Removal of the element pauses it. That pause is not the user, so the
  // playing intent is tracked here and only cleared once the page is still
  // mounted after the pause.
  let wantsPlayback = !element.paused && !element.ended;

  if (element instanceof HTMLVideoElement) {
    readingVideo = element;
    shownBookId = initialBookId;
    element.dataset.plipBookId = initialBookId;
    rememberReadingVideo();
  }
  if (wantsPlayback) sessionPlayedBookId = initialBookId;
  activeNativeSession = session;

  const pending = detached;
  if (pending && pending.bookId !== initialBookId) {
    publish(null);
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
      : (iosAudioMaster && iosNativeMasterState && Number.isFinite(iosNativeMasterState.time)
        ? iosNativeMasterState.time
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
    unsupported = true;
    if (iosNativeMasterBookId === initialBookId) {
      iosNativeMasterBookId = null;
      iosNativeMasterState = null;
      iosNativeMasterParkSync = null;
    }
    element.muted = false;
    if (wantsPlayback && element.paused && !element.ended) {
      void element.play().catch(() => {});
    }
  };

  const syncMutedVideoPicture = (snap: VideoHandoff) => {
    if (closed || !iosAudioMaster || bindGeneration !== latestBindGeneration) return;
    if (snap.unsupported) {
      fallbackToWebViewAudio();
      return;
    }
    iosNativeMasterState = snap;
    if (!snap.active || snap.ended) {
      wantsPlayback = false;
      ignorePause = true;
      if (!element.paused) element.pause();
      ignorePause = false;
      if (snap.ended && Number.isFinite(snap.time) && snap.time >= 0) {
        element.currentTime = snap.time;
      }
      options.onNativeSync?.({ ...snap, playing: false });
      if (snap.ended && readerPageParked) dismissParkedReadingPage();
      return;
    }
    wantsPlayback = Boolean(snap.playing);
    if (snap.playing) sessionPlayedBookId = options.meta().bookId;
    if (readerPageParked && detached && detached.bookId === options.meta().bookId) {
      publish({
        ...detached,
        position: Number.isFinite(snap.time) ? snap.time : detached.position,
        playing: Boolean(snap.playing),
        rate: snap.rate > 0 ? snap.rate : detached.rate,
        duration: snap.duration && snap.duration > 0 ? snap.duration : detached.duration,
      });
    }
    const stalePreSeekTick = performance.now() - lastExplicitSeekAt < 400
      && Math.abs(snap.time - lastExplicitSeekTarget) > 0.35;
    if (!stalePreSeekTick) {
      if (document.hidden || readerPageParked) {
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
    // Mute WebView <video> synchronously before first play so WKWebView never
    // activates AVAudioSession or registers a competing MediaRemote client.
    element.muted = true;
    iosNativeMasterBookId = initialBookId;
    iosNativeMasterState = {
      active: false,
      playing: wantsPlayback,
      time: initialTime(),
      rate: options.rate(),
      duration: options.duration(),
    };
    iosNativeMasterParkSync = (parked) => {
      if (closed || !iosAudioMaster || bindGeneration !== latestBindGeneration) return;
      if (parked) {
        ignorePause = true;
        if (!element.paused) element.pause();
        ignorePause = false;
        return;
      }
      const snap = iosNativeMasterState;
      if (snap?.active) syncMutedVideoPicture(snap);
    };
  }

  const armIosMaster = (playing: boolean, position?: number, rate?: number): Promise<boolean> => {
    if (armed) return Promise.resolve(true);
    if (armPromise) return armPromise;
    if (closed || unsupported || bindGeneration !== latestBindGeneration) return Promise.resolve(false);
    const state = described(clock(position, rate), playing);
    if (state.title) element.title = state.title;
    arming = true;
    armPromise = invoke('video_background_arm', {
      request: {
        ...commandBody(state),
        bookId: state.bookId,
        coverDataUrl: state.coverDataUrl,
        privateBook: state.privateBook,
      },
    }).then(() => {
      arming = false;
      armPromise = null;
      if (closed || bindGeneration !== latestBindGeneration) {
        if (wasDropped) void sendNative('disarm', { session });
        else void sendNative('detach', state);
        return false;
      }
      armed = true;
      return true;
    }).catch((error) => {
      arming = false;
      armPromise = null;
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
    if (closed || !iosAudioMaster || bindGeneration !== latestBindGeneration) return;
    wantsPlayback = playing;
    if (playing) sessionPlayedBookId = options.meta().bookId;
    const ready = armed ? true : await armIosMaster(playing, opts?.position, opts?.rate);
    if (!ready || closed || !iosAudioMaster || bindGeneration !== latestBindGeneration) return;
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
    if (iosAudioMaster) return;
    if (closed || reclaiming || bindGeneration !== latestBindGeneration) return;
    const now = performance.now();
    if (!force && armed && now - lastPush < 800) return;
    lastPush = now;
    const timing = clock();
    const state = described(timing, playing);
    if (state.title) element.title = state.title;
    publishWebNowPlaying(state);
    if (unsupported) return;
    try {
      if (!armed) {
        if (isAndroidRuntime()) {
          const native = bridge();
          if (!native) return;
          const file = await invoke<{ path: string; mime: string }>('video_background_file', { bookId: state.bookId });
          if (closed || bindGeneration !== latestBindGeneration) return;
          arming = true;
          const accepted = native.arm(JSON.stringify({
            ...commandBody(state),
            path: file.path,
            mime: file.mime,
            bookId: state.bookId,
            coverDataUrl: state.coverDataUrl,
            privateBook: state.privateBook,
          }));
          arming = false;
          if (!accepted) {
            unsupported = true;
            return;
          }
          if (closed || bindGeneration !== latestBindGeneration) {
            if (wasDropped) void sendNative('disarm', { session });
            else void sendNative('detach', state);
            return;
          }
          armed = true;
          return;
        }
        arming = true;
        await invoke('video_background_arm', {
          request: {
            ...commandBody(state),
            bookId: state.bookId,
            coverDataUrl: state.coverDataUrl,
            privateBook: state.privateBook,
          },
        });
        arming = false;
        if (closed || bindGeneration !== latestBindGeneration) {
          if (wasDropped) void sendNative('disarm', { session });
          else void sendNative('detach', state);
          return;
        }
        armed = true;
        return;
      }
      if (isAndroidRuntime()) bridge()?.sync(JSON.stringify(commandBody(state)));
      else await invoke('video_background_sync', { request: commandBody(state) });
    } catch (error) {
      arming = false;
      console.warn('[videoBackground] native handoff arm/sync failed', error);
      if (String(error).includes('unsupported')) unsupported = true;
    }
  };

  const wasPlaying = () => wantsPlayback || (document.visibilityState === 'hidden' && performance.now() - lastPauseAt < 500);

  const onPlay = () => {
    if (iosAudioMaster || ignorePause || document.visibilityState === 'hidden') return;
    wantsPlayback = true;
    sessionPlayedBookId = options.meta().bookId;
    void push(true, true);
  };
  activeNativeNotifyPause = () => {
    if (closed || bindGeneration !== latestBindGeneration) return;
    wantsPlayback = false;
    if (iosAudioMaster) void syncIosMaster(false);
    else void push(false, true);
  };
  const onEnded = () => {
    if (iosAudioMaster) return;
    wantsPlayback = false;
    void push(false, true);
    if (readerPageParked) dismissParkedReadingPage();
  };
  const isPageInactive = () => document.hidden || document.visibilityState !== 'visible' || !document.hasFocus();

  const onPause = () => {
    if (iosAudioMaster || ignorePause) return;
    lastPauseAt = performance.now();
    if (isPageInactive() || isVideoPlaybackHeld()) return;
    window.setTimeout(() => {
      if (closed || isPageInactive() || isVideoPlaybackHeld()) return;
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
  let reclaiming = false;
  const take = async () => {
    if (closed || !armed || taking || bindGeneration !== latestBindGeneration) return;
    if (iosAudioMaster) {
      taking = true;
      try {
        const snap = await invoke<VideoHandoff>('video_background_status');
        if (closed || !iosAudioMaster || bindGeneration !== latestBindGeneration || !snap?.active) return;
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
      if (closed || bindGeneration !== latestBindGeneration || !snap?.active) return;
      if (readerPageParked && element instanceof HTMLVideoElement) keepEngineVisible(element);
      wantsPlayback = Boolean(snap.playing);
      options.onHandoff(snap);
      void push(wantsPlayback, true);
      if (readerPageParked && detached && detached.bookId === options.meta().bookId) {
        publish({
          ...detached,
          position: Number.isFinite(snap.time) ? snap.time : detached.position,
          playing: Boolean(snap.playing),
          rate: snap.rate > 0 ? snap.rate : detached.rate,
          duration: snap.duration && snap.duration > 0 ? snap.duration : detached.duration,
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
      // Re-attaching to the book already playing natively: arm keeps native
      // AVPlayer streaming uninterrupted and pushes its live playhead back.
      wantsPlayback = Boolean(pending.playing);
      if (pending.playing) sessionPlayedBookId = initialBookId;
      publish(null);
      void armIosMaster(wantsPlayback, pending.position, pending.rate).then((ok) => {
        if (ok) void take();
      });
    } else {
      // Pre-warm native AVPlayer (hardlink + standby) before the user hits Play.
      void armIosMaster(wantsPlayback, initialTime(), options.rate());
    }
  } else if (pending && pending.bookId === options.meta().bookId) {
    reclaiming = true;
    void (async () => {
      try {
        const snap = await takeoverNative();
        if (closed || bindGeneration !== latestBindGeneration) return;
        if (detached?.bookId === pending.bookId) publish(null);
        reclaiming = false;
        if (snap?.active) {
          wantsPlayback = Boolean(snap.playing);
          if (snap.playing) sessionPlayedBookId = options.meta().bookId;
          options.onHandoff(snap);
          void push(wantsPlayback, true);
        }
      } catch {
        if (detached?.bookId === pending.bookId) publish(null);
      } finally {
        reclaiming = false;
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
      sessionPlayedBookId = options.meta().bookId;
      void push(true);
    }
  }, 1000);
  if (!iosAudioMaster && wantsPlayback) void push(true, true);

  const handle: LocalVideoBackgroundHandle = {
    isNativeAudioMaster: () => iosAudioMaster && !closed,
    play: () => {
      if (!iosAudioMaster || closed) return;
      const knownDuration = iosNativeMasterState?.duration && iosNativeMasterState.duration > 0
        ? iosNativeMasterState.duration
        : (Number.isFinite(element.duration) && element.duration > 0 ? element.duration : options.duration());
      let targetPos = performance.now() - lastExplicitSeekAt < 500
        ? lastExplicitSeekTarget
        : (iosNativeMasterState && iosNativeMasterState.active && Number.isFinite(iosNativeMasterState.time)
          ? iosNativeMasterState.time
          : initialTime());
      const restartFromZero = Boolean(iosNativeMasterState?.ended)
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
      if (!document.hidden && !readerPageParked) void element.play().catch(() => {});
      void syncIosMaster(true, { position: targetPos, rate: options.rate(), forceSeek: restartFromZero });
    },
    pause: () => {
      if (!iosAudioMaster || closed) return;
      ignorePause = true;
      if (!element.paused) element.pause();
      ignorePause = false;
      void syncIosMaster(false);
    },
    seek: (seconds: number) => {
      if (!iosAudioMaster || closed) return;
      const target = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
      lastExplicitSeekAt = performance.now();
      lastExplicitSeekTarget = target;
      element.currentTime = target;
      if (iosNativeMasterState) iosNativeMasterState = { ...iosNativeMasterState, time: target };
      void syncIosMaster(wantsPlayback, { position: target, forceSeek: true });
    },
    setRate: (rate: number) => {
      if (!iosAudioMaster || closed) return;
      const applied = Number.isFinite(rate) && rate > 0 ? rate : 1;
      element.defaultPlaybackRate = applied;
      element.playbackRate = applied;
      if (iosNativeMasterState) iosNativeMasterState = { ...iosNativeMasterState, rate: applied };
      void syncIosMaster(wantsPlayback, { rate: applied });
    },
    unbind: () => {
      closed = true;
      window.clearInterval(timer);
      if (iosNativeMasterBookId === initialBookId) {
        iosNativeMasterBookId = null;
        iosNativeMasterState = null;
        iosNativeMasterParkSync = null;
      }
      if (iosAudioMaster) element.muted = false;
      if (activeNativeSession === session) {
        activeNativeSession = 0;
        activeNativeNotifyPause = null;
      }
      const meta = options.meta();
      const dropped = discardReadingVideo || dropBookId === meta.bookId;
      wasDropped = dropped;
      discardReadingVideo = false;
      if (dropBookId === meta.bookId) dropBookId = null;
      if (sessionPlayedBookId === meta.bookId) sessionPlayedBookId = null;
      if (readingVideo === element) {
        readingVideo = null;
        if (shownBookId === meta.bookId) shownBookId = null;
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
      if (dropped || (!armed && !arming)) {
        if (armed || arming) void sendNative('disarm', { session });
        clearWebNowPlaying();
        return;
      }
      desktopLive = false;
      heldBookId = null;
      pageBarSession = 0;
      const state = described(clock(), wantsPlayback && !element.ended);
      publish(state);
      void sendNative('detach', state);
    },
  };
  return handle;
}

concealCornerPlayers();
// A reload restores the session but not the clock interval that was on the old module.
if (detached && pollTimer == null && typeof window !== 'undefined') {
  pollTimer = window.setInterval(() => { void refreshDetachedVideo(); }, 1000);
}
