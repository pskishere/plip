import type { RefObject } from 'react';
import { translate } from '../../lib/i18n';
import { formatShelfGroup } from '../../lib/i18n/libraryLabels';
import type { BookMeta } from '../../types/book';
import { COVER_PALETTES } from '../../lib/parsers/coverGenerator';
import { BookCover } from '../common/BookCover';
import { ScreenPresence } from '../common/MotionPresence';
import { NavBackButton } from '../common/NavBackButton';
import { Check, ImagePlus } from '../icons/IconfontIcons';
import { syncScrolledPair } from './bookshelfHelpers';

export function ShelfEditBookSubpage({
  editingBook,
  hasDetailBook,
  nativeMobileBack,
  pageTopInset,
  editHeaderRef,
  editViewportRef,
  coverUploadRef,
  groups,
  editTitle,
  editAuthor,
  editGroup,
  editLanguage,
  editPublisher,
  editDescription,
  editCoverTheme,
  editCoverDataUrl,
  onChangeTitle,
  onChangeAuthor,
  onChangeGroup,
  onChangeLanguage,
  onChangePublisher,
  onChangeDescription,
  onChangeCoverTheme,
  onChangeCoverDataUrl,
  onCoverFileSelected,
  onSave,
  onClose,
}: {
  editingBook: BookMeta | null;
  hasDetailBook: boolean;
  nativeMobileBack: boolean;
  pageTopInset: string;
  editHeaderRef: RefObject<HTMLElement | null>;
  editViewportRef: RefObject<HTMLDivElement | null>;
  coverUploadRef: RefObject<HTMLInputElement | null>;
  groups: readonly string[];
  editTitle: string;
  editAuthor: string;
  editGroup: string;
  editLanguage: string;
  editPublisher: string;
  editDescription: string;
  editCoverTheme: string;
  editCoverDataUrl: string | undefined;
  onChangeTitle: (value: string) => void;
  onChangeAuthor: (value: string) => void;
  onChangeGroup: (value: string) => void;
  onChangeLanguage: (value: string) => void;
  onChangePublisher: (value: string) => void;
  onChangeDescription: (value: string) => void;
  onChangeCoverTheme: (value: string) => void;
  onChangeCoverDataUrl: (value: string | undefined) => void;
  onCoverFileSelected: (file: File) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  return (
    <ScreenPresence>
      {editingBook && (
        <div
          key={`edit-${editingBook.id}`}
          data-opaque-subpage="true"
          data-ios-back-screen={nativeMobileBack ? '' : undefined}
          className={`${pageTopInset} plip-collection-page`}
        >
          <header
            ref={editHeaderRef}
            data-tauri-drag-region="deep"
            className="plip-nav-bar plip-page-gutter shrink-0 select-none page-desktop:pt-3 page-desktop:pb-2.5"
          >
            <div className="flex h-11 items-center gap-2 page-desktop:h-auto page-desktop:min-h-[var(--plip-control-h-lg)] page-desktop:gap-2">
              <div className="flex shrink-0 items-center gap-2">
                <NavBackButton
                  onClick={onClose}
                  label={translate('返回')}
                  desktopLabel={hasDetailBook ? translate('书籍详情') : translate('书架')}
                />
                <span aria-hidden="true" className="plip-breadcrumb-slash hidden page-desktop:inline">/</span>
              </div>
              <h1 className="min-w-0 flex-1 truncate text-[15px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                {translate('编辑书籍信息')}
              </h1>
              <button
                type="button"
                onClick={onSave}
                data-variant="soft"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                {translate('保存')}
              </button>
            </div>
          </header>

          <div ref={editViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
            <div
              data-keyboard-scroll=""
              onScroll={(event) => {
                syncScrolledPair(editHeaderRef.current, editViewportRef.current, event.currentTarget.scrollTop > 4);
              }}
              className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3 pb-10"
            >
              <div className="w-full space-y-4.5 rounded-2xl bg-[var(--plip-surface-muted)] p-4 sm:p-5 text-xs">
                <div>
                  <label className="plip-set-kv-label mb-1.5 block">{translate('书名')}</label>
                  <input
                    value={editTitle}
                    onChange={(e) => onChangeTitle(e.target.value)}
                    className="plip-settings-field bg-[var(--plip-surface)] shadow-[var(--plip-elev-ctrl)]"
                  />
                </div>
                <div>
                  <label className="plip-set-kv-label mb-1.5 block">{translate('作者')}</label>
                  <input
                    value={editAuthor}
                    onChange={(e) => onChangeAuthor(e.target.value)}
                    className="plip-settings-field bg-[var(--plip-surface)] shadow-[var(--plip-elev-ctrl)]"
                  />
                </div>
                <div>
                  <label className="plip-set-kv-label mb-1.5 block">{translate('书架分组')}</label>
                  <input
                    value={editGroup}
                    onChange={(e) => onChangeGroup(e.target.value)}
                    placeholder={translate('例如：默认书架、文学小说、历史传记')}
                    className="plip-settings-field bg-[var(--plip-surface)] shadow-[var(--plip-elev-ctrl)]"
                  />
                  {groups.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {groups.map((grp) => (
                        <button
                          key={grp}
                          type="button"
                          onClick={() => onChangeGroup(formatShelfGroup(grp))}
                          data-variant="secondary"
                          data-size="xs"
                          className="plip-btn plip-press-control"
                        >
                          {formatShelfGroup(grp)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="plip-set-kv-label mb-1.5 block">{translate('书籍语言')}</label>
                    <input
                      value={editLanguage}
                      onChange={(e) => onChangeLanguage(e.target.value)}
                      placeholder="zh / en / ja"
                      className="plip-settings-field bg-[var(--plip-surface)] shadow-[var(--plip-elev-ctrl)]"
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {['zh', 'en', 'ja', 'ko', 'fr', 'de'].map((code) => (
                        <button
                          key={code}
                          type="button"
                          aria-pressed={editLanguage.trim().toLowerCase() === code}
                          data-size="xs"
                          onClick={() => onChangeLanguage(code)}
                          className="plip-chip plip-press-control uppercase"
                        >
                          {code}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="plip-set-kv-label mb-1.5 block">{translate('出版社')}</label>
                    <input
                      value={editPublisher}
                      onChange={(e) => onChangePublisher(e.target.value)}
                      placeholder={translate('可选')}
                      className="plip-settings-field bg-[var(--plip-surface)] shadow-[var(--plip-elev-ctrl)]"
                    />
                  </div>
                </div>
                <div>
                  <label className="plip-set-kv-label mb-1.5 block">{translate('简介')}</label>
                  <textarea
                    rows={4}
                    value={editDescription}
                    onChange={(e) => onChangeDescription(e.target.value)}
                    placeholder={translate('输入书籍简介…')}
                    className="w-full resize-none rounded-[10px] bg-[var(--plip-surface)] px-3 py-2 text-sm leading-relaxed text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] shadow-[var(--plip-elev-ctrl)] hover:shadow-[var(--plip-elev-card)] focus:shadow-[var(--plip-elev-focus)] outline-none transition-[box-shadow,background-color]"
                  />
                </div>
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="plip-set-kv-label">{translate('封面与色系')}</label>
                    <div className="flex items-center gap-2">
                      {editCoverDataUrl && (
                        <button
                          type="button"
                          data-variant="ghost"
                          data-size="xs"
                          onClick={() => onChangeCoverDataUrl(undefined)}
                          className="plip-btn plip-press-control text-[var(--plip-ink-muted)] hover:text-[var(--plip-danger)]"
                        >
                          {translate('移除图片')}
                        </button>
                      )}
                      <button
                        type="button"
                        data-variant="soft"
                        data-size="xs"
                        onClick={() => coverUploadRef.current?.click()}
                        className="plip-btn plip-press-control plip-nav-hit relative"
                      >
                        <ImagePlus className="h-3 w-3" />
                        <span>{translate('上传封面')}</span>
                      </button>
                      <input
                        ref={coverUploadRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) onCoverFileSelected(f);
                          e.target.value = '';
                        }}
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-3 rounded-xl bg-[var(--plip-surface)] p-3">
                    <BookCover
                      book={{
                        title: editTitle || editingBook.title,
                        author: editAuthor || editingBook.author,
                        format: editingBook.format,
                        coverTheme: editCoverTheme || editingBook.coverTheme,
                        coverDataUrl: editCoverDataUrl,
                      }}
                      size="sm"
                      className="shrink-0"
                    />
                    <div className="flex flex-wrap gap-2">
                      {COVER_PALETTES.map((pal) => {
                        const active = !editCoverDataUrl && editCoverTheme === pal.id;
                        return (
                          <button
                            key={pal.id}
                            type="button"
                            onClick={() => {
                              onChangeCoverDataUrl(undefined);
                              onChangeCoverTheme(pal.id);
                            }}
                            aria-label={pal.id}
                            aria-pressed={active}
                            className="grid size-7 place-items-center rounded-full transition hover:scale-110 cursor-pointer"
                            style={{ background: pal.bg }}
                          >
                            {active && <Check className="size-3.5 text-white drop-shadow-xs" aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    data-variant="secondary"
                    data-size="md"
                    onClick={onClose}
                    className="plip-btn plip-press-control plip-nav-hit relative px-4"
                  >
                    {translate('取消')}
                  </button>
                  <button
                    type="button"
                    data-variant="primary"
                    data-size="md"
                    onClick={onSave}
                    className="plip-btn plip-press-control plip-nav-hit relative px-4"
                  >
                    {translate('保存')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </ScreenPresence>
  );
}
