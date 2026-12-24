import type {
  DesktopMediaDelegationRequest,
  MediaDownloadProgress,
  VideoPlaybackActionBridge,
} from '../../core/plugins/videoPlaybackActions';
import type { DesktopComputeJob } from '../../lib/media/desktopComputeJobs';

export type YoutubePlaybackNative = Pick<
  typeof import('../../lib/native/youtube'),
  | 'downloadYoutubeVideo'
  | 'hasYoutubeCookies'
  | 'onYoutubeDownloadProgress'
  | 'openYoutubeInAppLogin'
  | 'openYoutubeLogin'
  | 'importYoutubeBrowserCookies'
  | 'isYoutubePlaybackRestricted'
>;

export type DesktopComputeDelegation = Pick<
  typeof import('../../lib/media/desktopComputeJobs'),
  'enqueueDesktopYoutubeDownloadJob' | 'enqueueDesktopYoutubeTranscriptJob'
>;

export interface YoutubePlaybackActionsDeps {
  loadYoutube?: () => Promise<YoutubePlaybackNative>;
  loadDesktopJobs?: () => Promise<DesktopComputeDelegation>;
}

const defaultLoadYoutube = (): Promise<YoutubePlaybackNative> =>
  import('../../lib/native/youtube');

const defaultLoadDesktopJobs = (): Promise<DesktopComputeDelegation> =>
  import('../../lib/media/desktopComputeJobs');

/**
 * Build a VideoPlaybackActionBridge backed by Plip's YouTube native module
 * and desktop compute queue. Uses lazy module imports so the video surface
 * has zero static coupling to YouTube-specific helpers.
 */
export function createYoutubePlaybackActions(
  deps: YoutubePlaybackActionsDeps = {},
): VideoPlaybackActionBridge {
  const loadYoutube = deps.loadYoutube ?? defaultLoadYoutube;
  const loadDesktopJobs = deps.loadDesktopJobs ?? defaultLoadDesktopJobs;

  return {
    id: 'youtube',
    externalWatchUrl: (mediaId: string) => `https://www.youtube.com/watch?v=${mediaId}`,
    hasAuthCookies: async () => {
      const { hasYoutubeCookies } = await loadYoutube();
      return hasYoutubeCookies();
    },
    onDownloadProgress: (listener: (progress: MediaDownloadProgress) => void) => {
      let disposed = false;
      let innerUnsubscribe: (() => void) | null = null;
      void loadYoutube()
        .then(({ onYoutubeDownloadProgress }) => {
          if (disposed) return;
          innerUnsubscribe = onYoutubeDownloadProgress(listener);
        })
        .catch(() => {});
      return () => {
        disposed = true;
        innerUnsubscribe?.();
        innerUnsubscribe = null;
      };
    },
    downloadMedia: async (mediaId: string, bookId: string) => {
      const { downloadYoutubeVideo } = await loadYoutube();
      await downloadYoutubeVideo(mediaId, bookId);
    },
    isPlaybackRestricted: async (mediaId: string) => {
      const { isYoutubePlaybackRestricted } = await loadYoutube();
      return isYoutubePlaybackRestricted(`https://www.youtube.com/watch?v=${mediaId}`);
    },
    importBrowserCookies: async () => {
      const { importYoutubeBrowserCookies } = await loadYoutube();
      return importYoutubeBrowserCookies();
    },
    openInAppLogin: async () => {
      const { openYoutubeInAppLogin } = await loadYoutube();
      return openYoutubeInAppLogin();
    },
    openExternalLogin: async () => {
      const { openYoutubeLogin } = await loadYoutube();
      await openYoutubeLogin();
    },
    delegateDownloadToDesktop: async ({ bookId, bookTitle, mediaId }: DesktopMediaDelegationRequest) => {
      const { enqueueDesktopYoutubeDownloadJob } = await loadDesktopJobs();
      return enqueueDesktopYoutubeDownloadJob({ bookId, bookTitle, videoId: mediaId });
    },
    delegateTranscriptToDesktop: async (
      { bookId, bookTitle, mediaId }: DesktopMediaDelegationRequest,
    ): Promise<DesktopComputeJob> => {
      const { enqueueDesktopYoutubeTranscriptJob } = await loadDesktopJobs();
      return enqueueDesktopYoutubeTranscriptJob({ bookId, bookTitle, videoId: mediaId });
    },
  };
}

export const youtubePlaybackActions: VideoPlaybackActionBridge = createYoutubePlaybackActions();
