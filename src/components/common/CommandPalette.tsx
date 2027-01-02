import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { localizeLabel, translate, useLocale } from '../../lib/i18n';
import { ModalDialog, ModalHeader } from './ModalDialog';
import { useMemo, useState, type ComponentType } from 'react';
import {
  BookOpen,
  Command,
  FilePlus2,
  Headphones,
  Search,
  Sparkles,
  Volume2,
  X,
} from '../icons/IconfontIcons';
import type { BookMeta, ReaderDestination } from '../../types/book';
import { EDGE_NEURAL_VOICES } from '../../lib/audio/edgeVoices';
import { useLibraryTextSearch } from '../../hooks/useLibraryTextSearch';
import { BookCover } from './BookCover';

export interface CommandPaletteAction {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  accent?: boolean;
  iconClassName?: string;
  onRun: () => void;
}

interface CommandPaletteProps {
  books: BookMeta[];
  libraryRevision: number;
  quickActions: ReadonlyArray<CommandPaletteAction>;
  activeEdgeVoice?: string;
  onClose: () => void;
  onOpenBook: (book: BookMeta, destination?: ReaderDestination) => void;
  onListenBook: (book: BookMeta) => void;
  onSelectVoice: (voiceId: string) => void;
}

export function CommandPalette({
  books,
  libraryRevision,
  quickActions,
  activeEdgeVoice,
  onClose,
  onOpenBook,
  onListenBook,
  onSelectVoice,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  const visibleBooks = useMemo(() => books.filter((b) => !b.isPrivate), [books]);

  const { hits, searching, failed } = useLibraryTextSearch(
    query.trim().length >= 2 ? query : '', visibleBooks, 10, libraryRevision,
  );

  const locale = useLocale();
  const matchedBooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return visibleBooks.slice(0, 5);
    return visibleBooks.filter(
      (b) => b.title.toLowerCase().includes(q) || b.author.toLowerCase().includes(q) || formatBookAuthor(b.author).toLowerCase().includes(q)
    );
  }, [locale, visibleBooks, query]);
  const matchedVoices = useMemo(() => {
    if (activeEdgeVoice === undefined) return [];
    const q = query.trim().toLowerCase();
    if (!q) return EDGE_NEURAL_VOICES.slice(0, 6);
    return EDGE_NEURAL_VOICES.filter(
      (v) =>
        v.name.toLowerCase().includes(q) ||
        v.badge.toLowerCase().includes(q) ||
        v.tagline.toLowerCase().includes(q) ||
        [v.name, v.badge, v.tagline].some((text) => localizeLabel(text).toLowerCase().includes(q))
    );
  }, [activeEdgeVoice, locale, query]);

  return (
    <ModalDialog label={translate("全局快捷命令")} width="max-w-xl" align="top" onClose={onClose}>
      <ModalHeader title={translate("全局快捷命令")} onClose={onClose} />
      {/* Search Input */}
      <div className="flex items-center gap-2 px-4 pt-1 pb-2 sm:px-4.5">
        <div className="plip-search-bar flex min-w-0 flex-1 items-center gap-2 pl-2.5 pr-1.5">
          <Search className="size-3.5 shrink-0 text-[var(--plip-ink-muted)]" />
          <input
            data-drawer-autofocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={translate("搜索书名、跨全书正文关键词、切换主播或外观…")}
            aria-label={translate("全局命令搜索框")}
            className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={translate("清空输入")}
              className="plip-close-button plip-close-clear plip-press-control grid shrink-0 place-items-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] cursor-pointer"
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        <kbd className="plip-kbd hidden sm:inline-flex">
          ESC
        </kbd>
      </div>

      {/* Results & Quick Actions */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 pt-1 space-y-4 text-xs sm:px-4">
        {/* Quick Actions */}
        {!query.trim() && quickActions.length > 0 && (
          <div>
            <div className="mb-1.5 px-1.5 text-[11.5px] font-medium text-[var(--plip-ink-muted)]">
              {translate("常用操作")}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
              {quickActions.map((action) => {
                const Icon = action.icon;
                return (
                  <button
                    key={action.id}
                    type="button"
                    onClick={() => {
                      onClose();
                      action.onRun();
                    }}
                    className={action.accent
                      ? 'plip-press-control flex min-h-10 items-center gap-2 rounded-[10px] bg-[var(--plip-accent-soft-solid)] px-3 py-2 text-left font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft-solid-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] transition cursor-pointer sm:min-h-0'
                      : 'plip-press-control flex min-h-10 items-center gap-2 rounded-[10px] bg-[var(--plip-btn-secondary-bg)] px-3 py-2 text-left font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] transition cursor-pointer sm:min-h-0'}
                  >
                    <Icon className={`size-4 shrink-0 ${action.accent ? '' : (action.iconClassName ?? 'text-[var(--plip-accent)]')}`} />
                    <span className="break-words">{action.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Books */}
        {matchedBooks.length > 0 && (
          <div>
            <div className="mb-1.5 px-1.5 text-[11.5px] font-medium text-[var(--plip-ink-muted)]">
              {translate("本地书籍（直达阅读或听书）")}
            </div>
            <div className="space-y-1">
              {matchedBooks.map((book) => (
                <div
                  key={book.id}
                  className="flex items-center justify-between gap-3 rounded-[10px] px-2 py-2 hover:bg-[var(--plip-surface-muted)] transition"
                >
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenBook(book);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] cursor-pointer"
                  >
                    <BookCover book={book} size="thumb" className="shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div title={book.title} className="truncate text-[13px] font-medium leading-snug text-[var(--plip-ink)]">
                        {book.title}
                      </div>
                      <div className="truncate text-[11px] text-[var(--plip-ink-muted)]">
                        {formatBookAuthor(book.author)} {translate("· 已读")}{Math.round(book.progress.percent)}%
                      </div>
                    </div>
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-variant="secondary"
                      onClick={() => {
                        onClose();
                        onOpenBook(book);
                      }}
                      className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                    >
                      <BookOpen className="size-3.5" />
                      <span>{translate("阅读")}</span>
                    </button>
                    <button
                      type="button"
                      data-variant="soft"
                      onClick={() => {
                        onClose();
                        onListenBook(book);
                      }}
                      className="plip-btn plip-press-control plip-nav-hit relative gap-1"
                    >
                      <Headphones className="size-3.5" />
                      <span>{translate("听书")}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Live Cross-Book Fulltext Hits */}
        {query.trim().length >= 2 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1.5 text-[11.5px] font-medium text-[var(--plip-ink-muted)]">
              <span>{translate("全书库正文命中")}</span>
              {searching && <span className="text-[var(--plip-accent)]">{translate("检索中…")}</span>}
            </div>
            {hits.length === 0 && !searching ? (
              <div className="rounded-xl bg-[var(--plip-surface-muted)] px-3 py-3 text-center text-[11.5px] text-[var(--plip-ink-muted)]">
                {failed ? translate("搜索失败，请稍后重试。") : translate("未在正文中匹配到「{query}」", { query: query.trim() })}
              </div>
            ) : (
              <div className="space-y-1">
                {hits.map((hit, i) => {
                  const book = bookMap.get(hit.bookId);
                  if (!book) return null;
                  return (
                    <button
                      key={`${hit.bookId}-${hit.chapterIndex}-${hit.blockIndex}-${i}`}
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenBook(book, {
                          chapterIndex: hit.chapterIndex,
                          blockIndex: hit.blockIndex,
                          textOffset: hit.textOffset,
                          searchQuery: query.trim(),
                        });
                      }}
                      className="plip-press-surface block w-full rounded-[10px] px-2.5 py-2 text-left hover:bg-[var(--plip-surface-muted)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] transition cursor-pointer"
                    >
                      <div className="flex min-w-0 items-center gap-1.5 text-[11.5px]">
                        <FilePlus2 className="size-3.5 text-[var(--plip-accent)] shrink-0" />
                        <span title={book.title} className="min-w-0 truncate font-medium text-[var(--plip-ink)]">
                          《{book.title}》
                        </span>
                        <span title={hit.chapterTitle} className="max-w-[45%] shrink-0 truncate text-[var(--plip-accent)]">
                          · {hit.chapterTitle}
                        </span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-[var(--plip-ink-soft)]">
                        {hit.snippet}
                      </p>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Quick AI Narrator Switch */}
        {matchedVoices.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 px-1.5 text-[11.5px] font-medium text-[var(--plip-ink-muted)]">
              <Volume2 className="size-3.5" />
              <span>{translate("选择朗读音色")}</span>
            </div>
            <div className="flex flex-wrap gap-1.5 px-0.5">
              {matchedVoices.map((v) => {
                const active = activeEdgeVoice === v.id;
                return (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => {
                      onSelectVoice(v.id);
                      onClose();
                    }}
                    className={`plip-press-control flex min-h-8 items-center gap-1 rounded-[var(--plip-control-radius-md)] px-3 py-1 text-[11.5px] font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] transition cursor-pointer sm:min-h-0 sm:py-1 ${
                      active
                        ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
                        : 'bg-[var(--plip-btn-secondary-bg)] text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]'
                    }`}
                  >
                    <Sparkles className="size-3.5" />
                    <span>{localizeLabel(v.name)}</span>
                    <span className="opacity-70 text-[11px]">· {localizeLabel(v.badge)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Footer Hints */}
      <div className="hidden pointer-fine:flex flex-wrap items-center justify-between gap-1.5 bg-[var(--plip-surface-muted)] px-4 py-2 text-[11px] text-[var(--plip-ink-muted)] sm:px-5">
        <span className="flex items-center gap-1.5">
          <Command className="size-3.5" />
          <span>{translate("⌘K 随时呼出全局命令面板")}</span>
        </span>
        <span>{translate("⌘O 快速导入本地电子书")}</span>
      </div>
    </ModalDialog>
  );
}
