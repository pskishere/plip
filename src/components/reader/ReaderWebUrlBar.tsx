import { useCallback, useEffect, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import {
  fetchOriginalWebPageSrcDoc,
  getReaderWebViewNavState,
  readerWebViewGoBack,
  readerWebViewGoForward,
  setReaderWebViewDesktopUa,
  setReaderWebViewPicker,
  type ReaderWebViewNavState,
  type WebParseOptions,
} from '../../lib/web/webPageExtractor';
import {
  BookmarkPlus,
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  FilePlus2,
  Highlighter,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  Square,
} from '../icons/IconfontIcons';

function supportsNativeEmbeddedBrowser(): boolean {
  return isTauriApp();
}

export type WebReaderMode = 'reader' | 'source';

interface ReaderWebUrlBarProps {
  sourceUrl: string;
  liveNavState?: ReaderWebViewNavState | null;
  mode: WebReaderMode;
  visible: boolean;
  loading?: boolean;
  canPersist?: boolean;
  pickerActive?: boolean;
  desktopMode?: boolean;
  onModeChange: (mode: WebReaderMode) => void;
  onNavigateUrl: (url: string, force?: boolean, options?: WebParseOptions) => Promise<void>;
  onParseCurrentPage?: (options?: WebParseOptions) => Promise<void>;
  onSaveAsNewBook?: (url: string, options?: WebParseOptions) => Promise<void>;
  onAppendChapter?: (url: string, options?: WebParseOptions) => Promise<void>;
  onTogglePicker?: (active: boolean) => Promise<void>;
  onToggleDesktopMode?: (desktop: boolean) => Promise<void>;
}

export function ReaderWebUrlBar({
  sourceUrl,
  liveNavState,
  mode,
  visible,
  loading = false,
  canPersist = false,
  pickerActive = false,
  desktopMode = true,
  onModeChange,
  onNavigateUrl,
  onParseCurrentPage,
  onSaveAsNewBook,
  onAppendChapter,
  onTogglePicker,
  onToggleDesktopMode,
}: ReaderWebUrlBarProps) {
  const effectiveUrl = (mode === 'source' && liveNavState?.url) ? liveNavState.url : sourceUrl;
  const [urlInput, setUrlInput] = useState(effectiveUrl);
  const [inputFocused, setInputFocused] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!inputFocused) {
      setUrlInput(effectiveUrl);
    }
  }, [effectiveUrl, inputFocused]);

  const busy = loading || submitting || Boolean(mode === 'source' && liveNavState?.loading);
  const useNative = supportsNativeEmbeddedBrowser();
  const navigatedAway = Boolean(
    mode === 'source' &&
    liveNavState?.url &&
    liveNavState.url.replace(/#.*$/, '') !== sourceUrl.replace(/#.*$/, ''),
  );

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await fn();
    } finally {
      setSubmitting(false);
    }
  }, [submitting]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed || submitting) return;
    await runAction(() => onNavigateUrl(trimmed, true));
  };

  const handleReload = async () => {
    const trimmed = urlInput.trim() || effectiveUrl;
    if (!trimmed || submitting) return;
    await runAction(() =>
      onNavigateUrl(trimmed, true, {
        preferLiveWebView: mode === 'source',
        allowCrossHostLiveCapture: mode === 'source',
      }),
    );
  };

  const handleParseLive = async (selectionOnly = false) => {
    if (submitting) return;
    await runAction(async () => {
      if (onParseCurrentPage) {
        await onParseCurrentPage({
          force: true,
          preferLiveWebView: true,
          allowCrossHostLiveCapture: true,
          selectionOnly,
        });
      } else {
        await onNavigateUrl(effectiveUrl, true, {
          preferLiveWebView: true,
          allowCrossHostLiveCapture: true,
          selectionOnly,
        });
      }
    });
  };

  const shown = visible || mode === 'source';

  return (
    <div
      inert={!shown}
      aria-hidden={shown ? undefined : true}
      className={`pointer-events-none absolute inset-x-0 top-[calc(env(safe-area-inset-top,0px)+52px)] z-30 flex flex-col items-center gap-1.5 px-3 transition duration-200 sm:px-6 ${
        shown ? 'translate-y-0 opacity-100' : '-translate-y-2 opacity-0'
      }`}
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        className="pointer-events-auto flex w-full max-w-3xl items-center gap-1 rounded-full border border-[var(--plip-border)]/80 bg-[var(--plip-paper)]/92 p-1 pl-2 shadow-[var(--plip-shadow-md)] backdrop-blur-xl backdrop-saturate-150"
      >
        {mode === 'source' && useNative && (
          <div className="flex shrink-0 items-center">
            <button
              type="button"
              disabled={!liveNavState?.canGoBack}
              onClick={() => void readerWebViewGoBack()}
              title={translate('后退')}
              aria-label={translate('后退')}
              className="inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:cursor-default disabled:opacity-35"
            >
              <ChevronLeft className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={!liveNavState?.canGoForward}
              onClick={() => void readerWebViewGoForward()}
              title={translate('前进')}
              aria-label={translate('前进')}
              className="inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:cursor-default disabled:opacity-35"
            >
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        <input
          type="text"
          value={urlInput}
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          onChange={(event) => setUrlInput(event.target.value)}
          placeholder={translate('输入网址并回车解析…')}
          aria-label={translate('源网页地址')}
          spellCheck={false}
          className="h-7 min-w-0 flex-1 bg-transparent pl-1 text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none"
        />

        <button
          type="button"
          onClick={() => void handleReload()}
          disabled={submitting}
          title={translate('重新解析网页')}
          aria-label={translate('重新解析网页')}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
        >
          <RefreshCw className={`size-3.5 ${busy ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
        </button>

        {mode === 'source' && useNative && (
          <>
            {onTogglePicker && (
              <button
                type="button"
                aria-pressed={pickerActive}
                onClick={() => void onTogglePicker(!pickerActive)}
                title={pickerActive ? translate('取消框选') : translate('框选正文')}
                aria-label={pickerActive ? translate('取消框选') : translate('框选正文')}
                className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-medium transition ${
                  pickerActive
                    ? 'bg-[var(--plip-accent)] text-white shadow-xs'
                    : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                }`}
              >
                <Square className="size-3" aria-hidden="true" />
                <span className="hidden md:inline">{pickerActive ? translate('取消框选') : translate('框选正文')}</span>
              </button>
            )}

            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleParseLive(false)}
              title={translate('解析当前页')}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[var(--plip-accent)] px-2.5 text-[11px] font-medium text-white shadow-xs transition hover:opacity-90 disabled:opacity-50"
            >
              <Sparkles className="size-3" aria-hidden="true" />
              <span>{translate('解析当前页')}</span>
            </button>

            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleParseLive(true)}
              title={translate('仅采选区')}
              aria-label={translate('仅采选区')}
              className="hidden h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50 sm:inline-flex"
            >
              <Highlighter className="size-3" aria-hidden="true" />
              <span className="hidden lg:inline">{translate('仅采选区')}</span>
            </button>

            {canPersist && onAppendChapter && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void runAction(() => onAppendChapter(effectiveUrl, {
                  force: true,
                  preferLiveWebView: true,
                  allowCrossHostLiveCapture: true,
                }))}
                title={translate('追加下一章')}
                aria-label={translate('追加下一章')}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
              >
                <FilePlus2 className="size-3.5" aria-hidden="true" />
                <span className="hidden xl:inline">{translate('追加下一章')}</span>
              </button>
            )}

            {onSaveAsNewBook && (!canPersist || navigatedAway) && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void runAction(() => onSaveAsNewBook(effectiveUrl, {
                  force: true,
                  preferLiveWebView: true,
                  allowCrossHostLiveCapture: true,
                }))}
                title={translate('另存书架')}
                aria-label={translate('另存书架')}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
              >
                <BookmarkPlus className="size-3.5" aria-hidden="true" />
                <span className="hidden xl:inline">{translate('另存书架')}</span>
              </button>
            )}

            {onToggleDesktopMode && (
              <button
                type="button"
                aria-pressed={desktopMode}
                onClick={() => void onToggleDesktopMode(!desktopMode)}
                title={desktopMode ? translate('切换移动版网页') : translate('切换桌面版网页')}
                aria-label={desktopMode ? translate('切换移动版网页') : translate('切换桌面版网页')}
                className="hidden size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:inline-flex"
              >
                <Columns2 className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </>
        )}

        <div
          role="group"
          aria-label={translate('网页阅读模式')}
          className="flex shrink-0 items-center rounded-full bg-[var(--plip-surface-muted)] p-0.5 text-[11px] font-medium"
        >
          <button
            type="button"
            aria-pressed={mode === 'reader'}
            onClick={() => onModeChange('reader')}
            className={`cursor-pointer rounded-full px-2.5 py-1 leading-none transition ${
              mode === 'reader'
                ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-xs'
                : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
            }`}
          >
            {translate('阅读')}
          </button>
          <button
            type="button"
            aria-pressed={mode === 'source'}
            onClick={() => onModeChange('source')}
            className={`cursor-pointer rounded-full px-2.5 py-1 leading-none transition ${
              mode === 'source'
                ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-xs'
                : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
            }`}
          >
            {translate('原网页')}
          </button>
        </div>

        <a
          href={effectiveUrl}
          target="_blank"
          rel="noreferrer"
          title={translate('在浏览器中打开')}
          aria-label={translate('在浏览器中打开')}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
        >
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </a>
      </form>

      {mode === 'source' && pickerActive && (
        <div className="pointer-events-auto rounded-full bg-[var(--plip-accent)] px-3 py-1 text-[11px] font-medium text-white shadow-md">
          {translate('点击网页中要提取的正文区域，然后点击「解析当前页」')}
        </div>
      )}
    </div>
  );
}

let latestReaderWebViewRequestId = 0;

interface ReaderOriginalWebSurfaceProps {
  sourceUrl: string;
  revision: number;
  /** Temporarily hide the native child WebView while a full-screen overlay/modal is open. */
  suspended?: boolean;
  /** Left inset in CSS px (for wide-desktop split view with a left slide drawer). */
  leftInsetPx?: number;
  /** Right inset in CSS px (for wide-desktop split view with AI/Notes/Search drawer). */
  rightInsetPx?: number;
  desktopMode?: boolean;
  onNavStateChange?: (state: ReaderWebViewNavState) => void;
}

export function ReaderOriginalWebSurface({
  sourceUrl,
  revision,
  suspended = false,
  leftInsetPx = 0,
  rightInsetPx = 0,
  desktopMode = true,
  onNavStateChange,
}: ReaderOriginalWebSurfaceProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const onNavStateChangeRef = useRef(onNavStateChange);
  onNavStateChangeRef.current = onNavStateChange;

  const useNativeBrowser = supportsNativeEmbeddedBrowser();
  const [nativeReady, setNativeReady] = useState(false);
  const [srcDoc, setSrcDoc] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Desktop Tauri, iOS, and Android: mount a real embedded native child WebView.
  useEffect(() => {
    if (!useNativeBrowser) return;
    if (suspended) {
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('hide_reader_webview', { destroy: false }))
        .catch(() => {});
      return;
    }

    const reqId = ++latestReaderWebViewRequestId;
    let active = true;
    setLoading(true);
    setError('');
    setNativeReady(false);

    const getBounds = () => {
      const rect = hostRef.current?.getBoundingClientRect();
      return {
        x: Math.max(0, Math.round(rect?.left ?? leftInsetPx)),
        y: Math.max(0, Math.round(rect?.top ?? 96)),
        width: Math.max(100, Math.round(rect?.width ?? Math.max(200, window.innerWidth - leftInsetPx - rightInsetPx))),
        height: Math.max(100, Math.round(rect?.height ?? Math.max(200, window.innerHeight - 96))),
      };
    };

    const syncBounds = async () => {
      if (!active || reqId !== latestReaderWebViewRequestId) return;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('update_reader_webview_bounds', getBounds());
      } catch {
        // ignore resize sync errors
      }
    };

    void (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const bounds = getBounds();
        await invoke('show_reader_webview', {
          url: sourceUrl,
          ...bounds,
          reload: revision > 0,
          desktopMode,
        });
        if (!active || reqId !== latestReaderWebViewRequestId) return;
        setNativeReady(true);
        const nav = await getReaderWebViewNavState();
        if (active && nav) onNavStateChangeRef.current?.(nav);
      } catch (err) {
        if (!active || reqId !== latestReaderWebViewRequestId) return;
        const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
        setError(msg || translate('加载原网页失败'));
      } finally {
        if (active && reqId === latestReaderWebViewRequestId) setLoading(false);
      }
    })();

    // Listen for push nav events from desktop Rust + poll lightweight nav state for SPA/mobile accuracy.
    let unlistenNav: (() => void) | null = null;
    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<ReaderWebViewNavState>('reader-webview-nav', (event) => {
          if (!active || !event.payload) return;
          void getReaderWebViewNavState().then((fresh) => {
            if (active && fresh) {
              onNavStateChangeRef.current?.(fresh);
            } else if (active) {
              onNavStateChangeRef.current?.(event.payload);
            }
          });
        }),
      )
      .then((unlisten) => {
        if (active) unlistenNav = unlisten;
        else unlisten();
      })
      .catch(() => {});

    const navPollTimer = window.setInterval(() => {
      if (!active) return;
      void getReaderWebViewNavState().then((fresh) => {
        if (active && fresh) onNavStateChangeRef.current?.(fresh);
      });
    }, 900);

    const observer =
      typeof ResizeObserver !== 'undefined' && hostRef.current
        ? new ResizeObserver(() => { void syncBounds(); })
        : null;
    if (observer && hostRef.current) observer.observe(hostRef.current);
    const onResize = () => { void syncBounds(); };
    window.addEventListener('resize', onResize);

    return () => {
      active = false;
      window.clearInterval(navPollTimer);
      unlistenNav?.();
      observer?.disconnect();
      window.removeEventListener('resize', onResize);
      window.setTimeout(() => {
        if (reqId !== latestReaderWebViewRequestId) return;
        void import('@tauri-apps/api/core')
          .then(({ invoke }) => invoke('hide_reader_webview', { destroy: false }))
          .catch(() => {});
      }, 0);
    };
  }, [useNativeBrowser, sourceUrl, revision, suspended, desktopMode]);

  // Sync split-view bounds smoothly when side drawers open/close on wide desktop.
  useEffect(() => {
    if (!useNativeBrowser || suspended || !nativeReady) return;
    const rect = hostRef.current?.getBoundingClientRect();
    if (!rect) return;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) =>
        invoke('update_reader_webview_bounds', {
          x: Math.max(0, Math.round(rect.left)),
          y: Math.max(0, Math.round(rect.top)),
          width: Math.max(100, Math.round(rect.width)),
          height: Math.max(100, Math.round(rect.height)),
        }),
      )
      .catch(() => {});
  }, [useNativeBrowser, suspended, nativeReady, leftInsetPx, rightInsetPx]);

  // Web fallback: fetch sanitized HTML into srcDoc
  useEffect(() => {
    if (useNativeBrowser) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void fetchOriginalWebPageSrcDoc(sourceUrl, controller.signal, revision > 0)
      .then((html) => {
        if (controller.signal.aborted) return;
        setSrcDoc(html);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : '';
        setError(
          msg === 'INTERSTITIAL_BLOCKED'
            ? translate('该网站需要启用 JavaScript 或完成人机验证，无法在内嵌原网页中直接显示，请使用浏览器打开。')
            : msg || translate('加载原网页失败'),
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [useNativeBrowser, sourceUrl, revision]);

  return (
    <div
      style={{
        paddingLeft: leftInsetPx > 0 ? `${leftInsetPx}px` : undefined,
        paddingRight: rightInsetPx > 0 ? `${rightInsetPx}px` : undefined,
      }}
      className="relative flex min-h-0 flex-1 flex-col bg-white pt-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+98px)] transition-[padding] duration-150"
    >
      <div ref={hostRef} className="relative flex min-h-0 flex-1 flex-col">
        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 bg-[var(--plip-paper)] text-xs text-[var(--plip-ink-muted)]">
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            <span>{translate('正在加载原网页…')}</span>
          </div>
        ) : error ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-[var(--plip-paper)] px-6 text-center text-xs text-[var(--plip-ink-soft)]">
            <p>{error}</p>
            <a
              href={sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--plip-accent)] px-3 text-xs font-medium text-white hover:opacity-90"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              <span>{translate('在浏览器中打开')}</span>
            </a>
          </div>
        ) : useNativeBrowser && nativeReady ? (
          <div className="flex-1 bg-white" />
        ) : (
          <iframe
            key={`${sourceUrl}:${revision}`}
            title={sourceUrl}
            srcDoc={srcDoc}
            sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            className="h-full w-full flex-1 border-0 bg-white"
          />
        )}
      </div>
    </div>
  );
}

export async function destroyEmbeddedReaderWebView(): Promise<void> {
  if (!supportsNativeEmbeddedBrowser()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('hide_reader_webview', { destroy: true });
  } catch {
    // ignore teardown errors
  }
}

export { setReaderWebViewDesktopUa, setReaderWebViewPicker };
