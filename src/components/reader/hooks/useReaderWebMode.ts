import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { BookMeta } from '../../../types/book';
import type { ReaderWebViewNavState, WebParseOptions } from '../../../lib/web/webPageExtractor';
import { isVideoWebsiteUrl } from '../../../lib/web/videoWebsite';
import { captureLiveReaderWebView, supportsNativeReaderFloatingBar } from '../../../lib/web/webNativeBridge';
import {
  destroyEmbeddedReaderWebView,
  setReaderWebViewDesktopUa,
  setReaderWebViewPicker,
  supportsNativeEmbeddedBrowser,
  type WebReaderMode,
} from '../readerWebViewBridge';
import type { ActivePanel } from '../readerParts';

export type WebAutoImportPhase = 'idle' | 'waiting' | 'extracting' | 'manual_auth' | 'manual_timeout';

export interface UseReaderWebModeOptions {
  book: BookMeta;
  initialWebMode?: WebReaderMode;
  pendingWebImport?: boolean;
  activePanel: ActivePanel;
  hasModalOverlay: boolean;
  setActivePanel: Dispatch<SetStateAction<ActivePanel>>;
  setShowHud: Dispatch<SetStateAction<boolean>>;
  onOpenSourceUrl?: (url: string, force?: boolean, options?: WebParseOptions) => Promise<boolean | void>;
}

export function useReaderWebMode({
  book,
  initialWebMode,
  pendingWebImport = false,
  activePanel,
  hasModalOverlay,
  setActivePanel,
  setShowHud,
  onOpenSourceUrl,
}: UseReaderWebModeOptions) {
  const [webMode, setWebMode] = useState<WebReaderMode>(
    () => (book.sourceUrl && initialWebMode === 'source' ? 'source' : 'reader'),
  );
  const [webReloadRevision, setWebReloadRevision] = useState(0);
  const [webNavState, setWebNavState] = useState<ReaderWebViewNavState | null>(null);
  const [webSurfaceReady, setWebSurfaceReady] = useState(false);
  const [webPickerActive, setWebPickerActive] = useState(false);
  const [webHeaderClearancePx, setWebHeaderClearancePx] = useState(0);
  const [webFallbackBarClearancePx, setWebFallbackBarClearancePx] = useState(0);
  const [nativeFloatingBarFailed, setNativeFloatingBarFailed] = useState(false);
  const isVideoBook = book.format === 'video';
  const [webAutoImportPhase, setWebAutoImportPhase] = useState<WebAutoImportPhase>(
    () => (book.sourceUrl && pendingWebImport && !isVideoBook && !isVideoWebsiteUrl(book.sourceUrl) ? 'waiting' : 'idle'),
  );
  const [webDesktopMode, setWebDesktopMode] = useState(
    () => !/\b(?:iPhone|iPad|Android)\b/i.test(navigator.userAgent),
  );
  const [viewportWidth, setViewportWidth] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth : 1280),
  );
  const webNavStateRef = useRef(webNavState);
  webNavStateRef.current = webNavState;
  const onOpenSourceUrlRef = useRef(onOpenSourceUrl);
  onOpenSourceUrlRef.current = onOpenSourceUrl;
  const sourceWebOpen = Boolean(book.sourceUrl) && webMode === 'source';
  const hasNativeBrowser = supportsNativeEmbeddedBrowser();
  // macOS, iOS, and Android render a native frosted floating pill directly above the embedded child WebView;
  // Web floats the HTML pill directly over the <iframe>; Windows/Linux fall back to HTML clearance.
  const useNativeFloatingWebBar = sourceWebOpen && supportsNativeReaderFloatingBar() && !nativeFloatingBarFailed;
  const needsFallbackBarClearance = sourceWebOpen && hasNativeBrowser && !useNativeFloatingWebBar;
  const webBarClearancePx = needsFallbackBarClearance
    ? Math.max(webHeaderClearancePx, webFallbackBarClearancePx)
    : webHeaderClearancePx;
  const handleNativeFloatingBarUnsupported = useCallback(() => {
    setNativeFloatingBarFailed(true);
  }, []);

  useEffect(() => {
    if (!sourceWebOpen) return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [sourceWebOpen]);

  // Tear down the native child WebView completely when leaving the reader or switching books.
  useEffect(() => {
    if (!book.sourceUrl) return;
    return () => {
      void destroyEmbeddedReaderWebView();
    };
  }, [book.id, book.sourceUrl]);

  const handleWebModeChange = useCallback(
    (nextMode: WebReaderMode) => {
      const wasSource = webMode === 'source';
      if (wasSource && webPickerActive) {
        setWebPickerActive(false);
        void setReaderWebViewPicker(false).catch(() => {});
      }
      const navigatedUrl =
        webNavState?.url && webNavState.url !== book.sourceUrl ? webNavState.url : book.sourceUrl;
      const navigatedAway = Boolean(
        webNavState?.url &&
        book.sourceUrl &&
        webNavState.url.replace(/#.*$/, '') !== book.sourceUrl.replace(/#.*$/, ''),
      );
      const skipExtractForVideo = isVideoBook || isVideoWebsiteUrl(navigatedUrl);
      const shouldAutoCapture =
        !skipExtractForVideo &&
        wasSource &&
        nextMode === 'reader' &&
        Boolean(navigatedUrl) &&
        Boolean(onOpenSourceUrl) &&
        (pendingWebImport ||
          book.totalChars < 1200 ||
          webPickerActive ||
          navigatedAway ||
          webAutoImportPhase === 'manual_auth' ||
          webAutoImportPhase === 'manual_timeout');
      if (shouldAutoCapture && navigatedUrl && onOpenSourceUrl) {
        setWebAutoImportPhase('extracting');
        void onOpenSourceUrl(navigatedUrl, true, {
          preferLiveWebView: true,
          allowCrossHostLiveCapture: true,
        }).finally(() => {
          if (!pendingWebImport) {
            setWebMode('reader');
          }
          setWebAutoImportPhase('idle');
        });
        return;
      }
      setWebMode(nextMode);
      if (nextMode === 'source') {
        setActivePanel('none');
        setShowHud(true);
      }
    },
    [book.sourceUrl, book.totalChars, isVideoBook, onOpenSourceUrl, pendingWebImport, setActivePanel, setShowHud, webAutoImportPhase, webMode, webNavState?.url, webPickerActive],
  );

  const handleWebNavigateUrl = useCallback(
    async (url: string, force?: boolean, options?: WebParseOptions) => {
      const skipExtractForVideo = isVideoBook || isVideoWebsiteUrl(url);
      if (webMode === 'source') {
        const normalizedTarget = url.trim().replace(/#.*$/, '');
        const normalizedCurrent = (webNavState?.url || book.sourceUrl || '').trim().replace(/#.*$/, '');
        // Reloading the current page in 原网页: refresh the WebView first, then auto-extract once loaded (non-video only).
        if (options?.preferLiveWebView || (normalizedTarget && normalizedTarget === normalizedCurrent)) {
          setWebReloadRevision((r) => r + 1);
          if (!skipExtractForVideo) setWebAutoImportPhase('waiting');
          return;
        }
      }
      setWebReloadRevision((r) => r + 1);
      if (!skipExtractForVideo && onOpenSourceUrl) {
        await onOpenSourceUrl(url, force, options);
      }
    },
    [book.sourceUrl, isVideoBook, onOpenSourceUrl, webMode, webNavState?.url],
  );

  const handleWebParseCurrentPage = useCallback(
    async (options?: WebParseOptions) => {
      const targetUrl = webNavStateRef.current?.url || book.sourceUrl;
      if (!targetUrl || !onOpenSourceUrl || isVideoBook || isVideoWebsiteUrl(targetUrl)) return;
      setWebPickerActive(false);
      setWebAutoImportPhase('extracting');
      try {
        const ok = await onOpenSourceUrl(targetUrl, true, options);
        if (ok !== false && !pendingWebImport) {
          setWebMode('reader');
        }
      } finally {
        setWebAutoImportPhase('idle');
      }
    },
    [book.sourceUrl, isVideoBook, onOpenSourceUrl, pendingWebImport],
  );

  const handleWebTogglePicker = useCallback(async (active: boolean) => {
    setWebPickerActive(active);
    if (active) {
      setWebAutoImportPhase('idle');
    }
    try {
      await setReaderWebViewPicker(active);
    } catch {
      setWebPickerActive(false);
    }
  }, []);

  const handleWebToggleDesktopMode = useCallback(async (desktop: boolean) => {
    setWebDesktopMode(desktop);
    if (pendingWebImport && webMode === 'source') {
      setWebAutoImportPhase('waiting');
    }
    try {
      await setReaderWebViewDesktopUa(desktop);
    } catch {
      // ignore UA toggle error
    }
  }, [pendingWebImport, webMode]);

  const wideDesktopSplit = viewportWidth >= 1024;
  const isRightDrawer =
    activePanel === 'ai' ||
    activePanel === 'notes' ||
    activePanel === 'search' ||
    activePanel === 'appearance' ||
    activePanel === 'translation';
  const isLeftDrawer = activePanel === 'toc' || activePanel === 'bookmarks';
  const webSurfaceSuspended = hasModalOverlay || (!wideDesktopSplit && activePanel !== 'none');
  const webSurfaceLeftInsetPx = wideDesktopSplit && isLeftDrawer && !webSurfaceSuspended ? 452 : 0;
  const webSurfaceRightInsetPx = wideDesktopSplit && isRightDrawer && !webSurfaceSuspended ? 452 : 0;

  // Auto-extract when 原网页 finishes rendering (both on initial URL import and after clicking Refresh).
  useEffect(() => {
    if (
      isVideoBook ||
      isVideoWebsiteUrl(book.sourceUrl) ||
      webMode !== 'source' ||
      webAutoImportPhase !== 'waiting' ||
      !webSurfaceReady ||
      webSurfaceSuspended ||
      !book.sourceUrl ||
      !onOpenSourceUrlRef.current
    ) {
      return;
    }

    let cancelled = false;
    let inFlight = false;
    let didSeeLoading = false;
    let lastChars = -1;
    let settledTicks = 0;
    let probesAfterLoad = 0;
    const startedAt = Date.now();
    const initialSourceUrl = book.sourceUrl;

    const probe = async () => {
      if (cancelled || inFlight) return;
      const nav = webNavStateRef.current;
      if (nav?.loading) {
        didSeeLoading = true;
        lastChars = -1;
        settledTicks = 0;
        probesAfterLoad = 0;
        return;
      }
      if (!didSeeLoading && Date.now() - startedAt < 1100) {
        return;
      }

      inFlight = true;
      probesAfterLoad += 1;
      try {
        const snapshot = await captureLiveReaderWebView({ allowCrossHost: true });
        if (cancelled) return;
        if (!snapshot?.html) {
          if (probesAfterLoad >= 14) {
            setWebAutoImportPhase('manual_timeout');
          }
          return;
        }

        const { inspectLiveWebCaptureReadiness } = await import('../../../lib/web/webPageExtractor');
        if (cancelled) return;
        const targetUrl = snapshot.url || initialSourceUrl;
        const readiness = inspectLiveWebCaptureReadiness(snapshot, targetUrl);

        if (readiness.blocked) {
          if (
            (readiness.blockReason === 'captcha' || readiness.blockReason === 'login_wall') &&
            probesAfterLoad >= 2
          ) {
            setWebAutoImportPhase('manual_auth');
            return;
          }
          lastChars = -1;
          settledTicks = 0;
          if (probesAfterLoad >= 14) {
            setWebAutoImportPhase('manual_timeout');
          }
          return;
        }

        if (lastChars >= 0 && Math.abs(readiness.totalChars - lastChars) <= 40) {
          settledTicks += 1;
        } else {
          lastChars = readiness.totalChars;
          settledTicks = 0;
        }

        const shouldExtract =
          (readiness.ready && settledTicks >= 1) ||
          (readiness.acceptableIfSettled && settledTicks >= 3);
        if (shouldExtract) {
          setWebAutoImportPhase('extracting');
          try {
            const ok = await onOpenSourceUrlRef.current?.(targetUrl, true, {
              force: true,
              preferLiveWebView: true,
              allowCrossHostLiveCapture: true,
              snapshot,
            });
            if (!cancelled && ok === false) {
              setWebAutoImportPhase('manual_timeout');
            } else if (!cancelled && !pendingWebImport) {
              setWebMode('reader');
              setWebAutoImportPhase('idle');
            }
          } catch {
            if (!cancelled) {
              setWebAutoImportPhase('manual_timeout');
            }
          }
          return;
        }

        if (probesAfterLoad >= 14) {
          setWebAutoImportPhase('manual_timeout');
        }
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => {
      void probe();
    }, 700);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    book.sourceUrl,
    pendingWebImport,
    webAutoImportPhase,
    webMode,
    webReloadRevision,
    webSurfaceReady,
    webSurfaceSuspended,
  ]);

  const dismissWebAutoImportHint = useCallback(() => {
    setWebAutoImportPhase('idle');
  }, []);

  return {
    webMode,
    webReloadRevision,
    webNavState,
    setWebNavState,
    webSurfaceReady,
    setWebSurfaceReady,
    webBarClearancePx,
    setWebHeaderClearancePx,
    setWebFallbackBarClearancePx,
    webPickerActive,
    webAutoImportPhase,
    dismissWebAutoImportHint,
    webDesktopMode,
    sourceWebOpen,
    useNativeFloatingWebBar,
    needsFallbackBarClearance,
    handleNativeFloatingBarUnsupported,
    webSurfaceSuspended,
    webSurfaceLeftInsetPx,
    webSurfaceRightInsetPx,
    handleWebModeChange,
    handleWebNavigateUrl,
    handleWebParseCurrentPage,
    handleWebTogglePicker,
    handleWebToggleDesktopMode,
  };
}
