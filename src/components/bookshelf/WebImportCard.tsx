import { useId, type RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { BookOpen, CircleAlert, Globe, Link2, LoaderCircle, Plus, X } from '../icons/IconfontIcons';

export type WebImportTarget = 'read' | 'shelf';

interface WebImportCardProps {
  url: string;
  inputRef: RefObject<HTMLInputElement | null>;
  busyTarget: WebImportTarget | null;
  error: string | null;
  onUrlChange: (value: string) => void;
  onClearUrl: () => void;
  onSubmit: (openAfterImport: boolean) => void;
  onClose: () => void;
}

function GlobeBadgeIcon({ className }: { className?: string }) {
  return <Globe className={className} aria-hidden="true" />;
}

function LinkGlyph({ className }: { className?: string }) {
  return <Link2 className={className} aria-hidden="true" />;
}

export function WebImportCard({
  url,
  inputRef,
  busyTarget,
  error,
  onUrlChange,
  onClearUrl,
  onSubmit,
  onClose,
}: WebImportCardProps) {
  const hintId = useId();
  const errorId = useId();
  const busy = busyTarget !== null;
  const hasUrl = Boolean(url.trim());
  const canSubmit = hasUrl && !busy;
  const shelfBusy = busyTarget === 'shelf';
  const readBusy = busyTarget === 'read';

  const describedBy = error ? `${hintId} ${errorId}` : hintId;

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) onSubmit(true);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) {
          event.stopPropagation();
          onClose();
        }
      }}
      className="plip-web-import-card mb-3 rounded-xl p-3 text-xs sm:px-3.5 sm:py-2.5"
    >
      <div className="flex items-start gap-2.5">
        <div className="plip-web-import-badge mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg">
          <GlobeBadgeIcon className="size-3.5" />
        </div>
        <div className="min-w-0 flex-1">
          <label
            htmlFor="plip-web-import-url"
            className="block text-xs font-semibold leading-tight text-[var(--plip-ink)]"
          >
            {translate('导入网页链接')}
          </label>
          <p
            id={hintId}
            className="mt-0.5 text-[11px] leading-snug text-[var(--plip-ink-muted)]"
          >
            {translate('粘贴公开网页链接，Plip 会自动提取正文与图片并保存到书架。')}
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          aria-label={translate('关闭')}
          className="plip-close-button -mr-0.5 -mt-0.5 grid shrink-0 cursor-pointer place-items-center text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] disabled:pointer-events-none disabled:opacity-40"
        >
          <X aria-hidden="true" />
        </button>
      </div>

      <div className="mt-2.5 flex flex-col gap-1.5 sm:flex-row sm:items-center">
        <div
          className="plip-web-import-field plip-control-md group flex w-full min-w-0 shrink-0 items-center gap-1.5 transition sm:w-auto sm:flex-1 sm:shrink"
          data-invalid={error ? 'true' : undefined}
          data-disabled={busy ? 'true' : undefined}
        >
          <LinkGlyph
            className={`size-3.5 shrink-0 transition-colors ${
              error
                ? 'text-[var(--plip-danger)]'
                : 'text-[var(--plip-ink-muted)] group-focus-within:text-[var(--plip-ink-soft)]'
            }`}
          />
          <input
            id="plip-web-import-url"
            ref={inputRef}
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={busy}
            value={url}
            aria-describedby={describedBy}
            aria-invalid={error ? true : undefined}
            onChange={(event) => onUrlChange(event.target.value)}
            placeholder="https://example.com/article"
            className="h-full min-w-0 flex-1 bg-transparent text-[inherit] text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)]/80 focus:outline-none disabled:cursor-not-allowed"
          />
          {url && !busy && (
            <button
              type="button"
              onClick={() => {
                onClearUrl();
                inputRef.current?.focus();
              }}
              aria-label={translate('清空输入')}
              className="plip-close-button plip-close-clear -mr-1 cursor-pointer"
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-1.5 sm:flex sm:shrink-0 sm:items-center">
          <button
            type="button"
            disabled={!canSubmit}
            data-busy={shelfBusy ? 'true' : undefined}
            onClick={() => onSubmit(false)}
            className="plip-web-import-btn-secondary plip-nav-hit plip-control-md relative inline-flex items-center justify-center gap-1.5 font-medium whitespace-nowrap transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)]"
          >
            {shelfBusy
              ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
              : <Plus className="size-3.5 shrink-0" aria-hidden="true" />}
            <span>{shelfBusy ? translate('导入中…') : translate('添加到书架')}</span>
          </button>

          <button
            type="submit"
            disabled={!canSubmit}
            data-busy={readBusy ? 'true' : undefined}
            className="plip-web-import-btn-primary plip-nav-hit plip-control-md relative inline-flex items-center justify-center gap-1.5 font-medium whitespace-nowrap transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)]"
          >
            {readBusy
              ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
              : <BookOpen className="size-3.5 shrink-0" aria-hidden="true" />}
            <span>{readBusy ? translate('正在读取网页内容…') : translate('导入并阅读')}</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          id={errorId}
          role="alert"
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-[var(--plip-danger-soft)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--plip-danger)]"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
        </div>
      )}
    </form>
  );
}
