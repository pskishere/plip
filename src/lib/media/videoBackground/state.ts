import { isAndroidRuntime, isIosRuntime, isTauriApp } from '../../native/tauriBridge';
import type { DesktopVideoRuntime, DetachedVideoSession, VideoHandoff } from './types';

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
export function usesNativeVideoBackground(): boolean {
  return canBackgroundLocalVideo();
}

/**
 * On iOS native background playback owns MPNowPlayingInfoCenter and
 * MPRemoteCommandCenter directly (matching useAudiobook). Driving WebView's
 * `navigator.mediaSession` in parallel creates a competing MediaRemote session
 * inside WebContent that clears the lock-screen card when WKWebView suspends.
 */
export function usesNativeIosNowPlaying(): boolean {
  return usesNativeVideoBackground() && isIosRuntime();
}

export const desktopVideoRuntime: DesktopVideoRuntime = (() => {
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

/**
 * Consolidated runtime store replacing scattered module globals.
 * Keeps HMR-critical references synced with `desktopVideoRuntime`.
 */
export const videoRuntime = {
  nextSession: 0,
  /** Monotonic generation solely for `bindLocalVideoBackground` instances, independent of UI bar sessions. */
  latestBindGeneration: 0,
  detached: (desktopVideoRuntime.detached ?? null) as DetachedVideoSession | null,
  detachedAt: 0,
  pollTimer: null as number | null,
  pollCallback: null as (() => void) | null,
  readingVideo: desktopVideoRuntime.readingVideo as HTMLVideoElement | null,
  /** The parked element is what the bar controls. False while the reader shows it. */
  desktopLive: desktopVideoRuntime.desktopLive ?? false,
  /** Book whose element is parked, set synchronously so a remount can reclaim it. */
  heldBookId: null as string | null,
  /** Book the shared element is showing inside the reading-page window. */
  shownBookId: desktopVideoRuntime.shownBookId as string | null,
  /** Blob URL the reader must not revoke while the parked element still plays it. */
  retainedBlob: null as string | null,
  /** Bumps on every park and place, so a remount cancels the park it just undid. */
  parkGeneration: 0,
  desktopApplying: false,
  desktopApplyToken: 0,
  readerPageParked: false,
  parkedListeners: new Set<(parked: boolean) => void>(),
  /** Playback the user had going at the moment they left. */
  holdPlaying: false,
  holdToken: 0,
  holdListener: null as (() => void) | null,
  /** Short-lived guard against WebKit auto-pausing a <video> when reparented via appendChild. */
  moveHoldToken: 0,
  moveHoldListener: null as (() => void) | null,
  moveHoldVideo: null as HTMLVideoElement | null,
  /** Stop (or the video ending) may close the parked page. Hiding the bar must not. */
  dismissGeneration: 0,
  seenDismiss: 0,
  /** The next unmount is a stop, not a handoff, so the element is not kept in a corner. */
  discardReadingVideo: false,
  /** This book was replaced by another video. Its unmount must not leave it playing. */
  dropBookId: null as string | null,
  /** Book that actually entered playback during this open, so merely opening a resumed video doesn't park it. */
  sessionPlayedBookId: null as string | null,
  /** Live native background session armed for the currently mounted mobile reading video. */
  activeNativeSession: 0,
  /** Immediately sync a user-initiated mini-bar pause to the armed mobile native session. */
  activeNativeNotifyPause: null as (() => void) | null,
  /** Active iOS native-audio-master state (AVPlayer owns audio continuously; <video> renders muted picture). */
  iosNativeMasterBookId: null as string | null,
  iosNativeMasterState: null as VideoHandoff | null,
  iosNativeMasterParkSync: null as ((parked: boolean) => void) | null,
  /** Session id of the shelf bar shown while the reading page is only hidden. */
  pageBarSession: 0,
};

export function rememberReadingVideo() {
  desktopVideoRuntime.readingVideo = videoRuntime.readingVideo;
  desktopVideoRuntime.shownBookId = videoRuntime.shownBookId;
}

export function isIosNativeMasterActive(): boolean {
  return videoRuntime.iosNativeMasterBookId !== null;
}

export function isDomControlledSession(): boolean {
  if (isIosNativeMasterActive()) return false;
  return !usesNativeVideoBackground() || videoRuntime.readerPageParked;
}

/** The lock screen must name the video. A blank title falls back to the chapter. */
export function playbackTitle(title: string, subtitle: string): string {
  const name = title.trim();
  if (name) return name;
  return subtitle.trim();
}

export function publishDetached(next: DetachedVideoSession | null) {
  const prevSession = videoRuntime.detached?.session ?? null;
  if (!next) videoRuntime.desktopLive = false;
  videoRuntime.detached = next;
  desktopVideoRuntime.detached = next;
  desktopVideoRuntime.desktopLive = videoRuntime.desktopLive;
  if (next) {
    // Only stamp detachedAt when a new session starts; refreshing it on every
    // 1s poll tick would keep the 2s startup grace window open forever.
    if (prevSession !== next.session) {
      videoRuntime.detachedAt = performance.now();
    }
    if (videoRuntime.pollTimer == null && typeof window !== 'undefined' && videoRuntime.pollCallback) {
      const cb = videoRuntime.pollCallback;
      videoRuntime.pollTimer = window.setInterval(() => { cb(); }, 1000);
    }
  } else if (videoRuntime.pollTimer != null) {
    window.clearInterval(videoRuntime.pollTimer);
    videoRuntime.pollTimer = null;
  }
  for (const listener of desktopVideoRuntime.listeners) listener(next);
}

export function detachedVideo(): DetachedVideoSession | null {
  return videoRuntime.detached;
}

export function subscribeDetachedVideo(listener: (session: DetachedVideoSession | null) => void): () => void {
  desktopVideoRuntime.listeners.add(listener);
  listener(videoRuntime.detached);
  return () => { desktopVideoRuntime.listeners.delete(listener); };
}

/** The shelf bar was closed by the user, or the video finished. One close, then it reports false. */
export function takeParkedReaderClose(): boolean {
  if (videoRuntime.dismissGeneration === videoRuntime.seenDismiss) return false;
  videoRuntime.seenDismiss = videoRuntime.dismissGeneration;
  return true;
}

export function subscribeDesktopReaderParked(listener: (parked: boolean) => void) {
  videoRuntime.parkedListeners.add(listener);
  listener(videoRuntime.readerPageParked);
  return () => videoRuntime.parkedListeners.delete(listener);
}

/** Tapping the parked picture opens the book. The bar sets this. */
export function setDetachedVideoOpener(opener: ((bookId: string) => void) | null) {
  // The shelf bar opens the book. There is no second picture to tap.
  void opener;
}

export function retainedMediaUrl(): string | null {
  return videoRuntime.retainedBlob;
}
