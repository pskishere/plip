import type { MutableRefObject } from 'react';
import { translate } from '../../lib/i18n';
import { formatShelfGroup } from '../../lib/i18n/libraryLabels';
import type { BookMeta, BookMetaUpdate } from '../../types/book';
import { triggerHaptic } from '../../lib/native/haptics';
import { SelectMenu } from '../common/SelectMenu';
import {
  Check,
  CheckCircle2,
  FolderPlus,
  Grid2x2,
  List,
  Lock,
  Trash2,
  Unlock,
} from '../icons/IconfontIcons';
import type { ShelfTab, SortBy } from './bookshelfHelpers';

export function ShelfControlsBar({
  surface,
  manageMode,
  libraryShelfBooks,
  selectedIds,
  batchGroupOpen,
  showPrivateShelf,
  privateAuthPending,
  privateCount,
  groups,
  activeTab,
  activeGroup,
  sortBy,
  canManageBooks,
  viewMode,
  selectedFilterRef,
  onSetSelectedIds,
  onExitManageMode,
  onToggleBatchGroupOpen,
  onApplyBatchUpdate,
  onDeleteSelected,
  onSetActiveTab,
  onTogglePrivateShelf,
  onSetActiveGroup,
  onSetSortBy,
  onEnterManageMode,
  onSetViewMode,
}: {
  surface: 'mobile' | 'desktop';
  manageMode: boolean;
  libraryShelfBooks: readonly BookMeta[];
  selectedIds: ReadonlySet<string>;
  batchGroupOpen: boolean;
  showPrivateShelf: boolean;
  privateAuthPending: boolean;
  privateCount: number;
  groups: readonly string[];
  activeTab: ShelfTab;
  activeGroup: string | null;
  sortBy: SortBy;
  canManageBooks: boolean;
  viewMode: 'grid' | 'list';
  selectedFilterRef: MutableRefObject<Element | null>;
  onSetSelectedIds: (next: Set<string>) => void;
  onExitManageMode: () => void;
  onToggleBatchGroupOpen: () => void;
  onApplyBatchUpdate: (update: BookMetaUpdate) => void;
  onDeleteSelected: () => void;
  onSetActiveTab: (tab: ShelfTab) => void;
  onTogglePrivateShelf: () => void;
  onSetActiveGroup: (group: string | null) => void;
  onSetSortBy: (sort: SortBy) => void;
  onEnterManageMode: () => void;
  onSetViewMode: (mode: 'grid' | 'list') => void;
}) {
  if (manageMode) {
    const allSelected = libraryShelfBooks.length > 0 && libraryShelfBooks.every((b) => selectedIds.has(b.id));
    const hasSelection = selectedIds.size > 0;
    const selectAllButton = (
      <button
        type="button"
        onClick={() => {
          triggerHaptic('selection');
          const allVisibleIds = libraryShelfBooks.map((b) => b.id);
          onSetSelectedIds(allSelected ? new Set() : new Set(allVisibleIds));
        }}
        aria-pressed={allSelected}
        data-variant={allSelected ? 'soft' : 'secondary'}
        className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap"
      >
        <span
          aria-hidden="true"
          className={`grid size-3.5 shrink-0 place-items-center rounded-[4px] transition-colors ${
            allSelected
              ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
              : 'bg-[var(--plip-ctrl-well)]'
          }`}
        >
          {allSelected && <Check className="size-2.5" />}
        </span>
        <span>{allSelected ? translate('取消全选') : translate('全选')}</span>
      </button>
    );

    const selectedCountBadge = hasSelection ? (
      <span className="shrink-0 text-[12px] font-medium tabular-nums text-[var(--plip-ink-muted)]">
        {selectedIds.size}/{libraryShelfBooks.length}
      </span>
    ) : null;

    const doneButton = (
      <button
        type="button"
        onClick={() => {
          triggerHaptic('selection');
          onExitManageMode();
        }}
        data-variant="soft"
        className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap"
      >
        {translate('完成')}
      </button>
    );

    const actionButtons = (
      <>
        <button
          type="button"
          data-batch-group-trigger="true"
          aria-expanded={batchGroupOpen}
          onClick={onToggleBatchGroupOpen}
          disabled={!hasSelection}
          data-variant={batchGroupOpen ? 'soft' : 'secondary'}
          className="plip-btn plip-press-control whitespace-nowrap"
        >
          <FolderPlus className="size-3.5 shrink-0" />
          <span>{translate('移至分组')}</span>
        </button>
        <button
          type="button"
          onClick={() => onApplyBatchUpdate({ finished: true })}
          disabled={!hasSelection}
          data-variant="secondary"
          className="plip-btn plip-press-control whitespace-nowrap"
        >
          <CheckCircle2 className={`size-3.5 shrink-0 ${hasSelection ? 'text-[var(--plip-success)]' : ''}`} />
          <span>{translate('标记已读完')}</span>
        </button>
        <button
          type="button"
          onClick={() => onApplyBatchUpdate({ isPrivate: !showPrivateShelf })}
          disabled={!hasSelection}
          data-variant="secondary"
          className="plip-btn plip-press-control whitespace-nowrap"
        >
          {showPrivateShelf ? <Unlock className="size-3.5 shrink-0" /> : <Lock className="size-3.5 shrink-0" />}
          <span>{showPrivateShelf ? translate('移出私密书架') : translate('移入私密书架')}</span>
        </button>
        <button
          type="button"
          onClick={onDeleteSelected}
          disabled={!hasSelection}
          data-variant="danger"
          className={`plip-btn plip-press-control whitespace-nowrap ${
            hasSelection ? '!bg-[var(--plip-danger)] !text-[var(--plip-on-danger)] hover:!opacity-90' : ''
          }`}
        >
          <Trash2 className="size-3.5 shrink-0" />
          <span>{hasSelection ? translate('删除 ({count})', { count: selectedIds.size }) : translate('删除')}</span>
        </button>
      </>
    );

    if (surface === 'mobile') {
      return (
        <div
          data-tauri-drag-region="false"
          className="plip-aura-controls mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2 page-desktop:hidden"
        >
          <div className="flex items-center justify-between gap-2 sm:contents">
            <div className="flex items-center gap-2 sm:order-1 sm:shrink-0">
              {selectAllButton}
              {selectedCountBadge}
            </div>
            <div className="sm:order-4 sm:shrink-0">
              {doneButton}
            </div>
          </div>
          <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-[var(--plip-border)] sm:order-2 sm:block" />
          <div className="plip-no-scrollbar -mx-1.5 flex items-center gap-2 overflow-x-auto overscroll-x-contain px-1.5 py-0.5 sm:order-3 sm:-mx-0.5 sm:min-w-0 sm:flex-1 sm:px-0.5">
            {actionButtons}
          </div>
        </div>
      );
    }

    return (
      <div className="plip-aura-controls mb-5 hidden items-center gap-2 page-desktop:flex">
        <div className="flex shrink-0 items-center gap-2">
          {selectAllButton}
          {selectedCountBadge}
        </div>
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--plip-border)]" />
        <div className="plip-no-scrollbar -mx-0.5 flex min-w-0 flex-1 items-center gap-2 overflow-x-auto px-0.5 py-0.5">
          {actionButtons}
        </div>
        {doneButton}
      </div>
    );
  }

  const sortSelect = (
    <SelectMenu<SortBy>
      label={translate('书架排序方式')}
      value={sortBy}
      onChange={onSetSortBy}
      options={[
        { value: 'recent', label: translate('最近阅读') },
        { value: 'added', label: translate('最近导入') },
        { value: 'progress', label: translate('阅读进度') },
        { value: 'title', label: translate('按书名') },
      ]}
      comfortable
      className="leading-4"
    />
  );

  return (
    <div
      data-tauri-drag-region={surface === 'mobile' ? 'false' : undefined}
      className={
        surface === 'mobile'
          ? 'plip-aura-controls mt-1.5 flex items-center gap-2 page-desktop:hidden'
          : 'plip-aura-controls mb-5 hidden items-center justify-between gap-2.5 page-desktop:flex'
      }
    >
      <div
        data-fade={groups.length > 1 ? 'true' : undefined}
        className={`plip-shelf-filters plip-no-scrollbar -ml-1.5 -my-0.5 flex min-w-0 items-center gap-2 overflow-x-auto overscroll-x-contain py-1.5 pl-1.5 page-desktop:ml-0 page-desktop:mr-0 page-desktop:my-0 page-desktop:flex-1 page-desktop:gap-1.5 page-desktop:py-1 page-desktop:pl-0 page-desktop:pr-0 ${
          groups.length > 1 ? 'flex-1 pr-2.5' : 'shrink -mr-1.5 pr-1.5'
        }`}
        onClick={(event) => {
          const button = event.target instanceof Element ? event.target.closest('button') : null;
          if (button) {
            selectedFilterRef.current = button;
          }
        }}
      >
        <div className="plip-shelf-status flex shrink-0 items-center">
          {([
            { id: 'all', label: translate('全部') },
            { id: 'reading', label: translate('在读') },
            { id: 'finished', label: translate('已读完') },
          ] as const).map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={activeTab === id}
              onClick={() => {
                if (activeTab !== id) triggerHaptic('selection');
                onSetActiveTab(id);
              }}
              className="plip-shelf-status-tab"
            >
              <span>{label}</span>
            </button>
          ))}
        </div>

        {surface === 'desktop' && (
          <button
            type="button"
            aria-pressed={showPrivateShelf}
            onClick={onTogglePrivateShelf}
            disabled={privateAuthPending}
            aria-busy={privateAuthPending || undefined}
            title={translate('切换公开书架与私密书架')}
            className="plip-chip plip-press-control inline-flex shrink-0 whitespace-nowrap"
          >
            {showPrivateShelf ? (
              <Unlock className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
            ) : (
              <Lock className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
            )}
            <span>{translate('私密')}{privateCount > 0 ? ` (${privateCount})` : ''}</span>
          </button>
        )}

        {groups.length > 1 && (
          <div className="flex shrink-0 items-center gap-1.5 page-desktop:ml-1.5">
            {[null, ...groups].map((grp) => (
              <button
                key={grp ?? ''}
                type="button"
                aria-pressed={activeGroup === grp}
                data-variant="plain"
                onClick={() => {
                  if (activeGroup !== grp) triggerHaptic('selection');
                  onSetActiveGroup(grp);
                }}
                className="plip-chip plip-press-control plip-nav-hit relative shrink-0 whitespace-nowrap"
              >
                {grp === null ? translate('全部') : formatShelfGroup(grp)}
              </button>
            ))}
          </div>
        )}
      </div>

      {surface === 'mobile' && (
        <div className="shrink-0">
          {sortSelect}
        </div>
      )}

      {/* Right-side compact controls */}
      <div className="ml-auto flex shrink-0 items-center gap-1.5 page-desktop:gap-2.5">
        {surface === 'desktop' && sortSelect}
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            onEnterManageMode();
          }}
          disabled={!canManageBooks}
          className="plip-nav-hit plip-control-sm relative inline-flex items-center rounded-[var(--plip-control-radius-md)] font-medium text-[var(--plip-ink-soft)] transition enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] disabled:opacity-40"
        >
          {translate('整理')}
        </button>

        {/* Unified Grid/List Switch */}
        <div role="group" className="plip-segmented shrink-0">
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              onSetViewMode('grid');
            }}
            aria-pressed={viewMode === 'grid'}
            aria-label={translate('网格视图')}
            title={translate('网格视图')}
            className="plip-segmented-item plip-press-control !w-[calc(var(--plip-control-h-sm)-4px)] !px-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)]"
          >
            <Grid2x2 className="size-[15px] page-desktop:size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              onSetViewMode('list');
            }}
            aria-pressed={viewMode === 'list'}
            aria-label={translate('列表视图')}
            title={translate('列表视图')}
            className="plip-segmented-item plip-press-control !w-[calc(var(--plip-control-h-sm)-4px)] !px-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)]"
          >
            <List className="size-[15px] page-desktop:size-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
