import { memo, type ReactNode } from 'react';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import type { BookMeta, BookMetaUpdate, CollectionMeta } from '../../types/book';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  FileText,
  FolderPlus,
  Headphones,
  Info,
  Pin,
  Trash2,
} from '../icons/IconfontIcons';

export interface BookActionMenuItemsProps {
  book: BookMeta;
  variant: 'sheet' | 'popover';
  collections: CollectionMeta[];
  onClose: () => void;
  onShowDetails: (book: BookMeta) => void;
  onListenBook: (book: BookMeta) => void;
  onUpdateBook: (id: string, patch: BookMetaUpdate) => void;
  onEditBook: (book: BookMeta) => void;
  onToggleBookInCollection: (bookId: string, collectionId: string, member: boolean) => void;
  onExportBookNotes?: (book: BookMeta) => void;
  onDeleteBooks: (ids: string[]) => void;
}

/**
 * Unified book context menu items shared between the mobile bottom-sheet Drawer
 * and desktop Popover, eliminating ~240 lines of duplicated action markup.
 */
export const BookActionMenuItems = memo(function BookActionMenuItems({
  book,
  variant,
  collections,
  onClose,
  onShowDetails,
  onListenBook,
  onUpdateBook,
  onEditBook,
  onToggleBookInCollection,
  onExportBookNotes,
  onDeleteBooks,
}: BookActionMenuItemsProps) {
  const isSheet = variant === 'sheet';
  const itemClass = isSheet ? 'plip-action-sheet-item' : 'plip-menu-item';
  const listenClass = isSheet ? 'plip-action-sheet-item text-[var(--plip-accent)]' : 'plip-menu-item';
  const deleteClass = isSheet ? 'plip-action-sheet-item text-[var(--plip-danger)]' : 'plip-menu-item';
  const iconClass = isSheet ? 'size-4.5 shrink-0' : 'size-3.5 shrink-0';
  const softIconClass = isSheet ? `${iconClass} text-[var(--plip-ink-soft)]` : iconClass;
  const wrapIcon = (node: ReactNode) => (
    isSheet ? node : <span className="plip-menu-slot" aria-hidden="true">{node}</span>
  );

  const haptic = (kind: 'selection' | 'warning') => {
    if (isSheet) triggerHaptic(kind);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          onShowDetails(book);
          onClose();
        }}
        className={itemClass}
      >
        {wrapIcon(<Info className={softIconClass} />)}
        <span>{translate('书籍详情与目录')}</span>
      </button>
      <button
        type="button"
        data-accent={!isSheet ? 'true' : undefined}
        onClick={() => {
          onListenBook(book);
          onClose();
        }}
        className={listenClass}
      >
        {wrapIcon(<Headphones className={iconClass} />)}
        <span>{translate('开始 AI 听书')}</span>
      </button>
      <button
        type="button"
        onClick={() => {
          haptic('selection');
          onUpdateBook(book.id, { pinned: !book.pinned });
          onClose();
        }}
        className={itemClass}
      >
        {wrapIcon(<Pin className={softIconClass} />)}
        <span>{book.pinned ? translate('取消置顶') : translate('置顶此书')}</span>
      </button>
      <button
        type="button"
        onClick={() => {
          haptic('selection');
          onUpdateBook(book.id, { finished: !book.finished });
          onClose();
        }}
        className={itemClass}
      >
        {wrapIcon(<CheckCircle2 className={`${iconClass} text-[var(--plip-success)]`} />)}
        <span>{book.finished ? translate('标为在读') : translate('标记已读完')}</span>
      </button>
      <button
        type="button"
        onClick={() => {
          haptic('selection');
          onUpdateBook(book.id, { isPrivate: !book.isPrivate });
          onClose();
        }}
        className={itemClass}
      >
        {wrapIcon(book.isPrivate ? (
          <Eye className={softIconClass} />
        ) : (
          <EyeOff className={softIconClass} />
        ))}
        <span>{book.isPrivate ? translate('移出私密书架') : translate('移入私密书架')}</span>
      </button>
      <button
        type="button"
        onClick={() => onEditBook(book)}
        className={itemClass}
      >
        {wrapIcon(<FolderPlus className={softIconClass} />)}
        <span>{translate('分组与编辑信息')}</span>
      </button>
      {collections.length > 0 && (
        <div className={isSheet ? 'my-1.5 px-4 py-3' : 'px-2.5 py-1.5'}>
          <div className={isSheet ? 'mb-2 text-xs font-medium text-[var(--plip-ink-muted)]' : 'mb-1 text-[11px] font-medium text-[var(--plip-ink-muted)]'}>
            {translate('加入合集')}
          </div>
          <div className={isSheet ? 'flex flex-wrap gap-1.5' : 'flex flex-wrap gap-1'}>
            {collections.map((collection) => {
              const member = (book.collectionIds ?? []).includes(collection.id);
              return (
                <button
                  key={collection.id}
                  type="button"
                  aria-pressed={member}
                  onClick={() => {
                    haptic('selection');
                    onToggleBookInCollection(book.id, collection.id, !member);
                    onClose();
                  }}
                  className={
                    isSheet
                      ? `plip-nav-hit relative inline-flex h-7 items-center rounded-[var(--plip-control-radius-md)] px-3 text-xs font-medium transition cursor-pointer ${
                          member
                            ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft-solid-hover)]'
                            : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                        }`
                      : `rounded-[var(--plip-control-radius-md)] px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                          member
                            ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft-solid-hover)]'
                            : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                        }`
                  }
                >
                  {collection.title}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {onExportBookNotes && (
        <button
          type="button"
          onClick={() => {
            onExportBookNotes(book);
            onClose();
          }}
          className={itemClass}
        >
          {wrapIcon(<FileText className={softIconClass} />)}
          <span>{translate('导出本书笔记')}</span>
        </button>
      )}
      {isSheet ? <div className="h-2 bg-[var(--plip-surface-muted)]" /> : <div className="plip-menu-sep" role="separator" />}
      <button
        type="button"
        data-danger={!isSheet ? 'true' : undefined}
        onClick={() => {
          haptic('warning');
          onDeleteBooks([book.id]);
          onClose();
        }}
        className={deleteClass}
      >
        {wrapIcon(<Trash2 className={iconClass} />)}
        <span>{translate('移出书架')}</span>
      </button>
    </>
  );
});
