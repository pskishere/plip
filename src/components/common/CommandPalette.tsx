import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { localizeLabel, translate, useLocale } from '../../lib/i18n';
import { Drawer, DrawerHeader } from './Drawer';
import { useMemo, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Bot,
  Command,
  FilePlus2,
  Headphones,
  Highlighter,
  Moon,
  Plus,
  Search,
  Sliders,
  Sparkles,
  Sun,
  Volume2,
  X,
} from '../icons/IconfontIcons';
import { PaperColorPicker } from '../reader/PaperColorPicker';
import type { BookMeta, ReaderDestination, ReaderTheme } from '../../types/book';
import { EDGE_NEURAL_VOICES } from '../../lib/audio/edgeVoices';
import { useLibraryTextSearch } from '../../hooks/useLibraryTextSearch';
import { BookCover } from './BookCover';
import { READING_STATS_ENABLED, ZLIBRARY_ENABLED } from '../../lib/distribution';

interface CommandPaletteProps {
  books: BookMeta[];
  libraryRevision: number;
  appAppearance: 'light' | 'dark';
  onToggleAppearance: () => void;
  readingTheme?: ReaderTheme;
  activeEdgeVoice?: string;
  onClose: () => void;
  onOpenBook: (book: BookMeta, destination?: ReaderDestination) => void;
  onListenBook: (book: BookMeta) => void;
  onTriggerImport: () => void;
  onSwitchTab: (tab: 'shelf' | 'search' | 'agent' | 'notes' | 'profile') => void;
  onChangeTheme: (theme: ReaderTheme) => void;
  onSelectVoice: (voiceId: string) => void;
}

export function CommandPalette({
  books,
  libraryRevision,
  appAppearance,
  onToggleAppearance,
  readingTheme,
  activeEdgeVoice,
  onClose,
  onOpenBook,
  onListenBook,
  onTriggerImport,
  onSwitchTab,
  onChangeTheme,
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

  const isDark = appAppearance === 'dark';

  return (
    <Drawer label={translate("全局快捷命令")} width="sm:max-w-xl" onClose={onClose}>
      <DrawerHeader title={translate("全局快捷命令")} onClose={onClose} />
      {/* Search Input */}
      <div className="flex items-center gap-3 border-b border-[var(--plip-border)] px-4 py-3.5">
        <Search className="h-4.5 w-4.5 shrink-0 text-[var(--plip-accent)]" />
        <input
          data-drawer-autofocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={translate("搜索书名、跨全书正文关键词、切换主播或外观…")}
          aria-label={translate("全局命令搜索框")}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-[var(--plip-ink-muted)]"
        />
        {query && (
          <button
            onClick={() => setQuery('')}
            aria-label={translate("清空输入")}
            className="plip-close-button plip-press-control flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
          >
            <X className="size-3.5" />
          </button>
        )}
        <kbd className="hidden sm:inline-flex items-center rounded-md bg-[var(--plip-surface-muted)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--plip-ink-muted)]">
          ESC
        </kbd>
      </div>

      {/* Results & Quick Actions */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 space-y-4 text-xs">
        {/* Quick Actions */}
        {!query.trim() && (
          <div>
            <div className="mb-1.5 px-2 text-[10.5px] font-semibold text-[var(--plip-ink-muted)]">
              {translate("常用操作")}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
              <button
                onClick={() => {
                  onClose();
                  onSwitchTab('agent');
                }}
                className="flex items-center gap-2 rounded-xl bg-[var(--plip-accent-soft)] px-3 py-2 text-left text-[var(--plip-accent)] font-semibold hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
              >
                <Bot className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{translate("AI")}</span>
              </button>
              {ZLIBRARY_ENABLED && (
                <button
                  onClick={() => {
                    onClose();
                    onSwitchTab('search');
                  }}
                  className="flex items-center gap-2 rounded-xl bg-[var(--plip-paper)] px-3 py-2 text-left hover:text-[var(--plip-accent)] transition cursor-pointer"
                >
                  <Search className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
                  <span>{translate("z-library 搜书")}</span>
                </button>
              )}
              <button
                onClick={() => {
                  onClose();
                  onTriggerImport();
                }}
                className="flex items-center gap-2 rounded-xl bg-[var(--plip-paper)] px-3 py-2 text-left hover:text-[var(--plip-accent)] transition cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
                <span>{translate("导入本地书")}</span>
              </button>
              <button
                onClick={() => {
                  onClose();
                  onSwitchTab('notes');
                }}
                className="flex items-center gap-2 rounded-xl bg-[var(--plip-paper)] px-3 py-2 text-left hover:text-[var(--plip-accent)] transition cursor-pointer"
              >
                <Highlighter className="h-3.5 w-3.5 text-amber-500" />
                <span>{translate("读书笔记")}</span>
              </button>
              <button
                onClick={() => {
                  onClose();
                  onSwitchTab('profile');
                }}
                className="flex items-center gap-2 rounded-xl bg-[var(--plip-paper)] px-3 py-2 text-left hover:text-[var(--plip-accent)] transition cursor-pointer"
              >
                {READING_STATS_ENABLED ? (
                  <>
                    <BarChart3 className="h-3.5 w-3.5 text-emerald-500" />
                    <span>{translate("阅读统计")}</span>
                  </>
                ) : (
                  <>
                    <Sliders className="h-3.5 w-3.5 text-emerald-500" />
                    <span>{translate("设置")}</span>
                  </>
                )}
              </button>
              <button
                onClick={() => {
                  onToggleAppearance();
                  onClose();
                }}
                className="flex items-center gap-2 rounded-xl bg-[var(--plip-paper)] px-3 py-2 text-left hover:text-[var(--plip-accent)] transition cursor-pointer"
              >
                {isDark ? (
                  <Sun className="h-3.5 w-3.5 text-amber-400" />
                ) : (
                  <Moon className="h-3.5 w-3.5 text-[var(--plip-accent)]" />
                )}
                <span>{isDark ? translate("切至日间") : translate("切至深色")}</span>
              </button>
            </div>
          </div>
        )}

        {/* Books */}
        {matchedBooks.length > 0 && (
          <div>
            <div className="mb-1.5 px-2 text-[10.5px] font-semibold text-[var(--plip-ink-muted)]">
              {translate("本地书籍（直达阅读或听书）")}
            </div>
            <div className="space-y-1">
              {matchedBooks.map((book) => (
                <div
                  key={book.id}
                  className="flex items-center justify-between gap-3 rounded-xl px-2.5 py-2 hover:bg-[var(--plip-surface-hover)] transition"
                >
                  <button
                    onClick={() => {
                      onClose();
                      onOpenBook(book);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
                  >
                    <BookCover book={book} size="sm" className="!w-7 !h-10 shrink-0" />
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-[var(--plip-ink)]">
                        {book.title}
                      </div>
                      <div className="truncate text-[11px] text-[var(--plip-ink-muted)]">
                        {formatBookAuthor(book.author)} {translate("· 已读")}{Math.round(book.progress.percent)}%
                      </div>
                    </div>
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => {
                        onClose();
                        onOpenBook(book);
                      }}
                      className="flex items-center gap-1 rounded-full bg-[var(--plip-paper)] px-2.5 py-1 text-[11px] font-medium hover:text-[var(--plip-accent)] cursor-pointer"
                    >
                      <BookOpen className="h-3 w-3" />
                      <span>{translate("阅读")}</span>
                    </button>
                    <button
                      onClick={() => {
                        onClose();
                        onListenBook(book);
                      }}
                      className="flex items-center gap-1 rounded-full bg-[var(--plip-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
                    >
                      <Headphones className="h-3 w-3" />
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
            <div className="mb-1.5 flex items-center justify-between px-2 text-[10.5px] font-semibold text-[var(--plip-ink-muted)]">
              <span>{translate("全书库正文命中")}</span>
              {searching && <span className="text-[var(--plip-accent)]">{translate("检索中…")}</span>}
            </div>
            {hits.length === 0 && !searching ? (
              <div className="rounded-xl bg-[var(--plip-surface-muted)] px-3 py-3 text-center text-[11px] text-[var(--plip-ink-muted)]">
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
                      onClick={() => {
                        onClose();
                        onOpenBook(book, {
                          chapterIndex: hit.chapterIndex,
                          blockIndex: hit.blockIndex,
                          textOffset: hit.textOffset,
                          searchQuery: query.trim(),
                        });
                      }}
                      className="plip-press-surface block w-full rounded-xl px-3 py-2 text-left hover:bg-[var(--plip-surface-hover)] transition cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 text-[11px]">
                        <FilePlus2 className="h-3 w-3 text-[var(--plip-accent)] shrink-0" />
                        <span className="font-semibold text-[var(--plip-ink)] truncate">
                          《{book.title}》
                        </span>
                        <span className="text-[var(--plip-accent)] truncate">
                          · {hit.chapterTitle}
                        </span>
                      </div>
                      <p className="mt-0.5 line-clamp-1 text-[11px] text-[var(--plip-ink-soft)]">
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
            <div className="mb-1.5 flex items-center gap-1.5 px-2 text-[10.5px] font-semibold text-[var(--plip-ink-muted)]">
              <Volume2 className="h-3 w-3" />
              <span>{translate("选择朗读音色")}</span>
            </div>
            <div className="flex flex-wrap gap-1.5 px-1">
              {matchedVoices.map((v) => {
                const active = activeEdgeVoice === v.id;
                return (
                  <button
                    key={v.id}
                    onClick={() => {
                      onSelectVoice(v.id);
                      onClose();
                    }}
                    className={`flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-medium transition cursor-pointer ${
                      active
                        ? 'bg-[var(--plip-accent)] text-white'
                        : 'bg-[var(--plip-paper)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)]'
                    }`}
                  >
                    <Sparkles className="h-3 w-3" />
                    <span>{localizeLabel(v.name)}</span>
                    <span className="opacity-70 text-[10px]">· {localizeLabel(v.badge)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Reading paper */}
        {readingTheme && !query.trim() && (
          <PaperColorPicker label={translate("阅读背景色")} value={readingTheme} onChange={paper => {
            onChangeTheme(paper);
            onClose();
          }} />
        )}
      </div>

      {/* Footer Hints */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--plip-border)] bg-[var(--plip-surface-muted)]/70 px-4 py-2 text-[10.5px] text-[var(--plip-ink-muted)]">
        <span className="flex items-center gap-1.5">
          <Command className="h-3 w-3" />
          <span>{translate("⌘K 随时呼出全局命令面板")}</span>
        </span>
        <span>{translate("⌘O 快速导入本地电子书")}</span>
      </div>
    </Drawer>
  );
}
