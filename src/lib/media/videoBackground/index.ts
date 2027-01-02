import { concealCornerPlayers } from './desktopDomAdapter';
import { refreshDetachedVideo } from './nativeBridgeAdapter';
import { videoRuntime } from './state';

/**
 * Cross-platform background video handoff facade.
 *
 * Delegates to cohesive platform adapters under `./`:
 * - `state.ts` & `fsm.ts`: consolidated runtime store + explicit handoff FSM
 * - `artwork.ts`: bounded LRU still-frame cache
 * - `webMediaSession.ts`: Web `navigator.mediaSession` adapter
 * - `desktopDomAdapter.ts`: desktop corner-parked DOM `<video>` host
 * - `nativeBridgeAdapter.ts`: iOS native `AVPlayer` audio-master & Android foreground bridge
 */
export type {
  DetachedVideoSession,
  LocalVideoBackgroundHandle,
  ParkedVideoRequest,
  ReadingVideoPlacement,
  VideoHandoff,
} from './types';

export {
  canBackgroundLocalVideo,
  detachedVideo,
  retainedMediaUrl,
  setDetachedVideoOpener,
  subscribeDesktopReaderParked,
  subscribeDetachedVideo,
  takeParkedReaderClose,
} from './state';

export {
  armReadingPageHold,
  cancelVideoPlaybackHold,
  clearStrayReadingVideos,
  desktopReadingVideoBook,
  hideReadingPageBar,
  isVideoPlaybackHeld,
  parkReadingVideo,
  placeReadingVideo,
  repositionHeldVideo,
  setDesktopReaderParked,
  showReadingPageBar,
} from './desktopDomAdapter';

export { syncReadingNowPlaying } from './webMediaSession';

export {
  bindLocalVideoBackground,
  releaseDesktopVideoForBook,
  skipDetachedVideo,
  stopDetachedVideo,
  toggleDetachedVideo,
} from './nativeBridgeAdapter';

concealCornerPlayers();
// A reload restores the session but not the clock interval that was on the old module.
if (videoRuntime.detached && videoRuntime.pollTimer == null && typeof window !== 'undefined') {
  videoRuntime.pollTimer = window.setInterval(() => { void refreshDetachedVideo(); }, 1000);
}
