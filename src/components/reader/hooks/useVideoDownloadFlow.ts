import { useCallback, useEffect, useRef, useState } from 'react';
import { translate } from '../../../lib/i18n';
import {
  resolveDownloadErrorPhase,
  type MediaDownloadProgress,
  type VideoPlaybackActionBridge,
} from '../../../lib/media/videoPlaybackActions';
import { isAndroidRuntime, isIosRuntime } from '../../../lib/native/tauriBridge';
import { useCloudDriveConnected } from '../../../lib/cloudConnectionState';
import { localizeNativeError } from '../../../lib/native/localizedErrors';
import { hasLocalMediaCopy } from '../../../lib/native/mediaArchive';
import type { BookMetaUpdate } from '../../../types/book';

export type VideoDownloadPhase = 'idle' | 'login' | 'running' | 'done' | 'error' | 'unsupported';

export interface UseVideoDownloadFlowOptions {
  bookId?: string;
  bookTitle: string;
  youtubeVideoId?: string;
  embedBlocked: boolean;
  restricted: boolean;
  mediaActions: VideoPlaybackActionBridge;
  onDownloaded?: () => void;
  onUpdateBook?: (bookId: string, update: BookMetaUpdate) => void;
}

export function useVideoDownloadFlow({
  bookId,
  bookTitle,
  youtubeVideoId,
  embedBlocked,
  restricted: controllerRestricted,
  mediaActions,
  onDownloaded,
  onUpdateBook,
}: UseVideoDownloadFlowOptions) {
  const cloudConnected = useCloudDriveConnected();
  const [downloadPhase, setDownloadPhase] = useState<VideoDownloadPhase>('idle');
  const [downloadPercent, setDownloadPercent] = useState(0);
  const [downloadMessage, setDownloadMessage] = useState('');
  const [cookiesReady, setCookiesReady] = useState(false);
  // The page turned out to restrict playback even though the book did not
  // know it yet; a local copy is fetched straight away.
  const [restrictedVideo, setRestrictedVideo] = useState(false);
  const [loginWindowOpen, setLoginWindowOpen] = useState(false);

  const onDownloadedRef = useRef(onDownloaded);
  onDownloadedRef.current = onDownloaded;
  const onUpdateBookRef = useRef(onUpdateBook);
  onUpdateBookRef.current = onUpdateBook;
  const cookiesReadyRef = useRef(cookiesReady);
  cookiesReadyRef.current = cookiesReady;

  useEffect(() => {
    void mediaActions.hasAuthCookies().then(setCookiesReady);
    const unsubscribe = mediaActions.onDownloadProgress((progress: MediaDownloadProgress) => {
      if (bookId && progress.bookId !== bookId) return;
      setDownloadPercent(progress.percent);
      setDownloadMessage(localizeNativeError(progress.message));
      if (progress.phase === 'done') {
        setDownloadPhase('done');
        onDownloadedRef.current?.();
      } else if (progress.phase === 'error') {
        setDownloadPhase(resolveDownloadErrorPhase(progress.message, cookiesReadyRef.current));
      }
    });
    return unsubscribe;
  }, [bookId, mediaActions]);

  const runDownload = useCallback(async () => {
    if (!youtubeVideoId || !bookId) return;
    setDownloadPhase('running');
    setDownloadPercent(0);
    setDownloadMessage('');
    try {
      await mediaActions.downloadMedia(youtubeVideoId, bookId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setDownloadPhase(resolveDownloadErrorPhase(message, cookiesReadyRef.current));
      setDownloadMessage(localizeNativeError(message));
    }
  }, [bookId, mediaActions, youtubeVideoId]);

  const handDownloadToDesktop = useCallback(async () => {
    if (!youtubeVideoId || !bookId) return;
    if (!cloudConnected) {
      setDownloadPhase('unsupported');
      setDownloadMessage('');
      return;
    }
    setDownloadPhase('running');
    setDownloadPercent(0);
    setDownloadMessage(translate('已交给桌面端，等待下载…'));
    try {
      await mediaActions.delegateDownloadToDesktop({ bookId, bookTitle, mediaId: youtubeVideoId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setDownloadPhase('error');
      setDownloadMessage(localizeNativeError(message));
    }
  }, [bookId, bookTitle, cloudConnected, mediaActions, youtubeVideoId]);

  const startDownload = useCallback(async () => {
    if (isAndroidRuntime() || isIosRuntime()) {
      await handDownloadToDesktop();
      return;
    }
    await runDownload();
  }, [handDownloadToDesktop, runDownload]);

  useEffect(() => {
    if ((isAndroidRuntime() || isIosRuntime()) && !cloudConnected && downloadPhase === 'running') {
      setDownloadPhase('unsupported');
      setDownloadMessage('');
    }
  }, [cloudConnected, downloadPhase]);

  // Auto-download embed-blocked or members-only videos for local playback.
  const autoDownloadTriedRef = useRef(false);
  useEffect(() => {
    const isRestricted = embedBlocked || controllerRestricted || restrictedVideo;
    if (!isRestricted) {
      autoDownloadTriedRef.current = false;
      return;
    }
    if (autoDownloadTriedRef.current || !youtubeVideoId || !bookId) return;
    autoDownloadTriedRef.current = true;
    if (isAndroidRuntime() || isIosRuntime()) {
      void handDownloadToDesktop();
      return;
    }
    void runDownload();
  }, [bookId, controllerRestricted, embedBlocked, handDownloadToDesktop, restrictedVideo, runDownload, youtubeVideoId]);

  // Repair `downloadedVideo` flag on open if a prior download completed while closing.
  useEffect(() => {
    if (!bookId || !youtubeVideoId) return;
    let cancelled = false;
    void (async () => {
      const hasCopy = await hasLocalMediaCopy(bookId);
      if (cancelled || !hasCopy) return;
      onUpdateBookRef.current?.(bookId, { downloadedVideo: true });
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, youtubeVideoId]);

  // Probe older books once for membership/embed restrictions.
  const restrictionCheckedRef = useRef(false);
  useEffect(() => {
    if (restrictionCheckedRef.current || !youtubeVideoId) return;
    if (controllerRestricted) {
      restrictionCheckedRef.current = true;
      return;
    }
    restrictionCheckedRef.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const restricted = await mediaActions.isPlaybackRestricted(youtubeVideoId);
        if (!cancelled && restricted && bookId) {
          setRestrictedVideo(true);
          onUpdateBookRef.current?.(bookId, { youtubeRestricted: true });
        }
      } catch {
        // Convenience check only.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, controllerRestricted, mediaActions, youtubeVideoId]);

  // Auto-lift browser session cookies when login is requested.
  const autoLoginTriedRef = useRef(false);
  useEffect(() => {
    if (downloadPhase !== 'login') {
      if (downloadPhase !== 'error') autoLoginTriedRef.current = false;
      return;
    }
    if (autoLoginTriedRef.current) return;
    autoLoginTriedRef.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const result = await mediaActions.importBrowserCookies();
        if (cancelled) return;
        if (!result.signedIn) {
          setLoginWindowOpen(true);
          return;
        }
        setCookiesReady(true);
        await runDownload();
      } catch {
        if (!cancelled) setLoginWindowOpen(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [downloadPhase, mediaActions, runDownload]);

  const openInAppLoginWindow = useCallback(async () => {
    try {
      const signedIn = await mediaActions.openInAppLogin();
      if (signedIn) {
        setCookiesReady(true);
        setLoginWindowOpen(false);
        await runDownload();
      }
    } catch (error) {
      setDownloadPhase('error');
      setDownloadMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    }
  }, [mediaActions, runDownload]);

  const openLoginWindow = useCallback(async () => {
    try {
      await mediaActions.openExternalLogin();
      setLoginWindowOpen(true);
    } catch (error) {
      setDownloadPhase('error');
      setDownloadMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    }
  }, [mediaActions]);

  const saveCookiesAndDownload = useCallback(async () => {
    try {
      await mediaActions.importBrowserCookies();
      setCookiesReady(true);
      setLoginWindowOpen(false);
    } catch (error) {
      setDownloadPhase('error');
      setDownloadMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
      return;
    }
    await runDownload();
  }, [mediaActions, runDownload]);

  return {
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
  };
}
