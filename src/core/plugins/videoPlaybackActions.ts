import type { DesktopComputeJob } from '../../lib/media/desktopComputeJobs';

export interface MediaDownloadProgress {
  bookId: string;
  phase: 'downloading' | 'merging' | 'done' | 'error' | string;
  percent: number;
  message: string;
}

export interface DesktopMediaDelegationRequest {
  bookId: string;
  bookTitle: string;
  mediaId: string;
}

/**
 * Host capability bridge used by VideoReadingSurface for remote-media auth,
 * restricted-playback detection, local download, and desktop compute handoff.
 * Decouples the video reading surface from concrete site modules (e.g. YouTube).
 */
export interface VideoPlaybackActionBridge {
  readonly id: string;
  externalWatchUrl: (mediaId: string) => string;
  hasAuthCookies: () => Promise<boolean>;
  onDownloadProgress: (listener: (progress: MediaDownloadProgress) => void) => () => void;
  downloadMedia: (mediaId: string, bookId: string) => Promise<void>;
  isPlaybackRestricted: (mediaId: string) => Promise<boolean>;
  importBrowserCookies: () => Promise<{ signedIn: boolean }>;
  openInAppLogin: () => Promise<boolean>;
  openExternalLogin: () => Promise<void>;
  delegateDownloadToDesktop: (request: DesktopMediaDelegationRequest) => Promise<unknown>;
  delegateTranscriptToDesktop: (request: DesktopMediaDelegationRequest) => Promise<DesktopComputeJob>;
}

const AUTH_REQUIRED_RE = /cookie|登录|login|sign in|members-only|private/i;

/**
 * Returns true when a media download failure indicates missing sign-in cookies
 * rather than a generic network/storage error.
 */
export function doesMediaDownloadNeedAuth(message: string, cookiesReady: boolean): boolean {
  return !cookiesReady && AUTH_REQUIRED_RE.test(message);
}

export function resolveDownloadErrorPhase(message: string, cookiesReady: boolean): 'login' | 'error' {
  return doesMediaDownloadNeedAuth(message, cookiesReady) ? 'login' : 'error';
}
