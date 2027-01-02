import { memo, useEffect, useState, type ComponentType } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { Layers, Trash2 } from '../icons/IconfontIcons';
import type { CollectionMeta } from '../../types/book';
import { normalizeImageUrl } from '../../lib/utils/imageUrl';

/**
 * A collection sitting in the shelf grid or list.
 *
 * A collection is not a book of its own: it is an entry that groups the
 * books and videos filed under it. So it takes the same slot and the same
 * cover proportions as a book card or row, and opens the collection instead.
 */
export const CollectionCard = memo(function CollectionCard({
  collection, count, active, list = false, badgeIcon: BadgeIcon, onOpen, onDelete,
}: {
  collection: CollectionMeta;
  /** How many shelf entries currently belong to this collection. */
  count: number;
  active: boolean;
  list?: boolean;
  badgeIcon?: ComponentType<{ className?: string }>;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const coverUrl = normalizeImageUrl(collection.cover);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!confirmDelete) return;
    const timer = window.setTimeout(() => setConfirmDelete(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmDelete]);

  const handleDeleteClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!confirmDelete) {
      triggerHaptic('warning');
      setConfirmDelete(true);
      return;
    }
    setConfirmDelete(false);
    onDelete(collection.id);
  };

  if (list) {
    return (
      <div className={`group relative flex items-center gap-1 rounded-xl px-1 transition hover:bg-[var(--plip-surface-muted)] active:bg-[var(--plip-surface-hover)] page-desktop:gap-3.5 page-desktop:px-4 ${active ? 'bg-[var(--plip-surface-muted)]' : ''}`}>
        <button
          type="button"
          onClick={() => onOpen(collection.id)}
          aria-pressed={active}
          aria-label={translate("打开合集「{title}」", { title: collection.title })}
          className="group/row flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-2.5 text-left outline-none focus:outline-none focus-visible:outline-none active:[scale:none] page-desktop:gap-3.5 page-desktop:py-3"
        >
          <span className="plip-book-cover relative block h-[60px] w-11 shrink-0 overflow-hidden bg-[var(--plip-surface-muted)]">
            {coverUrl ? (
              <img
                src={coverUrl}
                alt=""
                className="h-full w-full object-cover select-none"
                loading="lazy"
                decoding="async"
              />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-[var(--plip-ink-muted)]">
                <Layers className="size-4" aria-hidden="true" />
              </span>
            )}
            {BadgeIcon && (
              <span className="absolute bottom-1 left-1 z-[3]">
                <BadgeIcon className="h-3 w-3" />
              </span>
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span title={collection.title} className={`truncate block text-sm leading-tight font-semibold transition-colors group-hover:text-[var(--plip-accent)] group-focus-visible/row:text-[var(--plip-accent)] ${active ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink)]'}`}>
              {collection.title}
            </span>
            <span className="mt-1 block break-words text-[11px] leading-snug text-[var(--plip-ink-muted)]">
              {translate("合集 · {count} 个条目", { count })}
            </span>
          </span>
        </button>

        <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={handleDeleteClick}
            aria-label={confirmDelete ? translate("确认删除") : translate("删除合集")}
            title={confirmDelete ? translate("确认删除") : translate("删除合集")}
            className={confirmDelete
              ? 'plip-nav-hit relative inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-danger)] px-3 text-xs font-medium text-[var(--plip-on-danger)] shadow-[0_2px_8px_-2px_color-mix(in_srgb,var(--plip-danger)_38%,transparent),0_1px_2px_rgba(15,23,43,0.08)] transition hover:opacity-90'
              : 'plip-nav-hit relative group/delete grid size-7 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)]'}
          >
            {confirmDelete ? (
              <span>{translate("确认删除")}</span>
            ) : (
              <Trash2 className="size-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="group relative flex h-full flex-col">
      <button
        type="button"
        onClick={() => onOpen(collection.id)}
        aria-pressed={active}
        aria-label={translate("打开合集「{title}」", { title: collection.title })}
        className="plip-press-surface group/card relative flex flex-1 cursor-pointer flex-col text-left outline-none focus:outline-none focus-visible:outline-none"
      >
        <span className="plip-book-cover relative block aspect-[3/4.15] w-full overflow-hidden bg-[var(--plip-surface-muted)]">
          <span className="plip-press-tint" aria-hidden="true" />
          {coverUrl ? (
            <img
              src={coverUrl}
              alt=""
              className="h-full w-full object-cover select-none"
              loading="lazy"
              decoding="async"
            />
          ) : (
            <span className="flex h-full w-full items-center justify-center text-[var(--plip-ink-muted)]">
              <Layers className="h-6 w-6" aria-hidden="true" />
            </span>
          )}
          {BadgeIcon && (
            <span className="absolute bottom-1.5 left-1.5 z-[3]">
              <BadgeIcon className="h-3.5 w-3.5" />
            </span>
          )}
        </span>

        <span className="mt-1.5 block w-full min-w-0 text-left">
          <span title={collection.title} className={`truncate block text-[11px] @[480px]/shelf:text-[13px] font-semibold leading-[1.3] @[480px]/shelf:leading-[1.35] transition-colors group-hover:text-[var(--plip-accent)] group-focus-visible/card:text-[var(--plip-accent)] ${active ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink)]'}`}>
            {collection.title}
          </span>
        </span>
      </button>

      <div className="mt-auto flex min-w-0 items-center gap-0.5 pt-1">
        <span
          onClick={() => onOpen(collection.id)}
          title={translate("合集 · {count} 个条目", { count })}
          className="min-w-0 flex-1 cursor-pointer truncate text-[11px] leading-tight text-[var(--plip-ink-muted)]"
        >
          {translate("合集 · {count}", { count })}
        </span>
        <button
          type="button"
          onClick={handleDeleteClick}
          aria-label={confirmDelete ? translate("确认删除") : translate("删除合集")}
          title={confirmDelete ? translate("确认删除") : translate("删除合集")}
          className={confirmDelete
            ? 'absolute right-1.5 top-1.5 z-[4] inline-flex h-6.5 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-danger)] px-2.5 text-[11px] font-medium text-[var(--plip-on-danger)] shadow-[0_2px_8px_-2px_color-mix(in_srgb,var(--plip-danger)_38%,transparent),0_1px_2px_rgba(15,23,43,0.08)] transition hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)]'
            : 'plip-nav-hit group/delete relative -mr-1 inline-grid size-5 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] pointer-fine:absolute pointer-fine:top-1 pointer-fine:right-1 pointer-fine:z-[4] pointer-fine:mr-0 pointer-fine:size-7 pointer-fine:text-[var(--plip-popover-text)] pointer-fine:opacity-0 pointer-fine:hover:bg-transparent pointer-fine:hover:text-[var(--plip-on-danger)] pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100'}
        >
          {confirmDelete ? (
            <span>{translate("确认删除")}</span>
          ) : (
            <span className="grid size-5 place-items-center rounded-full pointer-fine:bg-[var(--plip-popover-bg)] pointer-fine:text-[var(--plip-popover-text)] pointer-fine:transition-colors pointer-fine:group-hover/delete:bg-[var(--plip-danger)] pointer-fine:group-hover/delete:text-[var(--plip-on-danger)]">
              <Trash2 className="size-3" />
            </span>
          )}
        </button>
      </div>
    </div>
  );
});
