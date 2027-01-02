import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  claimGlobalPlayback,
  registerPassivePlaybackStopper,
  releaseGlobalPlayback,
} from '../../lib/audio/globalPlaybackCoordinator';
import { translate } from '../../lib/i18n';
import { handleExternalLinkClick, openExternalUrl } from '../../lib/web/siteLinks';
import { isVideoWebsiteUrl } from '../../lib/web/videoWebsite';
import {
  getReaderWebViewNavState,
  listenReaderWebBarAction,
  listenReaderWebViewMediaPlay,
  pauseReaderWebViewMedia,
  syncReaderWebViewBar,
} from '../../lib/web/webNativeBridge';
import {
  destroyEmbeddedReaderWebView,
  setReaderWebViewDesktopUa,
  setReaderWebViewPicker,
  supportsNativeEmbeddedBrowser,
  type WebReaderMode,
} from './readerWebViewBridge';
import type { ReaderWebViewNavState } from '../../lib/web/webTypes';
import type { WebParseOptions } from '../../lib/web/webPageExtractor';
import type { ReaderTheme } from '../../types/book';
import {
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  X,
} from '../icons/IconfontIcons';

export type WebAutoImportBannerPhase = 'idle' | 'waiting' | 'extracting' | 'manual_auth' | 'manual_timeout';

function resolveAutoImportBannerText(phase: WebAutoImportBannerPhase): string {
  switch (phase) {
    case 'waiting':
      return translate('正在加载原网页，加载完成后将自动提取正文…');
    case 'extracting':
      return translate('正在提取正文…');
    case 'manual_auth':
      return translate('页面需要登录或验证，完成后点击「刷新」或切换到「阅读」');
    case 'manual_timeout':
      return translate('未能自动提取正文，可点击「刷新」重试或切换到「阅读」');
    default:
      return '';
  }
}

function readComputedAccentColor(paperTheme: ReaderTheme): string {
  const fallback = paperTheme === 'dark' ? '#3397f5' : '#1b88ee';
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback;
  const surface = document.querySelector<HTMLElement>('.plip-paper-surface') ?? document.documentElement;
  const value = window.getComputedStyle(surface).getPropertyValue('--plip-accent').trim();
  return value || fallback;
}

function computeFloatingTopOffset(): number {
  if (typeof window === 'undefined') return 8;
  const isCoarse = window.matchMedia?.('(pointer: coarse)')?.matches ?? false;
  return !isCoarse && window.innerWidth >= 640 ? 8 : 12;
}

interface ReaderWebUrlBarProps {
  sourceUrl: string;
  liveNavState?: ReaderWebViewNavState | null;
  mode: WebReaderMode;
  visible: boolean;
  /** When true (macOS/iOS/Android Tauri source mode), drive the native floating frosted pill above the child WebView instead of rendering an HTML duplicate. */
  nativeFloatingOverlay?: boolean;
  /** True while a modal or full-screen drawer suspends the native child WebView. */
  nativeSuspended?: boolean;
  /** True once the native child WebView is mounted and ready for layout sync. */
  nativeSurfaceReady?: boolean;
  /** Current reader paper theme for syncing the native floating pill's frosted material & colors. */
  paperTheme?: ReaderTheme;
  /** Report bottom clearance only for platforms without a native floating overlay (Windows/Linux Tauri fallback). */
  reportClearance?: boolean;
  loading?: boolean;
  /** Suppress article-style content extraction (e.g. for video books). */
  disableExtract?: boolean;
  autoImportPhase?: WebAutoImportBannerPhase;
  onDismissAutoImportHint?: () => void;
  onModeChange: (mode: WebReaderMode) => void;
  onNavigateUrl: (url: string, force?: boolean, options?: WebParseOptions) => Promise<boolean | void>;
  onParseCurrentPage?: (options?: WebParseOptions) => Promise<boolean | void>;
  onClearanceChange?: (clearancePx: number) => void;
  onNativeFloatingBarUnsupported?: () => void;
}

export function ReaderWebUrlBar({
  sourceUrl,
  liveNavState,
  mode,
  visible,
  nativeFloatingOverlay = false,
  nativeSuspended = false,
  nativeSurfaceReady = false,
  paperTheme = 'light',
  reportClearance = false,
  loading = false,
  disableExtract = false,
  autoImportPhase = 'idle',
  onDismissAutoImportHint,
  onModeChange,
  onNavigateUrl,
  onParseCurrentPage,
  onClearanceChange,
  onNativeFloatingBarUnsupported,
}: ReaderWebUrlBarProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onClearanceChangeRef = useRef(onClearanceChange);
  onClearanceChangeRef.current = onClearanceChange;
  const onModeChangeRef = useRef(onModeChange);
  onModeChangeRef.current = onModeChange;
  const onNavigateUrlRef = useRef(onNavigateUrl);
  onNavigateUrlRef.current = onNavigateUrl;
  const onParseCurrentPageRef = useRef(onParseCurrentPage);
  onParseCurrentPageRef.current = onParseCurrentPage;
  const onDismissAutoImportHintRef = useRef(onDismissAutoImportHint);
  onDismissAutoImportHintRef.current = onDismissAutoImportHint;
  const onNativeUnsupportedRef = useRef(onNativeFloatingBarUnsupported);
  onNativeUnsupportedRef.current = onNativeFloatingBarUnsupported;

  const effectiveUrl = (mode === 'source' && liveNavState?.url) ? liveNavState.url : sourceUrl;
  const effectiveUrlRef = useRef(effectiveUrl);
  effectiveUrlRef.current = effectiveUrl;
  const [urlInput, setUrlInput] = useState(effectiveUrl);
  const [inputFocused, setInputFocused] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [floatingTopOffset, setFloatingTopOffset] = useState<number>(computeFloatingTopOffset);

  useEffect(() => {
    if (!inputFocused) {
      setUrlInput(effectiveUrl);
    }
  }, [effectiveUrl, inputFocused]);

  useEffect(() => {
    if (!nativeFloatingOverlay) return;
    const onResize = () => setFloatingTopOffset(computeFloatingTopOffset());
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [nativeFloatingOverlay]);

  const busy = loading || submitting || autoImportPhase === 'extracting' || Boolean(mode === 'source' && liveNavState?.loading);

  // Only measure and push down the webpage on platforms without a native floating overlay (Windows/Linux Tauri fallback).
  useLayoutEffect(() => {
    if (!reportClearance || mode !== 'source' || nativeFloatingOverlay) {
      onClearanceChangeRef.current?.(0);
      return;
    }
    const el = barRef.current;
    if (!el) return;
    let last = -1;
    const measure = () => {
      const next = Math.ceil(el.offsetTop + el.offsetHeight + 8);
      if (next !== last) {
        last = next;
        onClearanceChangeRef.current?.(next);
      }
    };
    measure();
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [reportClearance, mode, nativeFloatingOverlay, autoImportPhase]);

  const runAction = useCallback(async (fn: () => Promise<unknown>) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await fn();
    } finally {
      setSubmitting(false);
    }
  }, [submitting]);
  const runActionRef = useRef(runAction);
  runActionRef.current = runAction;

  const readerLabel = translate('阅读');
  const sourceLabel = translate('原网页');
  const placeholderText = translate('输入网址并回车导入…');
  const reloadTooltip = mode === 'source' ? translate('刷新') : translate('重新提取网页');
  const externalTooltip = translate('在浏览器中打开');
  const dismissTooltip = translate('关闭');
  const extractLabel = translate('提取');
  const extractTooltip = translate('提取当前页');
  const canExtractCurrentPage =
    mode === 'source' &&
    Boolean(onParseCurrentPage) &&
    !disableExtract &&
    !isVideoWebsiteUrl(effectiveUrl);
  const bannerText = resolveAutoImportBannerText(autoImportPhase);
  const bannerDismissible =
    (autoImportPhase === 'manual_auth' || autoImportPhase === 'manual_timeout') &&
    Boolean(onDismissAutoImportHint);

  // Sync state to the native floating frosted URL pill (macOS / iOS / Android).
  useEffect(() => {
    if (!nativeFloatingOverlay) return;
    let cancelled = false;
    const accentColor = readComputedAccentColor(paperTheme);
    void syncReaderWebViewBar({
      visible: mode === 'source' && !nativeSuspended,
      url: effectiveUrl,
      placeholder: placeholderText,
      loading: busy,
      submitting,
      readerLabel,
      sourceLabel,
      reloadTooltip,
      externalTooltip,
      dismissTooltip,
      showExtract: canExtractCurrentPage,
      extractLabel,
      extractTooltip,
      theme: paperTheme,
      accentColor,
      topOffset: floatingTopOffset,
      bannerPhase: autoImportPhase,
      bannerText,
      bannerDismissible,
    }).then((ok) => {
      if (!cancelled && !ok) {
        onNativeUnsupportedRef.current?.();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    nativeFloatingOverlay,
    nativeSuspended,
    nativeSurfaceReady,
    mode,
    effectiveUrl,
    placeholderText,
    busy,
    submitting,
    readerLabel,
    sourceLabel,
    reloadTooltip,
    externalTooltip,
    dismissTooltip,
    canExtractCurrentPage,
    extractLabel,
    extractTooltip,
    paperTheme,
    floatingTopOffset,
    autoImportPhase,
    bannerText,
    bannerDismissible,
  ]);

  // Listen for actions triggered from the native floating pill (macOS / iOS / Android).
  useEffect(() => {
    if (!nativeFloatingOverlay) return;
    return listenReaderWebBarAction((event) => {
      switch (event.action) {
        case 'switch_reader':
          onModeChangeRef.current('reader');
          break;
        case 'navigate': {
          const target = (event.url || '').trim();
          if (target) {
            void runActionRef.current(() => onNavigateUrlRef.current(target, true));
          }
          break;
        }
        case 'reload': {
          const target = (event.url || effectiveUrlRef.current).trim();
          if (target) {
            void runActionRef.current(() =>
              onNavigateUrlRef.current(target, true, {
                preferLiveWebView: true,
                allowCrossHostLiveCapture: true,
              }),
            );
          }
          break;
        }
        case 'extract': {
          if (onParseCurrentPageRef.current) {
            void runActionRef.current(() =>
              onParseCurrentPageRef.current!({
                force: true,
                preferLiveWebView: true,
                allowCrossHostLiveCapture: true,
              }),
            );
          }
          break;
        }
        case 'open_external': {
          const target = (event.url || effectiveUrlRef.current).trim();
          if (target) {
            void openExternalUrl(target).catch((err) => {
              console.warn('Could not open external URL', err);
            });
          }
          break;
        }
        case 'dismiss_banner':
          onDismissAutoImportHintRef.current?.();
          break;
      }
    });
  }, [nativeFloatingOverlay]);

  // Belt-and-suspenders: hide the native floating pill when leaving native overlay mode or unmounting.
  useEffect(() => {
    if (!nativeFloatingOverlay) return;
    return () => {
      void syncReaderWebViewBar({
        visible: false,
        url: effectiveUrlRef.current,
        placeholder: '',
        loading: false,
        submitting: false,
        readerLabel: '',
        sourceLabel: '',
        reloadTooltip: '',
        externalTooltip: '',
        dismissTooltip: '',
        showExtract: false,
        extractLabel: '',
        extractTooltip: '',
        theme: paperTheme,
        accentColor: '#1b88ee',
        topOffset: 8,
        bannerPhase: 'idle',
        bannerText: '',
        bannerDismissible: false,
      });
    };
  }, [nativeFloatingOverlay]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed || submitting) return;
    inputRef.current?.blur();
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

  const handleExtractCurrentPage = async () => {
    if (submitting || !onParseCurrentPage) return;
    await runAction(() =>
      onParseCurrentPage({
        force: true,
        preferLiveWebView: true,
        allowCrossHostLiveCapture: true,
      }),
    );
  };

  if (nativeFloatingOverlay) {
    return null;
  }

  const shown = visible || mode === 'source';

  return (
    <div
      ref={barRef}
      data-reader-topbar-zone="true"
      inert={!shown}
      aria-hidden={shown ? undefined : true}
      className={`plip-reader-chrome pointer-events-none absolute inset-x-0 top-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+56px)] page-desktop:top-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+52px)] z-[var(--plip-z-hud)] flex flex-col items-center gap-1.5 pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] sm:pl-[max(1.5rem,env(safe-area-inset-left,0px))] sm:pr-[max(1.5rem,env(safe-area-inset-right,0px))] ${
        shown ? 'translate-y-0 opacity-100' : '-translate-y-2 opacity-0'
      }`}
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        className="pointer-events-auto flex w-full max-w-3xl items-center gap-1 overflow-hidden rounded-full bg-[var(--plip-paper)] p-1 pl-2.5 shadow-[var(--plip-toolbar-shadow)] transition focus-within:shadow-[var(--plip-elev-focus)]"
      >
        <input
          ref={inputRef}
          type="text"
          value={urlInput}
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          onChange={(event) => setUrlInput(event.target.value)}
          placeholder={placeholderText}
          aria-label={translate('源网页地址')}
          spellCheck={false}
          className="select-text h-7 min-w-0 flex-1 bg-transparent text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none"
        />

        <button
          type="button"
          onClick={() => void handleReload()}
          disabled={submitting}
          title={reloadTooltip}
          aria-label={reloadTooltip}
          className="relative plip-nav-hit inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
        >
          <RefreshCw className={`size-3.5 ${busy ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
        </button>

        {canExtractCurrentPage && (
          <button
            type="button"
            disabled={submitting || autoImportPhase === 'extracting'}
            onClick={() => void handleExtractCurrentPage()}
            title={extractTooltip}
            aria-label={extractTooltip}
            data-variant="primary"
            data-size="xs"
            className="plip-btn plip-press-control plip-nav-hit relative shrink-0 whitespace-nowrap"
          >
            <Sparkles className="size-[11px] shrink-0" aria-hidden="true" />
            <span className="hidden min-[360px]:inline">{extractLabel}</span>
          </button>
        )}

        <div
          role="group"
          aria-label={translate('网页阅读模式')}
          className="flex shrink-0 items-center gap-[2px] rounded-full bg-[var(--plip-ctrl-fill)] p-[2px] whitespace-nowrap text-[11px] font-medium"
        >
          <button
            type="button"
            aria-pressed={mode === 'reader'}
            onClick={() => onModeChange('reader')}
            className={`plip-nav-hit relative cursor-pointer whitespace-nowrap rounded-[var(--plip-control-radius-md)] px-2.5 py-1 font-medium leading-snug transition ${
              mode === 'reader'
                ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-elev-ctrl)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]'
                : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
            }`}
          >
            {readerLabel}
          </button>
          <button
            type="button"
            aria-pressed={mode === 'source'}
            onClick={() => onModeChange('source')}
            className={`plip-nav-hit relative cursor-pointer whitespace-nowrap rounded-[var(--plip-control-radius-md)] px-2.5 py-1 font-medium leading-snug transition ${
              mode === 'source'
                ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-elev-ctrl)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]'
                : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
            }`}
          >
            {sourceLabel}
          </button>
        </div>

        <a
          href={effectiveUrl}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => handleExternalLinkClick(event, effectiveUrl)}
          title={externalTooltip}
          aria-label={externalTooltip}
          className="relative plip-nav-hit inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
        >
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </a>
      </form>

      {mode === 'source' && autoImportPhase !== 'idle' && (
        <div
          role="status"
          className={`pointer-events-auto inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium ${
            autoImportPhase === 'waiting' || autoImportPhase === 'extracting'
              ? 'bg-[var(--plip-paper)] text-[var(--plip-ink-soft)] shadow-[var(--plip-toolbar-shadow)]'
              : 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[var(--plip-popover-shadow)]'
          }`}
        >
          {(autoImportPhase === 'waiting' || autoImportPhase === 'extracting') && (
            <LoaderCircle className="size-3 shrink-0 text-[var(--plip-accent)] motion-safe:animate-spin" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">{bannerText}</span>
          {bannerDismissible && onDismissAutoImportHint && (
            <button
              type="button"
              onClick={onDismissAutoImportHint}
              aria-label={dismissTooltip}
              className="plip-nav-hit relative inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--plip-on-accent)] opacity-80 transition hover:bg-current/15 hover:opacity-100"
            >
              <X className="size-2.5" aria-hidden="true" />
            </button>
          )}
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
  /** Measured bottom clearance in CSS px below ReaderTopBar (including safe-area top inset and any docked status banner). */
  topClearancePx?: number;
  /** Left inset in CSS px (for wide-desktop split view with a left slide drawer). */
  leftInsetPx?: number;
  /** Right inset in CSS px (for wide-desktop split view with AI/Notes/Search drawer). */
  rightInsetPx?: number;
  desktopMode?: boolean;
  onNavStateChange?: (state: ReaderWebViewNavState) => void;
  onNativeReadyChange?: (ready: boolean) => void;
}

export function ReaderOriginalWebSurface({
  sourceUrl,
  revision,
  suspended = false,
  topClearancePx = 0,
  leftInsetPx = 0,
  rightInsetPx = 0,
  desktopMode = true,
  onNavStateChange,
  onNativeReadyChange,
}: ReaderOriginalWebSurfaceProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onNavStateChangeRef = useRef(onNavStateChange);
  onNavStateChangeRef.current = onNavStateChange;
  const onNativeReadyChangeRef = useRef(onNativeReadyChange);
  onNativeReadyChangeRef.current = onNativeReadyChange;

  const useNativeBrowser = supportsNativeEmbeddedBrowser();
  const [nativeReady, setNativeReady] = useState(false);
  const [srcDoc, setSrcDoc] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const pauseEmbeddedMedia = useCallback(() => {
    if (useNativeBrowser) {
      void pauseReaderWebViewMedia();
      return;
    }
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument;
      if (doc) {
        const nodes = doc.querySelectorAll<HTMLMediaElement>('video, audio');
        for (const node of nodes) {
          if (!node.paused) {
            try { node.pause(); } catch {}
          }
        }
      }
    } catch {
      // Cross-origin frame
    }
    try {
      iframe.contentWindow?.postMessage('{"event":"command","func":"pauseVideo","args":""}', '*');
    } catch {
      // Ignore postMessage errors
    }
  }, [useNativeBrowser]);

  // Register passive global-playback stopper while the embedded webpage is active
  // so starting ANY Plip player (audiobook, TTS, video, word lookup, etc.) pauses
  // playback inside 原网页 immediately.
  useEffect(() => {
    if (suspended) {
      releaseGlobalPlayback('embedded-webpage', pauseEmbeddedMedia);
      return;
    }
    const unregisterPassive = registerPassivePlaybackStopper('embedded-webpage', pauseEmbeddedMedia);
    const unlistenMediaPlay = useNativeBrowser
      ? listenReaderWebViewMediaPlay(() => {
          claimGlobalPlayback({
            id: 'embedded-webpage',
            stop: pauseEmbeddedMedia,
          });
        })
      : () => {};
    return () => {
      unlistenMediaPlay();
      unregisterPassive();
      releaseGlobalPlayback('embedded-webpage', pauseEmbeddedMedia);
    };
  }, [suspended, useNativeBrowser, pauseEmbeddedMedia]);

  const syncNavMediaFocus = useCallback(
    (nav: ReaderWebViewNavState | null | undefined) => {
      if (!nav) return;
      if (nav.mediaPlaying === true) {
        claimGlobalPlayback({
          id: 'embedded-webpage',
          stop: pauseEmbeddedMedia,
        });
      } else if (nav.mediaPlaying === false) {
        releaseGlobalPlayback('embedded-webpage', pauseEmbeddedMedia);
      }
    },
    [pauseEmbeddedMedia],
  );
  const syncNavMediaFocusRef = useRef(syncNavMediaFocus);
  syncNavMediaFocusRef.current = syncNavMediaFocus;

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
    onNativeReadyChangeRef.current?.(false);

    const getBounds = () => {
      const rect = hostRef.current?.getBoundingClientRect();
      return {
        x: Math.max(0, Math.round(rect?.left ?? leftInsetPx)),
        y: Math.max(0, Math.round(rect?.top ?? 44)),
        width: Math.max(100, Math.round(rect?.width ?? Math.max(200, window.innerWidth - leftInsetPx - rightInsetPx))),
        height: Math.max(100, Math.round(rect?.height ?? Math.max(200, window.innerHeight - 44))),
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
        onNativeReadyChangeRef.current?.(true);
        const nav = await getReaderWebViewNavState();
        if (active && nav) {
          syncNavMediaFocusRef.current(nav);
          onNavStateChangeRef.current?.(nav);
        }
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
              syncNavMediaFocusRef.current(fresh);
              onNavStateChangeRef.current?.(fresh);
            } else if (active) {
              syncNavMediaFocusRef.current(event.payload);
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
        if (active && fresh) {
          syncNavMediaFocusRef.current(fresh);
          onNavStateChangeRef.current?.(fresh);
        }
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

  // Sync bounds smoothly when side drawers or toolbar height change.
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
  }, [useNativeBrowser, suspended, nativeReady, topClearancePx, leftInsetPx, rightInsetPx]);

  // Web fallback: fetch sanitized HTML into srcDoc
  useEffect(() => {
    if (useNativeBrowser) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void import('../../lib/web/webPageExtractor')
      .then(({ fetchOriginalWebPageSrcDoc }) =>
        fetchOriginalWebPageSrcDoc(sourceUrl, controller.signal, revision > 0),
      )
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
        paddingTop: topClearancePx > 0 ? `${topClearancePx}px` : undefined,
        paddingLeft: leftInsetPx > 0 ? `${leftInsetPx}px` : undefined,
        paddingRight: rightInsetPx > 0 ? `${rightInsetPx}px` : undefined,
      }}
      className="relative flex min-h-0 flex-1 flex-col bg-[var(--plip-paper)] pt-[calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+44px)] transition-[padding-left,padding-right] duration-300 ease-out"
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
              onClick={(event) => handleExternalLinkClick(event, sourceUrl)}
              data-variant="primary"
              data-size="md"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              <span>{translate('在浏览器中打开')}</span>
            </a>
          </div>
        ) : useNativeBrowser && nativeReady ? (
          <div className="flex-1 bg-[var(--plip-paper)]" />
        ) : (
          <iframe
            ref={iframeRef}
            key={`${sourceUrl}:${revision}`}
            title={sourceUrl}
            srcDoc={srcDoc}
            sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            onLoad={() => {
              const doc = iframeRef.current?.contentDocument;
              if (!doc) return;
              const onMediaPlay = (ev: Event) => {
                const target = ev.target as Element | null;
                if (target && (target.tagName === 'VIDEO' || target.tagName === 'AUDIO')) {
                  claimGlobalPlayback({
                    id: 'embedded-webpage',
                    stop: pauseEmbeddedMedia,
                  });
                }
              };
              doc.addEventListener('play', onMediaPlay, true);
              doc.addEventListener('playing', onMediaPlay, true);
            }}
            className="h-full w-full flex-1 border-0 bg-[var(--plip-paper)]"
          />
        )}
      </div>
    </div>
  );
}

export {
  destroyEmbeddedReaderWebView,
  setReaderWebViewDesktopUa,
  setReaderWebViewPicker,
  supportsNativeEmbeddedBrowser,
  type WebReaderMode,
};
