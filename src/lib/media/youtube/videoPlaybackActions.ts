import type {
  DesktopMediaDelegationRequest,
  MediaDownloadProgress,
  VideoPlaybackActionBridge,
} from '../videoPlaybackActions';
import {
  enqueueDesktopYoutubeDownloadJob,
  enqueueDesktopYoutubeTranscriptJob,
  type DesktopComputeJob,
} from '../desktopComputeJobs';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../mediaSourceIdentity';

/** Host media engine (yt-dlp) used for local copies of embed-restricted videos. */
export type YoutubeDownloadEngine = Pick<
  typeof import('../../native/youtube'),
  'downloadYoutubeVideo' | 'onYoutubeDownloadProgress'
>;

export type DesktopComputeDelegation = {
  enqueueDesktopYoutubeDownloadJob: typeof enqueueDesktopYoutubeDownloadJob;
  enqueueDesktopYoutubeTranscriptJob: typeof enqueueDesktopYoutubeTranscriptJob;
};

/** Sign-in and playability, served by the installed `plip.youtube` source plugin. */
export interface YoutubePluginBridge {
  hasAuthCookies: () => Promise<boolean>;
  openWebviewLogin: () => Promise<boolean>;
  openExternalLogin: () => Promise<void>;
  importBrowserCookies: () => Promise<string>;
  isRestricted: (watchUrl: string) => Promise<boolean>;
}

export interface YoutubePlaybackActionsDeps {
  loadEngine?: () => Promise<YoutubeDownloadEngine>;
  loadDesktopJobs?: () => Promise<DesktopComputeDelegation>;
  /** Resolves to `null` when the plugin is not installed (or in App Store builds). */
  loadPlugin?: () => Promise<YoutubePluginBridge | null>;
}

const defaultLoadEngine = (): Promise<YoutubeDownloadEngine> => import('../../native/youtube');

const defaultLoadDesktopJobs = async (): Promise<DesktopComputeDelegation> => ({
  enqueueDesktopYoutubeDownloadJob,
  enqueueDesktopYoutubeTranscriptJob,
});

const defaultLoadPlugin = async (): Promise<YoutubePluginBridge | null> => {
  if (import.meta.env.MODE === 'app-store') return null;
  const host = await import('../../native/pluginHost');
  const installed = await host.listInstalledPlugins().catch(() => []);
  if (!installed.some((item) => item.manifest.id === YOUTUBE_SOURCE_PLUGIN_ID && item.enabled !== false)) {
    return null;
  }
  return {
    hasAuthCookies: () => host.hasPluginAuthCookies(YOUTUBE_SOURCE_PLUGIN_ID),
    openWebviewLogin: () => host.openPluginWebviewLogin(YOUTUBE_SOURCE_PLUGIN_ID),
    openExternalLogin: () => host.openPluginExternalLogin(YOUTUBE_SOURCE_PLUGIN_ID),
    importBrowserCookies: () => host.importPluginBrowserCookies(YOUTUBE_SOURCE_PLUGIN_ID),
    isRestricted: async (watchUrl) => {
      const resolved = await host.getNativePluginRuntime().resolveMedia(YOUTUBE_SOURCE_PLUGIN_ID, watchUrl);
      return Boolean(resolved.restricted || resolved.playable.kind === 'download-required');
    },
  };
};

const watchUrl = (mediaId: string) => `https://www.youtube.com/watch?v=${mediaId}`;

/**
 * VideoPlaybackActionBridge for YouTube media: sign-in and playability go through the
 * `plip.youtube` plugin (its encrypted vault feeds yt-dlp), local copies through the
 * host yt-dlp engine, heavy work through the desktop compute queue.
 */
export function createYoutubePlaybackActions(
  deps: YoutubePlaybackActionsDeps = {},
): VideoPlaybackActionBridge {
  const loadEngine = deps.loadEngine ?? defaultLoadEngine;
  const loadDesktopJobs = deps.loadDesktopJobs ?? defaultLoadDesktopJobs;
  const loadPlugin = deps.loadPlugin ?? defaultLoadPlugin;

  const requirePlugin = async (): Promise<YoutubePluginBridge> => {
    const plugin = await loadPlugin().catch(() => null);
    if (!plugin) throw new Error('plugin_missing');
    return plugin;
  };

  return {
    id: 'youtube',
    externalWatchUrl: watchUrl,
    hasAuthCookies: async () => {
      const plugin = await loadPlugin().catch(() => null);
      return plugin ? plugin.hasAuthCookies().catch(() => false) : false;
    },
    onDownloadProgress: (listener: (progress: MediaDownloadProgress) => void) => {
      let disposed = false;
      let innerUnsubscribe: (() => void) | null = null;
      void loadEngine()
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
      const { downloadYoutubeVideo } = await loadEngine();
      await downloadYoutubeVideo(mediaId, bookId);
    },
    // Without the plugin the embed is simply tried; it shows its own error if blocked.
    isPlaybackRestricted: async (mediaId: string) => {
      const plugin = await loadPlugin().catch(() => null);
      return plugin ? plugin.isRestricted(watchUrl(mediaId)) : false;
    },
    importBrowserCookies: async () => {
      await (await requirePlugin()).importBrowserCookies();
      return { signedIn: true };
    },
    openInAppLogin: async () => (await requirePlugin()).openWebviewLogin(),
    openExternalLogin: async () => (await requirePlugin()).openExternalLogin(),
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
