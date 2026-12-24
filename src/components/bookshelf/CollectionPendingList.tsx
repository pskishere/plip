import { memo, type ComponentType } from 'react';
import { translate } from '../../lib/i18n';
import { Layers } from '../icons/IconfontIcons';
import type { CollectionPendingItem } from '../../types/book';
import { normalizeImageUrl } from '../../lib/utils/imageUrl';
import { formatClockShort } from '../../lib/utils/clock.ts';

/**
 * The unimported entries of a collection.
 *
 * A YouTube collection knows about far more videos than the user wants on
 * the shelf at once, so the ones that are not imported yet stay listed here
 * with a button to bring them in.
 *
 * The component is purely presentational: the surrounding page owns the
 * header, the busy state and the actions, so the collection reads as one
 * block instead of two competing bars.
 */
export const CollectionPendingList = memo(function CollectionPendingList({
  items, busy, error, hasKnownVideos, sourceIcon: SourceIcon, onImport, onRefresh,
}: {
  /** The entries that are not on the shelf yet. */
  items: CollectionPendingItem[];
  /** The video id being imported, or a sentinel for the bulk actions. */
  busy: string | null;
  error: string;
  /** Whether the source ever listed any video for this collection. */
  hasKnownVideos: boolean;
  sourceIcon?: ComponentType<{ className?: string }>;
  onImport: (videoId: string) => void;
  onRefresh: () => void;
}) {
  if (!items.length) {
    if (busy === '__refresh__') {
      return (
        <p className="rounded-xl bg-[var(--plip-surface-muted)]/60 px-3 py-3 text-center text-[11px] text-[var(--plip-ink-muted)]">
          {translate('正在加载…')}
        </p>
      );
    }
    if (error) {
      return (
        <p role="alert" className="rounded-xl bg-[var(--plip-surface-muted)]/60 px-3 py-3 text-center text-[11px] leading-relaxed text-[var(--plip-danger)]">
          {error}
        </p>
      );
    }
    if (!hasKnownVideos) {
      return (
        <div className="rounded-xl bg-[var(--plip-surface-muted)]/60 px-3 py-4 text-center">
          <p className="text-[11px] text-[var(--plip-ink-muted)]">
            {translate('这个合集还没有视频，可以先去 YouTube 读取一次。')}
          </p>
          <button
            type="button"
            onClick={onRefresh}
            disabled={busy !== null}
            className="mt-2 h-8 cursor-pointer rounded-xl bg-[var(--plip-surface-muted)] px-3 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-60"
          >
            {busy === '__refresh__' ? translate('正在加载…') : translate('读取合集视频')}
          </button>
        </div>
      );
    }
    return (
      <p className="rounded-xl bg-[var(--plip-surface-muted)]/60 px-3 py-3 text-center text-[11px] text-[var(--plip-ink-muted)]">
        {translate('这个合集的视频都已导入书架。')}
      </p>
    );
  }

  return (
    <div>
      {error && (
        <p role="alert" className="mb-1.5 px-2 text-[11px] leading-relaxed text-[var(--plip-danger)]">{error}</p>
      )}
      <ul className="space-y-0.5">
        {items.map((item) => (
          <li key={item.videoId}>
            <div className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 transition hover:bg-[var(--plip-surface-hover)]">
              {normalizeImageUrl(item.thumbnail) ? (
                <img src={normalizeImageUrl(item.thumbnail)} alt="" className="h-6 w-11 shrink-0 rounded object-cover" loading="lazy" />
              ) : (
                <span className="grid h-6 w-11 shrink-0 place-items-center text-[var(--plip-ink-muted)]">
                  {SourceIcon ? <SourceIcon className="h-3.5 w-3.5" /> : <Layers className="h-3.5 w-3.5" />}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--plip-ink)]">{item.title}</span>
              {item.durationSeconds > 0 && (
                <span className="shrink-0 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                  {formatClockShort(item.durationSeconds)}
                </span>
              )}
              <button
                type="button"
                onClick={() => onImport(item.videoId)}
                disabled={busy !== null}
                className="h-7 shrink-0 cursor-pointer rounded-lg px-2.5 text-[11.5px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft)] disabled:opacity-60"
              >
                {busy === item.videoId ? translate('导入中…') : translate('导入')}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
});
