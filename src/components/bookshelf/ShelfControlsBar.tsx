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
      const mobileActionBase =
        'plip-press-control inline-flex min-h-8 pointer-coarse:min-h-9 min-w-0 flex-col items-center justify-center gap-0.5 rounded-lg px-1 py-1 text-[11px] leading-tight font-medium whitespace-nowrap transition-colors enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 min-[420px]:flex-row min-[420px]:gap-1.5 min-[420px]:px-2 min-[420px]:py-0 min-[420px]:text-[12.5px]';
      return (
        <div
          data-tauri-drag-region="false"
          className="mt-1.5 flex flex-col gap-2 page-desktop:hidden"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  const allVisibleIds = libraryShelfBooks.map((b) => b.id);
                  onSetSelectedIds(allSelected ? new Set() : new Set(allVisibleIds));
                }}
                aria-pressed={allSelected}
                className="plip-nav-hit relative inline-flex h-7.5 pointer-coarse:h-8 shrink-0 cursor-pointer items-center gap-2 text-[13px] pointer-coarse:text-[13.5px] font-medium text-[var(--plip-ink)] transition-opacity active:opacity-70"
              >
                <span
                  aria-hidden="true"
                  className={`grid size-4 shrink-0 place-items-center rounded-[5px] transition-colors ${
                    allSelected
                      ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
                      : 'bg-[var(--plip-ctrl-well)]'
                  }`}
                >
                  {allSelected && <Check className="size-2.5" />}
                </span>
                <span>{allSelected ? translate('取消全选') : translate('全选')}</span>
              </button>
              {hasSelection && (
                <span className="truncate text-[12px] font-medium tabular-nums text-[var(--plip-ink-muted)]">
                  {translate('已选 {count} / {total} 个', {
                    count: selectedIds.size,
                    total: libraryShelfBooks.length,
                  })}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                onExitManageMode();
              }}
              className="plip-nav-hit relative inline-flex h-7.5 pointer-coarse:h-8 shrink-0 cursor-pointer items-center px-1 text-[13px] pointer-coarse:text-[13.5px] font-semibold text-[var(--plip-accent)] transition-opacity hover:opacity-80 active:opacity-65"
            >
              {translate('完成')}
            </button>
          </div>

          <div
            role="toolbar"
            aria-label={translate('整理')}
            className="plip-eink-card grid grid-cols-4 gap-1 rounded-xl bg-[color-mix(in_srgb,var(--plip-ink)_5.5%,transparent)] p-1 dark:bg-[color-mix(in_srgb,var(--plip-ink)_8%,transparent)]"
          >
            <button
              type="button"
              data-batch-group-trigger="true"
              aria-expanded={batchGroupOpen}
              onClick={onToggleBatchGroupOpen}
              disabled={!hasSelection}
              className={`${mobileActionBase} ${
                batchGroupOpen
                  ? 'bg-[var(--plip-accent-soft-solid)] font-semibold text-[var(--plip-accent)]'
                  : 'text-[var(--plip-ink-soft)] enabled:hover:bg-[var(--plip-surface)] enabled:hover:text-[var(--plip-ink)]'
              }`}
            >
              <FolderPlus className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{translate('移至分组')}</span>
            </button>
            <button
              type="button"
              aria-label={translate('标记已读完')}
              onClick={() => onApplyBatchUpdate({ finished: true })}
              disabled={!hasSelection}
              className={`${mobileActionBase} text-[var(--plip-ink-soft)] enabled:hover:bg-[var(--plip-surface)] enabled:hover:text-[var(--plip-ink)]`}
            >
              <CheckCircle2 className={`size-3.5 shrink-0 ${hasSelection ? 'text-[var(--plip-success)]' : ''}`} aria-hidden="true" />
              <span className="truncate">{translate('已读完')}</span>
            </button>
            <button
              type="button"
              aria-label={showPrivateShelf ? translate('移出私密书架') : translate('移入私密书架')}
              onClick={() => onApplyBatchUpdate({ isPrivate: !showPrivateShelf })}
              disabled={!hasSelection}
              className={`${mobileActionBase} text-[var(--plip-ink-soft)] enabled:hover:bg-[var(--plip-surface)] enabled:hover:text-[var(--plip-ink)]`}
            >
              {showPrivateShelf
                ? <Unlock className="size-3.5 shrink-0" aria-hidden="true" />
                : <Lock className="size-3.5 shrink-0" aria-hidden="true" />}
              <span className="truncate">{showPrivateShelf ? translate('移出私密') : translate('移入私密')}</span>
            </button>
            <button
              type="button"
              onClick={onDeleteSelected}
              disabled={!hasSelection}
              className={`${mobileActionBase} ${
                hasSelection
                  ? 'bg-[var(--plip-danger-soft)] font-semibold text-[var(--plip-danger)] enabled:hover:bg-[var(--plip-danger-hover)]'
                  : 'text-[var(--plip-danger)]'
              }`}
            >
              <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">
                {hasSelection ? translate('删除 ({count})', { count: selectedIds.size }) : translate('删除')}
              </span>
            </button>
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

  const sortOptions = [
    { value: 'recent' as const, label: translate('最近阅读') },
    { value: 'added' as const, label: translate('最近导入') },
    { value: 'progress' as const, label: translate('阅读进度') },
    { value: 'title' as const, label: translate('按书名') },
  ];

  if (surface === 'mobile') {
    return (
      <div
        data-tauri-drag-region="false"
        className="mt-1.5 flex items-center justify-between gap-2 page-desktop:hidden"
      >
        <div
          data-fade={groups.length > 1 ? 'true' : undefined}
          className="plip-shelf-filters plip-no-scrollbar -ml-1.5 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overscroll-x-contain py-0.5 pl-1.5 pr-2"
          onClick={(event) => {
            const button = event.target instanceof Element ? event.target.closest('button') : null;
            if (button) {
              selectedFilterRef.current = button;
            }
          }}
        >
          <div role="group" className="flex shrink-0 items-center gap-0.5">
            {([
              { id: 'all', label: translate('全部') },
              { id: 'reading', label: translate('在读') },
              { id: 'finished', label: translate('已读完') },
            ] as const).map(({ id, label }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (!active) triggerHaptic('selection');
                    onSetActiveTab(id);
                  }}
                  className={`plip-nav-hit relative inline-flex h-7.5 pointer-coarse:h-8 shrink-0 cursor-pointer items-center px-2 text-[13px] pointer-coarse:text-[13.5px] leading-none whitespace-nowrap transition-colors ${
                    active
                      ? 'font-semibold text-[var(--plip-accent)] after:absolute after:inset-x-2.5 after:bottom-0.5 after:h-[2px] after:rounded-full after:bg-[var(--plip-accent)]'
                      : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          {groups.length > 1 && (
            <>
              <span aria-hidden="true" className="mx-1 h-3 w-px shrink-0 bg-[var(--plip-border-strong)]" />
              <div className="flex shrink-0 items-center gap-0.5">
                {[null, ...groups].map((grp) => {
                  const active = activeGroup === grp;
                  return (
                    <button
                      key={grp ?? ''}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        if (!active) triggerHaptic('selection');
                        onSetActiveGroup(grp);
                      }}
                      className={`plip-nav-hit relative inline-flex h-7.5 pointer-coarse:h-8 shrink-0 cursor-pointer items-center rounded-md px-2 text-[12.5px] pointer-coarse:text-[13px] leading-none whitespace-nowrap transition-colors ${
                        active
                          ? 'font-semibold text-[var(--plip-accent)]'
                          : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                      }`}
                    >
                      {grp === null ? translate('全部') : formatShelfGroup(grp)}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <div className="-mr-1 flex shrink-0 items-center gap-0.5">
          <SelectMenu<SortBy>
            label={translate('书架排序方式')}
            value={sortBy}
            onChange={onSetSortBy}
            options={sortOptions}
            comfortable
            plain
            className="!h-7.5 pointer-coarse:!h-8 !min-h-0 !gap-1 !rounded-md !px-1.5 text-[12.5px] pointer-coarse:text-[13px] leading-none"
          />
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              onSetViewMode(viewMode === 'grid' ? 'list' : 'grid');
            }}
            aria-label={viewMode === 'grid' ? translate('列表视图') : translate('网格视图')}
            title={viewMode === 'grid' ? translate('列表视图') : translate('网格视图')}
            className="plip-press-control plip-nav-hit relative grid size-7.5 pointer-coarse:size-8 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            {viewMode === 'grid' ? (
              <List className="size-[16.5px]" aria-hidden="true" />
            ) : (
              <Grid2x2 className="size-[16.5px]" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              onEnterManageMode();
            }}
            disabled={!canManageBooks}
            aria-label={translate('整理')}
            title={translate('整理')}
            className="plip-press-control plip-nav-hit relative grid size-7.5 pointer-coarse:size-8 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-35"
          >
            <CheckCircle2 className="size-[16.5px]" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  const sortSelect = (
    <SelectMenu<SortBy>
      label={translate('书架排序方式')}
      value={sortBy}
      onChange={onSetSortBy}
      options={sortOptions}
      comfortable
      className="leading-4"
    />
  );

  return (
    <div
      className="plip-aura-controls mb-5 hidden items-center justify-between gap-2.5 page-desktop:flex"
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

      {/* Right-side compact controls */}
      <div className="ml-auto flex shrink-0 items-center gap-1.5 page-desktop:gap-2.5">
        {sortSelect}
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
