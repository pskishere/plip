import { useEffect, useState } from 'react';
import { translate } from '../../lib/i18n';
import { fetchOriginalWebPageSrcDoc } from '../../lib/news/newsArticleExtractor';
import { ExternalLink, LoaderCircle, RefreshCw } from '../icons/IconfontIcons';

export type WebReaderMode = 'reader' | 'source';

interface ReaderWebUrlBarProps {
  sourceUrl: string;
  mode: WebReaderMode;
  loading?: boolean;
  onModeChange: (mode: WebReaderMode) => void;
  onNavigateUrl: (url: string, force?: boolean) => Promise<void>;
}

export function ReaderWebUrlBar({
  sourceUrl,
  mode,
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

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      className="flex h-8 min-w-0 max-w-xl flex-1 items-center gap-1 rounded-full border border-[var(--plip-border)]/80 bg-[var(--plip-surface-muted)]/75 px-1 pl-2.5"
    >
      <input
        type="text"
        value={urlInput}
        onChange={(event) => setUrlInput(event.target.value)}
        placeholder={translate('输入网址并回车解析…')}
        aria-label={translate('源网页地址')}
        spellCheck={false}
        className="h-6 min-w-0 flex-1 bg-transparent text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none"
      />

      <button
        type="button"
        onClick={() => void handleReload()}
        disabled={busy}
        title={translate('重新解析网页')}
        aria-label={translate('重新解析网页')}
        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
      >
        <RefreshCw className={`size-3 ${busy ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
      </button>

      <div
        role="group"
        aria-label={translate('网页阅读模式')}
        className="flex shrink-0 items-center rounded-full bg-[var(--plip-surface)]/80 p-0.5 text-[11px] font-medium"
      >
        <button
          type="button"
          aria-pressed={mode === 'reader'}
          onClick={() => onModeChange('reader')}
          className={`cursor-pointer rounded-full px-2 py-0.5 leading-none transition ${
            mode === 'reader'
              ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
              : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
          }`}
        >
          {translate('阅读')}
        </button>
        <button
          type="button"
          aria-pressed={mode === 'source'}
          onClick={() => onModeChange('source')}
          className={`cursor-pointer rounded-full px-2 py-0.5 leading-none transition ${
            mode === 'source'
              ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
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
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
      >
        <ExternalLink className="size-3" aria-hidden="true" />
      </a>
    </form>
  );
}

interface ReaderOriginalWebSurfaceProps {
  sourceUrl: string;
  revision: number;
}

export function ReaderOriginalWebSurface({ sourceUrl, revision }: ReaderOriginalWebSurfaceProps) {
  const [srcDoc, setSrcDoc] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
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
        setError(err instanceof Error ? err.message : translate('加载原网页失败'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [sourceUrl, revision]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-white pt-[calc(env(safe-area-inset-top,0px)+44px)]">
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
  );
}
