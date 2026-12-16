import { useEffect, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { fetchOriginalWebPageSrcDoc } from '../../lib/news/newsArticleExtractor';
import { ExternalLink, LoaderCircle, RefreshCw } from '../icons/IconfontIcons';

function supportsNativeEmbeddedBrowser(): boolean {
  if (!isTauriApp() || typeof navigator === 'undefined') return false;
  return !/Android/i.test(navigator.userAgent);
}

export type WebReaderMode = 'reader' | 'source';

interface ReaderWebUrlBarProps {
  sourceUrl: string;
  mode: WebReaderMode;
  visible: boolean;
  loading?: boolean;
  onModeChange: (mode: WebReaderMode) => void;
  onNavigateUrl: (url: string, force?: boolean) => Promise<void>;
}

export function ReaderWebUrlBar({
  sourceUrl,
  mode,
  visible,
  loading = false,
  onModeChange,
  onNavigateUrl,
}: ReaderWebUrlBarProps) {
  const [urlInput, setUrlInput] = useState(sourceUrl);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setUrlInput(sourceUrl);
  }, [sourceUrl]);

  const busy = loading || submitting;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed || busy) return;
    setSubmitting(true);
    try {
      await onNavigateUrl(trimmed, true);
    } finally {
      setSubmitting(false);
    }
  };

  const handleReload = async () => {
    const trimmed = urlInput.trim() || sourceUrl;
    if (!trimmed || busy) return;
    setSubmitting(true);
    try {
      await onNavigateUrl(trimmed, true);
    } finally {
      setSubmitting(false);
    }
  };

  const shown = visible || mode === 'source';

  return (
    <div
      inert={!shown}
      aria-hidden={shown ? undefined : true}
      className={`pointer-events-none absolute inset-x-0 top-[calc(env(safe-area-inset-top,0px)+52px)] z-30 flex justify-center px-3 transition duration-200 sm:px-6 ${
        shown ? 'translate-y-0 opacity-100' : '-translate-y-2 opacity-0'
      }`}
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        className="pointer-events-auto flex w-full max-w-2xl items-center gap-1.5 rounded-full border border-[var(--plip-border)]/80 bg-[var(--plip-paper)]/92 p-1 pl-3 shadow-[var(--plip-shadow-md)] backdrop-blur-xl backdrop-saturate-150"
      >
        <input
          type="text"
          value={urlInput}
          onChange={(event) => setUrlInput(event.target.value)}
          placeholder={translate('输入网址并回车解析…')}
          aria-label={translate('源网页地址')}
          spellCheck={false}
          className="h-7 min-w-0 flex-1 bg-transparent text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none"
        />

        <button
          type="button"
          onClick={() => void handleReload()}
          disabled={busy}
          title={translate('重新解析网页')}
          aria-label={translate('重新解析网页')}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
        >
          <RefreshCw className={`size-3.5 ${busy ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
        </button>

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
          href={sourceUrl}
          target="_blank"
          rel="noreferrer"
          title={translate('在浏览器中打开')}
          aria-label={translate('在浏览器中打开')}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
        >
          <ExternalLink className="size-3.5" aria-hidden="true" />
        </a>
      </form>
    </div>
  );
}

let latestReaderWebViewRequestId = 0;

interface ReaderOriginalWebSurfaceProps {
  sourceUrl: string;
  revision: number;
}

export function ReaderOriginalWebSurface({ sourceUrl, revision }: ReaderOriginalWebSurfaceProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const useNativeBrowser = supportsNativeEmbeddedBrowser();
  const [nativeReady, setNativeReady] = useState(false);
  const [srcDoc, setSrcDoc] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Desktop Tauri: mount a real embedded native child WebView (full JS/CSS/interactive browser)
  useEffect(() => {
    if (!useNativeBrowser) return;
    const reqId = ++latestReaderWebViewRequestId;
    let active = true;
    setLoading(true);
    setError('');
    setNativeReady(false);

    const getBounds = () => {
      const rect = hostRef.current?.getBoundingClientRect();
      return {
        x: Math.max(0, Math.round(rect?.left ?? 0)),
        y: Math.max(0, Math.round(rect?.top ?? 96)),
        width: Math.max(100, Math.round(rect?.width ?? window.innerWidth)),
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
        });
        if (!active || reqId !== latestReaderWebViewRequestId) {
          return;
        }
        setNativeReady(true);
      } catch (err) {
        if (!active || reqId !== latestReaderWebViewRequestId) return;
        const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
        setError(msg || translate('加载原网页失败'));
      } finally {
        if (active && reqId === latestReaderWebViewRequestId) setLoading(false);
      }
    })();

    const observer =
      typeof ResizeObserver !== 'undefined' && hostRef.current
        ? new ResizeObserver(() => { void syncBounds(); })
        : null;
    if (observer && hostRef.current) observer.observe(hostRef.current);
    const onResize = () => { void syncBounds(); };
    window.addEventListener('resize', onResize);

    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener('resize', onResize);
      window.setTimeout(() => {
        if (reqId !== latestReaderWebViewRequestId) return;
        void import('@tauri-apps/api/core')
          .then(({ invoke }) => invoke('hide_reader_webview', { destroy: false }))
          .catch(() => {});
      }, 0);
    };
  }, [useNativeBrowser, sourceUrl, revision]);

  // Web / mobile fallback: fetch sanitized HTML into srcDoc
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
    <div className="relative flex min-h-0 flex-1 flex-col bg-white pt-[calc(env(safe-area-inset-top,0px)+96px)]">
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
