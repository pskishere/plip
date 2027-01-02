import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { translate, useLocale } from '../lib/i18n';

/**
 * Windows 11 Fluent-style custom caption controls (`—`, `□`/`❐`, `×`) paired
 * with the frameless main window configured in `src-tauri/tauri.windows.conf.json`.
 *
 * Mounted only when `hasWindowsCustomTitlebar()` is true. Automatically tracks
 * window maximize/restore, native & DOM fullscreen, and focus state so icons,
 * hit targets, and root layout insets stay synchronized with the OS window.
 */
export const WindowsTitleBar = memo(function WindowsTitleBar() {
  // Re-render tooltips/aria-labels when the user switches UI language.
  useLocale();
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );
  const [focused, setFocused] = useState(
    () => (typeof document !== 'undefined' ? document.hasFocus() : true),
  );
  const syncInFlightRef = useRef(false);
  const syncQueuedRef = useRef(false);

  useEffect(() => {
    const root = document.documentElement;
    if (isFullscreen) {
      root.dataset.winFullscreen = '';
    } else {
      delete root.dataset.winFullscreen;
    }
    return () => {
      delete root.dataset.winFullscreen;
    };
  }, [isFullscreen]);

  useEffect(() => {
    let active = true;
    const win = getCurrentWindow();
    const unlisteners: Array<() => void> = [];

    const syncWindowState = async () => {
      if (!active) return;
      if (syncInFlightRef.current) {
        syncQueuedRef.current = true;
        return;
      }
      syncInFlightRef.current = true;
      try {
        const [maximized, nativeFullscreen] = await Promise.all([
          win.isMaximized().catch(() => false),
          win.isFullscreen().catch(() => false),
        ]);
        if (!active) return;
        setIsMaximized(maximized);
        setIsFullscreen(nativeFullscreen || Boolean(document.fullscreenElement));
      } finally {
        syncInFlightRef.current = false;
        if (active && syncQueuedRef.current) {
          syncQueuedRef.current = false;
          void syncWindowState();
        }
      }
    };

    const onFullscreenChange = () => {
      void syncWindowState();
    };
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);

    void syncWindowState();
    void win
      .onResized(() => {
        void syncWindowState();
      })
      .then((unlisten) => {
        if (active) unlisteners.push(unlisten);
        else unlisten();
      })
      .catch(() => {});

    void win
      .onFocusChanged(({ payload }) => {
        if (active) setFocused(Boolean(payload));
      })
      .then((unlisten) => {
        if (active) unlisteners.push(unlisten);
        else unlisten();
      })
      .catch(() => {});

    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);

    return () => {
      active = false;
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      for (const unlisten of unlisteners) {
        try {
          unlisten();
        } catch {
          // ignore unlisten failure on teardown
        }
      }
    };
  }, []);

  const handleMinimize = useCallback(() => {
    void getCurrentWindow().minimize().catch(() => {});
  }, []);

  const handleToggleMaximize = useCallback(() => {
    const win = getCurrentWindow();
    void win
      .toggleMaximize()
      .then(() => win.isMaximized())
      .then((maximized) => setIsMaximized(maximized))
      .catch(() => {});
  }, []);

  const handleClose = useCallback(() => {
    void getCurrentWindow().close().catch(() => {});
  }, []);

  if (isFullscreen) return null;

  const maximizeLabel = isMaximized ? translate('还原') : translate('最大化');

  return (
    <div
      role="group"
      aria-label={translate('窗口控制')}
      data-tauri-drag-region="false"
      data-window-focused={focused ? 'true' : 'false'}
      onContextMenu={(event) => event.preventDefault()}
      className="plip-win-controls"
    >
      <button
        type="button"
        tabIndex={-1}
        data-tauri-drag-region="false"
        aria-label={translate('最小化')}
        title={translate('最小化')}
        onClick={handleMinimize}
        className="plip-win-ctrl-btn"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <rect x="0" y="4.5" width="10" height="1" rx="0.5" fill="currentColor" />
        </svg>
      </button>

      <button
        type="button"
        tabIndex={-1}
        data-tauri-drag-region="false"
        aria-label={maximizeLabel}
        title={maximizeLabel}
        onClick={handleToggleMaximize}
        className="plip-win-ctrl-btn"
      >
        {isMaximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect x="0.5" y="2.5" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1" />
            <path
              d="M2.5 2.5V1.5C2.5 0.947715 2.94772 0.5 3.5 0.5H8.5C9.05228 0.5 9.5 0.947715 9.5 1.5V6.5C9.5 7.05228 9.05228 7.5 8.5 7.5H7.5"
              stroke="currentColor"
              strokeWidth="1"
            />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" rx="1" stroke="currentColor" strokeWidth="1" />
          </svg>
        )}
      </button>

      <button
        type="button"
        tabIndex={-1}
        data-tauri-drag-region="false"
        aria-label={translate('关闭')}
        title={translate('关闭')}
        onClick={handleClose}
        className="plip-win-ctrl-btn plip-win-ctrl-close"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path d="M0.75 0.75L9.25 9.25M9.25 0.75L0.75 9.25" stroke="currentColor" strokeWidth="1.05" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
});
