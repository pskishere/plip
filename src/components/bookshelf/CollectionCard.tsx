import { memo } from 'react';
import { translate } from '../../lib/i18n';
import { Layers, Trash2 } from '../icons/IconfontIcons';
import { YoutubeIcon } from '../icons/YoutubeIcon';
import type { CollectionMeta } from '../../types/book';
import { normalizeImageUrl } from '../../lib/utils/imageUrl';

/**
 * A collection sitting in the shelf grid.
 *
 * A collection is not a book of its own: it is an entry that groups the
 * books and videos filed under it. So it takes the same slot and the same
 * cover proportions as a book card, and opens the collection instead.
 */
export const CollectionCard = memo(function CollectionCard({
  collection, count, active, onOpen, onDelete,
}: {
  collection: CollectionMeta;
  /** How many shelf entries currently belong to this collection. */
  count: number;
  active: boolean;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const isYoutube = collection.source !== 'manual';
  const coverUrl = normalizeImageUrl(collection.cover);
  return (
    <div className="group relative flex flex-col">
      <button
        type="button"
        onClick={() => onOpen(collection.id)}
        aria-pressed={active}
        aria-label={translate("打开合集「{title}」", { title: collection.title })}
        className="plip-press-surface relative flex cursor-pointer flex-col text-left"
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
          {isYoutube && (
            <span className="absolute bottom-1.5 left-1.5 z-[3]">
              <YoutubeIcon className="h-3.5 w-3.5" />
            </span>
          )}
          {active && (
            <span className="absolute inset-0 z-[2] ring-2 ring-[var(--plip-accent)] ring-inset" />
          )}
        </span>

        <span className="mt-1.5 block text-left">
          <span className="line-clamp-2 block text-[11px] @[480px]/shelf:text-[13px] font-semibold leading-[1.3] @[480px]/shelf:leading-[1.35] text-[var(--plip-ink)] transition-colors group-hover:text-[var(--plip-accent)]">
            {collection.title}
          </span>
          <span className="mt-0.5 block truncate text-[9.5px] text-[var(--plip-ink-muted)] @[480px]/shelf:text-[10.5px]">
            {translate("合集 · {count} 个条目", { count })}
          </span>
        </span>
      </button>

      <button
        type="button"
        onClick={(event) => { event.stopPropagation(); onDelete(collection.id); }}
        aria-label={translate("删除合集")}
        title={translate("删除合集")}
        className="absolute right-1 top-1 z-[4] grid size-7 cursor-pointer place-items-center rounded-full text-white opacity-90 transition sm:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:-top-1 pointer-coarse:-right-1 pointer-coarse:size-11"
      >
        <span className="grid size-4.5 @[480px]/shelf:size-5 place-items-center rounded-full bg-black/52 transition-colors group-hover:bg-black/72">
          <Trash2 className="size-2.5 @[480px]/shelf:size-3" />
        </span>
      </button>
    </div>
  );
});


