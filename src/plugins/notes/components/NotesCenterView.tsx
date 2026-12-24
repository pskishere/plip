import { memo, useCallback, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import {
  BookCover,
  BookOpen,
  Check,
  Download,
  HIGHLIGHT_COLORS,
  Highlighter,
  MotionPresence,
  Pencil,
  Search,
  Sliders,
  Trash2,
  triggerHaptic,
  useListTransition,
  useLocale,
  X,
} from '../../../core/plugins/hostSdk';
import { localizeLabel, translate } from '../i18n';
import type { Annotation, BookMeta } from '../../../types/book';
import { ThoughtDrawer } from './ThoughtDrawer';
import { DEFAULT_NOTES_FILTERS, type NotesFilters } from './notesFilters';

interface NotesCenterViewProps {
  books: BookMeta[];
  annotations: Annotation[];
  filters?: NotesFilters;
  onFiltersChange?: Dispatch<SetStateAction<NotesFilters>>;
  onOpenBookAt: (book: BookMeta, annotation: Annotation) => void;
  onAskAiAboutNote?: (book: BookMeta, annotation: Annotation) => void;
  onUpdateAnnotation: (updated: Annotation) => Promise<void>;
  onDeleteAnnotation: (id: string) => Promise<void>;
  onExportBookNotes: (book: BookMeta) => void;
  exportTargets?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  onExportBookNotesToPlugin?: (pluginId: string, book: BookMeta) => Promise<void>;
}

interface NoteCardProps {
  note: Annotation;
  book: BookMeta | undefined;
  deferred: boolean;
  deleteFailed: boolean;
  formatShortDate: (timestamp: number) => string;
  onOpenBookAt: NotesCenterViewProps['onOpenBookAt'];
  onEdit: (id: string) => void;
  onDelete: (id: string) => Promise<void>;
}

const NoteCard = memo(function NoteCard({
  note, book, deferred, deleteFailed, formatShortDate, onOpenBookAt, onEdit, onDelete,
}: NoteCardProps) {
  const accentHex = HIGHLIGHT_COLORS.find(item => item.id === note.color)?.hex ?? 'var(--plip-accent)';
  return (
    <article
      className={`group flex min-w-0 flex-col rounded-2xl bg-[var(--plip-surface)] p-4 transition hover:bg-[var(--plip-surface-muted)]/45 hover:shadow-[var(--plip-shadow)] ${deferred ? 'plip-deferred-note' : ''}`}
    >
      {/* Card Top: Book Cover + Title + Chapter + Date */}
      <div className="flex items-center gap-2.5 min-w-0">
        {book && (
          <BookCover
            book={book}
            size="sm"
            className="!h-7.5 !w-5.5 shrink-0"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-semibold text-[var(--plip-ink)]">
              {book?.title ?? translate("本地书籍")}
            </span>
            <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--plip-ink-muted)]">
              {formatShortDate(note.updatedAt)}
            </span>
          </div>
          <p className="truncate text-[11px] text-[var(--plip-ink-muted)]">
            {note.chapterTitle}
          </p>
        </div>
      </div>

      {/* Highlighted Quote Body */}
      <blockquote
        className="plip-font-serif mt-3 rounded-xl px-3 py-2.5 text-[14px] leading-[1.75] text-[var(--plip-ink)] whitespace-pre-wrap [overflow-wrap:anywhere]"
        style={{
          backgroundColor: `color-mix(in srgb, ${accentHex} 6%, transparent)`,
        }}
      >
        {note.quote}
      </blockquote>

      {/* Thoughts */}
      {note.thoughts.length > 0 && (
        <div className="mt-2.5 space-y-2 rounded-xl bg-[var(--plip-surface-muted)]/75 px-3 py-2.5 text-xs leading-relaxed [overflow-wrap:anywhere]">
          {note.thoughts.map((thought) => (
            <p key={thought.id} className="whitespace-pre-wrap text-[var(--plip-ink-soft)]">
              <span className="mr-1.5 inline-flex rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)] shadow-2xs">
                {thought.isAi ? translate("AI 伴读") : translate("想法")}
              </span>
              {thought.content}
            </p>
          ))}
        </div>
      )}

      {/* Subtle Micro Footer Actions */}
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--plip-border)]/60 pt-2">
        <div className="flex items-center gap-1">
          {book && (
            <>
              <button
                type="button"
                onClick={() => onOpenBookAt(book, note)}
                className="inline-flex min-h-9 page-desktop:h-6.5 page-desktop:min-h-0 items-center gap-1.5 rounded-lg page-desktop:rounded-md px-2.5 page-desktop:px-2 text-xs page-desktop:text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] transition cursor-pointer"
              >
                <BookOpen className="size-4" />
                <span>{translate("原文")}</span>
              </button>
              <button
                type="button"
                onClick={() => onEdit(note.id)}
                className="inline-flex min-h-9 page-desktop:h-6.5 page-desktop:min-h-0 items-center gap-1.5 rounded-lg page-desktop:rounded-md px-2.5 page-desktop:px-2 text-xs page-desktop:text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] transition cursor-pointer"
              >
                <Pencil className="size-4" />
                <span>{note.thoughts.length > 0 ? translate("编辑想法") : translate("写想法")}</span>
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {deleteFailed && <span role="alert" className="text-[11px] text-[var(--plip-danger)]">{translate("笔记删除失败，请重试。")}</span>}
          <button
            type="button"
            aria-label={translate("删除笔记")}
            onClick={() => {
              triggerHaptic('warning');
              void onDelete(note.id);
            }}
            className="flex min-h-9 min-w-9 page-desktop:h-6.5 page-desktop:w-6.5 page-desktop:min-h-0 page-desktop:min-w-0 items-center justify-center rounded-lg page-desktop:rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] transition cursor-pointer"
          >
            <Trash2 className="size-4" />
          </button>
        </div>
      </div>
    </article>
  );
});

const NoteBookFilters = memo(function NoteBookFilters({
  booksWithNotes, bookNoteCounts, annotationCount, selectedBookId, onSelectBook,
}: {
  booksWithNotes: BookMeta[];
  bookNoteCounts: Map<string, number>;
  annotationCount: number;
  selectedBookId: string;
  onSelectBook: (bookId: string) => void;
}) {
  useLocale();
  if (!booksWithNotes.length) return null;
  return (
    <div className="plip-no-scrollbar mt-2.5 flex items-center gap-1.5 overflow-x-auto py-0.5">
      <button
        type="button"
        aria-pressed={selectedBookId === 'all'}
        onClick={() => onSelectBook('all')}
        className={`plip-press-control inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl px-3 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
          selectedBookId === 'all'
            ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
            : 'bg-[var(--plip-surface-muted)]/65 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)] hover:text-[var(--plip-ink)]'
        }`}
      >
        <span>{translate("全部书籍")}</span>
        <span className="text-[11px] tabular-nums opacity-70">{annotationCount}</span>
      </button>

      {booksWithNotes.map((book) => {
        const active = selectedBookId === book.id;
        return (
          <button
            key={book.id}
            type="button"
            aria-pressed={active}
            onClick={() => onSelectBook(book.id)}
            className={`plip-press-control inline-flex h-8 max-w-[220px] shrink-0 items-center gap-2 rounded-xl pl-1.5 pr-2.5 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
              active
                ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                : 'bg-[var(--plip-surface-muted)]/65 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)] hover:text-[var(--plip-ink)]'
            }`}
          >
            <BookCover
              book={book}
              size="sm"
              className="!h-5 !w-3.5 shrink-0"
            />
            <span className="min-w-0 truncate">{book.title}</span>
            <span className="shrink-0 text-[11px] tabular-nums opacity-70">
              {bookNoteCounts.get(book.id)}
            </span>
          </button>
        );
      })}
    </div>
  );
});

export const NotesCenterView = memo(function NotesCenterView({
  books,
  annotations,
  filters,
  onFiltersChange,
  onOpenBookAt,
  onAskAiAboutNote,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onExportBookNotes,
  exportTargets,
  onExportBookNotesToPlugin,
}: NotesCenterViewProps) {
  const [internalFilters, setInternalFilters] = useState<NotesFilters>(DEFAULT_NOTES_FILTERS);
  const activeFilters = filters ?? internalFilters;
  const setFilters = onFiltersChange ?? setInternalFilters;
  const { bookId: selectedBookId, color: colorFilter, kind, query } = activeFilters;
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [exportingTargetId, setExportingTargetId] = useState<string | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [listScrolled, setListScrolled] = useState(false);

  const locale = useLocale();
  const currentYear = new Date().getFullYear();
  const formatShortDate = useMemo(() => {
    const thisYear = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
    const earlier = new Intl.DateTimeFormat(locale, { dateStyle: 'short' });
    return (timestamp: number) => {
      const date = new Date(timestamp);
      if (!Number.isFinite(date.getTime())) return '';
      return (date.getFullYear() === currentYear ? thisYear : earlier).format(date);
    };
  }, [locale, currentYear]);

  const deleteNote = useCallback(async (id: string) => {
    setDeleteError(null);
    try {
      await onDeleteAnnotation(id);
    } catch {
      setDeleteError(id);
    }
  }, [onDeleteAnnotation]);

  const selectBook = useCallback((bookId: string) => {
    setFilters(current => ({ ...current, bookId }));
  }, [setFilters]);

  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return annotations.filter((a) => {
      if (selectedBookId !== 'all' && a.bookId !== selectedBookId) return false;
      if (colorFilter !== 'all' && a.color !== colorFilter) return false;
      if (kind === 'thoughts' && a.thoughts.length === 0) return false;
      if (kind === 'highlights' && a.thoughts.length > 0) return false;
      if (!q) return true;
      return (
        a.quote.toLowerCase().includes(q) ||
        a.thoughts.some((t) => t.content.toLowerCase().includes(q)) ||
        (bookMap.get(a.bookId)?.title.toLowerCase().includes(q) ?? false) ||
        a.chapterTitle.toLowerCase().includes(q)
      );
    });
  }, [annotations, selectedBookId, colorFilter, kind, query, bookMap]);

  const editingNote = useMemo(
    () => annotations.find((a) => a.id === editingNoteId) ?? null,
    [annotations, editingNoteId]
  );

  const bookNoteCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of annotations) {
      counts.set(note.bookId, (counts.get(note.bookId) ?? 0) + 1);
    }
    return counts;
  }, [annotations]);

  const booksWithNotes = useMemo(
    () => books.filter((book) => bookNoteCounts.has(book.id)),
    [books, bookNoteCounts]
  );

  const selectedBook = bookMap.get(selectedBookId);
  const editingBook = editingNote ? bookMap.get(editingNote.bookId) : undefined;
  const hasSecondaryFilters = colorFilter !== 'all' || kind !== 'all';
  const hasFilters = Boolean(query.trim()) || selectedBookId !== 'all' || hasSecondaryFilters;
  const resultsMotionRef = useListTransition<HTMLDivElement>(JSON.stringify([selectedBookId, colorFilter, kind]));

  function patchFilters(patch: Partial<NotesFilters>) {
    if ('color' in patch || 'kind' in patch) triggerHaptic('selection');
    setFilters((current) => ({ ...current, ...patch }));
  }

  return (
    <section
      aria-labelledby="notes-center-title"
      className="flex h-full min-h-0 flex-1 min-w-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]"
    >
      {/* Unified Compact Header */}
      <header
        data-tauri-drag-region
        data-scrolled={listScrolled ? 'true' : undefined}
        className="plip-sticky-header plip-page-gutter shrink-0 pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex flex-col gap-2">
          <div className={`flex flex-col gap-2 page-desktop:flex-row page-desktop:items-center page-desktop:justify-between ${annotations.length ? '' : 'page-desktop:hidden'}`}>
            <div className="flex min-w-0 flex-1 items-center gap-2 page-desktop:max-w-sm">
              <label className="relative flex min-w-0 flex-1 items-center">
                <Search className="pointer-events-none absolute left-3 size-4 page-desktop:size-3.5 text-[var(--plip-ink-muted)]" />
                <input
                  aria-label={translate("搜索笔记")}
                  type="search"
                  enterKeyHint="search"
                  value={query}
                  onChange={(event) => patchFilters({ query: event.target.value })}
                  placeholder={translate("搜索划线、想法或书名…")}
                  className="h-9.5 page-desktop:h-8.5 w-full rounded-full @[640px]/page:rounded-xl border border-transparent bg-[var(--plip-surface-muted)]/90 pl-9 page-desktop:pl-8.5 pr-8 text-[15px] page-desktop:text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] transition focus:bg-[var(--plip-surface-hover)] outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => patchFilters({ query: '' })}
                    aria-label={translate("清空搜索")}
                    className="absolute right-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer plip-close-button"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </label>
              {annotations.length > 0 && (
                <button
                  type="button"
                  aria-label={translate("按笔记类型筛选")}
                  aria-expanded={mobileFiltersOpen}
                  onClick={() => {
                    triggerHaptic('selection');
                    setMobileFiltersOpen((open) => !open);
                  }}
                  className={`relative flex size-9.5 shrink-0 cursor-pointer items-center justify-center rounded-full page-desktop:hidden transition ${
                    mobileFiltersOpen || hasSecondaryFilters
                      ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                      : 'bg-[var(--plip-surface-muted)]/90 text-[var(--plip-ink-soft)]'
                  }`}
                >
                  <Sliders className="size-4" aria-hidden="true" />
                  {hasSecondaryFilters && (
                    <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[var(--plip-accent)]" aria-hidden="true" />
                  )}
                </button>
              )}
            </div>

            {annotations.length > 0 && (
              <div className={`${mobileFiltersOpen ? 'flex' : 'hidden'} page-desktop:flex flex-wrap items-center gap-x-3 gap-y-2`}>
                <div role="group" aria-label={translate("按笔记类型筛选")} className="flex items-center gap-0.5 rounded-lg bg-[var(--plip-surface-muted)] p-0.5">
                  {([
                    { id: 'all', label: '全部' },
                    { id: 'thoughts', label: '含想法' },
                    { id: 'highlights', label: '仅划线' },
                  ] as const).map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={kind === id}
                      onClick={() => patchFilters({ kind: id })}
                      className={`min-h-8 page-desktop:min-h-0 rounded-md px-2.5 page-desktop:px-2 py-1 text-xs page-desktop:text-[11px] font-medium whitespace-nowrap transition cursor-pointer ${
                        kind === id
                          ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-2xs'
                          : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                      }`}
                    >
                      {translate(label)}
                    </button>
                  ))}
                </div>
                <div
                  role="group"
                  aria-label={translate("按标注颜色筛选")}
                  className="flex shrink-0 items-center gap-1.5"
                >
                  <button
                    type="button"
                    aria-pressed={colorFilter === 'all'}
                    onClick={() => patchFilters({ color: 'all' })}
                    className={`min-h-8 page-desktop:min-h-0 rounded-full px-2.5 page-desktop:px-2 py-0.5 text-xs page-desktop:text-[11px] font-medium transition cursor-pointer ${
                      colorFilter === 'all'
                        ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] font-semibold'
                        : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                    }`}
                  >
                    {translate("全色")}
                  </button>
                  {HIGHLIGHT_COLORS.map((color) => {
                    const active = colorFilter === color.id;
                    return (
                      <button
                        key={color.id}
                        type="button"
                        title={localizeLabel(color.label)}
                        aria-pressed={active}
                        aria-label={translate("筛选{label}划线", { label: localizeLabel(color.label) })}
                        onClick={() => patchFilters({ color: active ? 'all' : color.id })}
                        className={`flex size-8 page-desktop:h-6 page-desktop:w-6 items-center justify-center rounded-full transition cursor-pointer ${
                          active
                            ? 'opacity-100'
                            : 'opacity-75 hover:opacity-100 hover:scale-105'
                        }`}
                      >
                        <span
                          className="grid size-4.5 page-desktop:size-4 place-items-center rounded-full shadow-2xs"
                          style={{ backgroundColor: color.hex }}
                        >
                          {active && <Check className="size-2.5 text-white" aria-hidden="true" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          <div className="order-first flex min-h-7 items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-baseline gap-2">
              <h1
                id="notes-center-title"
                className="text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)] shrink-0"
              >
                {translate("笔记")}
              </h1>
              {annotations.length > 0 && (
                <span className="text-[11.5px] font-medium tabular-nums text-[var(--plip-ink-muted)]">
                  {filtered.length === annotations.length
                    ? translate("{length} 条", { length: annotations.length })
                    : translate("{length} / {length2} 条", { length: filtered.length, length2: annotations.length })}
                </span>
              )}
            </div>

            {selectedBook && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onExportBookNotes(selectedBook)}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)] transition cursor-pointer"
                >
                  <Download className="size-4" />
                  <span>{translate("导出 MD")}</span>
                </button>
                {!selectedBook.isPrivate && exportTargets && exportTargets.length > 0 && onExportBookNotesToPlugin && (
                  exportTargets.map((target) => (
                    <button
                      key={target.id}
                      type="button"
                      disabled={exportingTargetId !== null}
                      onClick={() => {
                        setExportingTargetId(target.id);
                        void onExportBookNotesToPlugin(target.id, selectedBook).finally(() =>
                          setExportingTargetId(null),
                        );
                      }}
                      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] disabled:opacity-50"
                    >
                      <span>{translate('导出到 {name}', { name: target.name })}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        <div className="hidden page-desktop:block">
          <NoteBookFilters
            booksWithNotes={booksWithNotes}
            bookNoteCounts={bookNoteCounts}
            annotationCount={annotations.length}
            selectedBookId={selectedBookId}
            onSelectBook={selectBook}
          />
        </div>
      </header>

      {/* Main Content Stage */}
      <div
        onScroll={(event) => {
          const next = event.currentTarget.scrollTop > 4;
          setListScrolled((prev) => (prev === next ? prev : next));
        }}
        className="plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2 page-desktop:pt-4"
      >
        <div className="mb-3 page-desktop:hidden">
          <NoteBookFilters
            booksWithNotes={booksWithNotes}
            bookNoteCounts={bookNoteCounts}
            annotationCount={annotations.length}
            selectedBookId={selectedBookId}
            onSelectBook={(id) => {
              triggerHaptic('selection');
              selectBook(id);
            }}
          />
        </div>
        {filtered.length === 0 ? (
          <div ref={resultsMotionRef} className="plip-notes-empty mt-2 flex w-full flex-col items-center rounded-2xl bg-[var(--plip-surface-muted)]/35 px-6 py-[clamp(2rem,9vh,4rem)] text-center">
            <div className="mb-2.5 flex size-10 items-center justify-center rounded-2xl bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]">
              <Highlighter className="size-5" />
            </div>
            <h2 className="text-sm font-semibold text-[var(--plip-ink)]">
              {hasFilters ? translate("没有符合筛选条件的笔记") : translate("还没有读书笔记")}
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--plip-ink-muted)]">
              {hasFilters
                ? translate("试试更换关键词或调整筛选条件。")
                : translate("在阅读页选中文字，即可添加划线或写想法。")}
            </p>
            {hasFilters && (
              <button
                type="button"
                onClick={() => setFilters(DEFAULT_NOTES_FILTERS)}
                className="mt-4 inline-flex h-8 items-center rounded-full bg-[var(--plip-accent-soft)] px-4 text-xs font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
              >
                {translate("清除全部筛选")}
              </button>
            )}
          </div>
        ) : (
          <div ref={resultsMotionRef} className="plip-notes-grid grid grid-cols-1 gap-3 @[760px]/page:grid-cols-2 @[1180px]/page:grid-cols-3">
            {filtered.map((note, idx) => (
              <NoteCard
                key={note.id}
                note={note}
                book={bookMap.get(note.bookId)}
                deferred={idx >= 8}
                deleteFailed={deleteError === note.id}
                formatShortDate={formatShortDate}
                onEdit={setEditingNoteId}
                onOpenBookAt={onOpenBookAt}
                onDelete={deleteNote}
              />
            ))}
          </div>
        )}
      </div>

      <MotionPresence>{editingNote && editingBook && (
        <ThoughtDrawer
          key={editingNote.id}
          annotation={editingNote}
          onClose={() => setEditingNoteId(null)}
          onUpdateAnnotation={onUpdateAnnotation}
          onDeleteAnnotation={onDeleteAnnotation}
          onAskAiAboutQuote={onAskAiAboutNote && !editingBook.isPrivate ? () => {
            setEditingNoteId(null);
            onAskAiAboutNote(editingBook, editingNote);
          } : undefined}
        />
      )}</MotionPresence>
    </section>
  );
});
