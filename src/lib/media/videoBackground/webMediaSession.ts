import { claimGlobalPlayback, releaseGlobalPlayback } from '../../audio/globalPlaybackCoordinator';
import { artworkSizes, artworkType, playbackArtwork, registerFileFrameListener } from './artwork';
import { playbackTitle, usesNativeIosNowPlaying, videoRuntime } from './state';
import type { DetachedVideoSession, VideoMeta } from './types';

let postedFace = '';
let postedArtwork = '';
let postedPlayback: 'playing' | 'paused' | '' = '';
let boundNowPlaying: HTMLMediaElement | null = null;

function nowPlayingFace(state: DetachedVideoSession): string {
  return [
    state.title,
    state.author || state.subtitle,
    state.coverDataUrl ?? '',
  ].join('\0');
}

export function publishWebNowPlaying(state: DetachedVideoSession, force = false) {
  if (usesNativeIosNowPlaying() || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const nowPlaying = navigator.mediaSession;
  const cover = state.coverDataUrl || postedArtwork || undefined;
  const face = nowPlayingFace({ ...state, coverDataUrl: cover });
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
export function publishWebProgress(state: Pick<DetachedVideoSession, 'playing' | 'duration' | 'position' | 'rate'>) {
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

export function bindWebNowPlaying(element: HTMLMediaElement) {
  if (usesNativeIosNowPlaying() || boundNowPlaying === element) return;
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const nowPlaying = navigator.mediaSession;
  const seekBy = (delta: number) => {
    const limit = Number.isFinite(element.duration) ? element.duration : Number.POSITIVE_INFINITY;
    element.currentTime = Math.min(limit, Math.max(0, element.currentTime + delta));
  };
  try {
    nowPlaying.setActionHandler('play', () => {
      const id = element.dataset.plipPlaybackId || 'video-playback';
      claimGlobalPlayback({
        id,
        keepElement: element,
        stop: () => { element.pause(); },
      });
      void element.play();
    });
    nowPlaying.setActionHandler('pause', () => {
      const id = element.dataset.plipPlaybackId || 'video-playback';
      releaseGlobalPlayback(id);
      element.pause();
    });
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

export function clearWebNowPlaying() {
  postedFace = '';
  postedArtwork = '';
  postedPlayback = '';
  boundNowPlaying = null;
  if (usesNativeIosNowPlaying() || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.metadata = null;
  ms.playbackState = 'none';
  for (const action of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto'] as const) {
    try {
      ms.setActionHandler(action, null);
    } catch {
      // ignore unsupported action handlers
    }
  }
}

registerFileFrameListener((bookId) => {
  if (videoRuntime.detached?.bookId === bookId) {
    publishWebNowPlaying(videoRuntime.detached);
  }
});
