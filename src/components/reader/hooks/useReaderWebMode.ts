import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { BookMeta } from '../../../types/book';
import type { ReaderWebViewNavState, WebParseOptions } from '../../../lib/web/webPageExtractor';
import {
  destroyEmbeddedReaderWebView,
  setReaderWebViewDesktopUa,
  setReaderWebViewPicker,
  type WebReaderMode,
} from '../ReaderWebUrlBar';
import type { ActivePanel } from '../readerParts';

export interface UseReaderWebModeOptions {
  book: BookMeta;
  activePanel: ActivePanel;
  hasModalOverlay: boolean;
  setActivePanel: Dispatch<SetStateAction<ActivePanel>>;
  setShowHud: Dispatch<SetStateAction<boolean>>;
  onOpenSourceUrl?: (url: string, force?: boolean, options?: WebParseOptions) => Promise<void>;
}

export function useReaderWebMode({
  book,
  activePanel,
  hasModalOverlay,
  setActivePanel,
  setShowHud,
  onOpenSourceUrl,
}: UseReaderWebModeOptions) {
  const [webMode, setWebMode] = useState<WebReaderMode>('reader');
  const [webReloadRevision, setWebReloadRevision] = useState(0);
  const [webNavState, setWebNavState] = useState<ReaderWebViewNavState | null>(null);
  const [webPickerActive, setWebPickerActive] = useState(false);
  const [webDesktopMode, setWebDesktopMode] = useState(
    () => !/\b(?:iPhone|iPad|Android)\b/i.test(navigator.userAgent),
  );
  const [viewportWidth, setViewportWidth] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth : 1280),
  );
  const sourceWebOpen = Boolean(book.sourceUrl) && webMode === 'source';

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
      const shouldAutoCapture =
        wasSource &&
        nextMode === 'reader' &&
        Boolean(navigatedUrl) &&
        Boolean(onOpenSourceUrl) &&
        (book.totalChars < 1200 || webPickerActive);
      if (shouldAutoCapture && navigatedUrl && onOpenSourceUrl) {
        void onOpenSourceUrl(navigatedUrl, true, {
          preferLiveWebView: true,
          allowCrossHostLiveCapture: true,
        }).finally(() => {
          setWebMode('reader');
        });
        return;
      }
      setWebMode(nextMode);
      if (nextMode === 'source') {
        setActivePanel('none');
        setShowHud(true);
      }
    },
    [book.sourceUrl, book.totalChars, onOpenSourceUrl, setActivePanel, setShowHud, webMode, webNavState?.url, webPickerActive],
  );

  const handleWebNavigateUrl = useCallback(
    async (url: string, force?: boolean, options?: WebParseOptions) => {
      setWebReloadRevision((r) => r + 1);
      if (onOpenSourceUrl) {
        await onOpenSourceUrl(url, force, options);
      }
    },
    [onOpenSourceUrl],
  );

  const handleWebParseCurrentPage = useCallback(
    async (options?: WebParseOptions) => {
      const targetUrl = webNavState?.url || book.sourceUrl;
      if (!targetUrl || !onOpenSourceUrl) return;
      setWebPickerActive(false);
      await onOpenSourceUrl(targetUrl, true, options);
      setWebMode('reader');
    },
    [book.sourceUrl, onOpenSourceUrl, webNavState?.url],
  );

  const handleWebTogglePicker = useCallback(async (active: boolean) => {
    setWebPickerActive(active);
    try {
      await setReaderWebViewPicker(active);
    } catch {
      setWebPickerActive(false);
    }
  }, []);

  const handleWebToggleDesktopMode = useCallback(async (desktop: boolean) => {
    setWebDesktopMode(desktop);
    try {
      await setReaderWebViewDesktopUa(desktop);
    } catch {
      // ignore UA toggle error
    }
  }, []);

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

  return {
    webMode,
    webReloadRevision,
    webNavState,
    setWebNavState,
    webPickerActive,
    webDesktopMode,
    sourceWebOpen,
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
