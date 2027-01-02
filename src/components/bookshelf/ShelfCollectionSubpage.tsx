import type { ReactNode, RefObject } from 'react';
import { translate } from '../../lib/i18n';
import type { BookMeta, CollectionMeta, CollectionPendingItem } from '../../types/book';
import {
  resolveCollectionProvider,
  type CollectionSourceProvider,
} from '../../core/plugins/sourceProtocol';
import { triggerHaptic } from '../../lib/native/haptics';
import { NavBackButton } from '../common/NavBackButton';
import { SelectMenu } from '../common/SelectMenu';
import { YoutubeIcon } from '../icons/YoutubeIcon';
import { Grid2x2, List, RefreshCw } from '../icons/IconfontIcons';
import { CollectionPendingList } from './CollectionPendingList';
import {
  resolveCollectionSubpageLayout,
  syncScrolledPair,
  type ShelfTab,
  type SortBy,
} from './bookshelfHelpers';

export function ShelfCollectionSubpage({
  activeCollection,
  collectionEntered,
  collectionClosing,
  nativeMobileBack,
  pageTopInset,
  collectionHeaderRef,
  collectionViewportRef,
  collectionMotionRef,
  collectionCount,
  collectionPending,
  collectionBusy,
  collectionError,
  collectionProviders,
  collectionShelfBooks,
  activeTab,
  sortBy,
  viewMode,
  renderBook,
  onClose,
  onSetActiveTab,
  onSetSortBy,
  onSetViewMode,
  onImportAll,
  onImportItem,
  onRefresh,
}: {
  activeCollection: CollectionMeta;
  collectionEntered: boolean;
  collectionClosing: boolean;
  nativeMobileBack: boolean;
  pageTopInset: string;
  collectionHeaderRef: RefObject<HTMLElement | null>;
  collectionViewportRef: RefObject<HTMLDivElement | null>;
  collectionMotionRef: RefObject<HTMLDivElement | null>;
  collectionCount: number;
  collectionPending: CollectionPendingItem[];
  collectionBusy: string | null;
  collectionError: string;
  collectionProviders: ReadonlyArray<CollectionSourceProvider<typeof YoutubeIcon>>;
  collectionShelfBooks: readonly BookMeta[];
  activeTab: ShelfTab;
  sortBy: SortBy;
  viewMode: 'grid' | 'list';
  renderBook: (book: BookMeta, key: string, deferred?: boolean, eager?: boolean, priority?: boolean) => ReactNode;
  onClose: () => void;
  onSetActiveTab: (tab: ShelfTab) => void;
  onSetSortBy: (sort: SortBy) => void;
  onSetViewMode: (mode: 'grid' | 'list') => void;
  onImportAll: () => void;
  onImportItem: (videoId: string) => void;
  onRefresh: () => void;
}) {
  const {
    hasCollectionActions,
    hasPendingSection,
    showShelfControls,
    showBooksSection,
  } = resolveCollectionSubpageLayout({
    collectionCount,
    pendingCount: collectionPending.length,
    source: activeCollection.source,
    hasError: Boolean(collectionError),
  });

  return (
    <div
      data-opaque-subpage="true"
      data-ios-back-screen={nativeMobileBack ? '' : undefined}
      className={`${pageTopInset} plip-collection-page ${collectionEntered && !collectionClosing ? 'plip-collection-page-in' : ''} ${collectionClosing ? 'plip-collection-page-closing' : ''}`}
      inert={collectionClosing || undefined}
    >
      <header
        ref={collectionHeaderRef}
        data-tauri-drag-region="deep"
        className="group/col-header plip-nav-bar plip-page-gutter shrink-0 select-none page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex h-11 items-center gap-2 page-desktop:h-auto page-desktop:min-h-[var(--plip-control-h-lg)] page-desktop:gap-2">
          <div className="flex shrink-0 items-center gap-2">
            <NavBackButton
              onClick={onClose}
              label={translate('返回书架')}
              desktopLabel={translate('书架')}
            />
            <span aria-hidden="true" className="plip-breadcrumb-slash hidden page-desktop:inline">/</span>
          </div>

          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <h1 title={activeCollection.title} className="truncate text-[15px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
              {activeCollection.title}
            </h1>
            <p className="shrink-0 text-[11.5px] text-[var(--plip-ink-muted)]">
              {collectionCount} {translate('个条目')}
              {collectionPending.length > 0 && (
                <> · {collectionPending.length} {translate('个待导入')}</>
              )}
            </p>
          </div>

          {hasCollectionActions && (
            <div className="flex shrink-0 items-center gap-1.5">
              {collectionPending.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    onImportAll();
                  }}
                  disabled={collectionBusy !== null}
                  data-variant="soft"
                  data-size="md"
                  className="plip-btn plip-press-control plip-nav-hit relative disabled:opacity-60"
                >
                  {collectionBusy === '__all__' ? translate('正在导入…') : translate('全部导入')}
                </button>
              )}
              {activeCollection.source !== 'manual' && (
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('light');
                    onRefresh();
                  }}
                  disabled={collectionBusy !== null}
                  aria-label={translate('刷新')}
                  title={translate('刷新')}
                  data-variant="secondary"
                  data-size="md"
                  data-icon-only="true"
                  data-pill="true"
                  className="plip-btn plip-press-control plip-nav-hit relative disabled:opacity-60"
                >
                  <RefreshCw className={collectionBusy === '__refresh__' ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />
                </button>
              )}
            </div>
          )}
        </div>
      </header>
      <div ref={collectionViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
        <div
          onScroll={(event) => {
            syncScrolledPair(collectionHeaderRef.current, collectionViewportRef.current, event.currentTarget.scrollTop > 4);
          }}
          className="plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-y-contain pt-2 page-desktop:pt-3"
        >
          {showShelfControls && (
            <div className="plip-aura-controls mb-5 flex items-center gap-2 page-desktop:justify-between page-desktop:gap-3">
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
              <div className="flex flex-1 items-center gap-2 page-desktop:flex-none page-desktop:gap-2">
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
                <div role="group" className="plip-segmented ml-auto shrink-0 page-desktop:ml-0">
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
          )}
          {showBooksSection && (
            collectionShelfBooks.length === 0 ? (
              <div className={`rounded-2xl px-4 text-center text-xs text-[var(--plip-ink-muted)] ${hasPendingSection ? 'py-10' : 'py-16'}`}>
                <p>{translate('没有找到匹配的书籍')}</p>
              </div>
            ) : (
              <div
                key={viewMode}
                ref={collectionShelfBooks.length <= 30 ? collectionMotionRef : undefined}
                className={viewMode === 'grid' ? 'plip-shelf-grid pb-3' : 'min-w-0'}
              >
                {collectionShelfBooks.map((book, idx) => renderBook(book, book.id, idx >= 12, idx < 12, idx < 2))}
              </div>
            )
          )}
          {hasPendingSection && (
            <section aria-label={translate('个待导入')} className={showBooksSection ? 'mt-7' : 'mt-1'}>
              {collectionPending.length > 0 && (
                <h2 className="mb-2 text-[13px] font-semibold text-[var(--plip-ink)]">
                  {collectionPending.length} {translate('个待导入')}
                </h2>
              )}
              <CollectionPendingList
                items={collectionPending}
                busy={collectionBusy}
                error={collectionError}
                hasKnownVideos={(activeCollection.pendingItems ?? []).length > 0}
                sourceIcon={resolveCollectionProvider(activeCollection, collectionProviders)?.badgeIcon}
                onImport={onImportItem}
                onRefresh={onRefresh}
              />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
