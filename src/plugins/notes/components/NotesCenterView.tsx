import { lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  Badge,
  BookCover,
  BookOpen,
  Button,
  Check,
  Download,
  HIGHLIGHT_COLORS,
  Highlighter,
  NavBackButton,
  Pencil,
  Search,
  SegmentedControl,
  Sparkles,
  Trash2,
  triggerHaptic,
  useListTransition,
  useLocale,
  X,
} from '../../../core/plugins/hostSdk';
import { localizeLabel, translate } from '../i18n';
import type { Annotation, BookMeta } from '../../../types/book';
import { DEFAULT_NOTES_FILTERS, type NotesFilters } from './notesFilters';

const LazyThoughtEditorPanel = lazy(() =>
  import('./ThoughtDrawer').then((mod) => ({ default: mod.ThoughtEditorPanel }))
);

function syncScrolledPair(
  header: HTMLElement | null,
  viewport: HTMLElement | null,
  scrolled: boolean,
) {
  if (header) {
    if (scrolled) {
      if (header.dataset.scrolled !== 'true') header.dataset.scrolled = 'true';
    } else if (header.dataset.scrolled !== undefined) {
      delete header.dataset.scrolled;
    }
  }
  if (viewport) {
    if (scrolled) {
      if (viewport.dataset.scrolled !== 'true') viewport.dataset.scrolled = 'true';
    } else if (viewport.dataset.scrolled !== undefined) {
      delete viewport.dataset.scrolled;
    }
  }
}

export interface NotesCenterViewProps {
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
  const accentHex = HIGHLIGHT_COLORS.find(item => item.id === note.color)?.hex;
  return (
    <article
      className={`plip-eink-card group flex min-w-0 flex-col gap-2.5 rounded-[14px] bg-[var(--plip-card-bg)] p-3.5 shadow-[var(--plip-settings-card-shadow)] transition-shadow hover:shadow-[var(--plip-toolbar-shadow)] ${deferred ? 'plip-deferred-note' : ''}`}
    >
      {/* Card Top: Book Title · Chapter + Date */}
      <div className="flex items-center justify-between gap-2.5 text-xs">
        <span className="min-w-0 truncate font-semibold text-[var(--plip-ink)]">
          {book?.title ?? translate("本地书籍")}
          {note.chapterTitle && (
            <span className="font-normal text-[var(--plip-ink-muted)]"> · {note.chapterTitle}</span>
          )}
        </span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
          {formatShortDate(note.updatedAt)}
        </span>
      </div>

      {/* Soft Tinted Serif Quote Block (Zero Vertical Bar) */}
      <blockquote
        className="plip-font-serif select-text m-0 rounded-xl bg-[var(--plip-quote-bg)] px-3 py-2 text-[14.5px] leading-[1.8] text-[var(--plip-ink)] whitespace-pre-wrap [overflow-wrap:anywhere]"
        style={accentHex ? {
          backgroundColor: `color-mix(in srgb, ${accentHex} 6.5%, transparent)`,
        } : undefined}
      >
        {note.quote}
      </blockquote>

      {/* Thoughts (V4 Pill Badge + Text) */}
      {note.thoughts.length > 0 && (
        <div className="space-y-2 text-xs text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">
          {note.thoughts.map((thought) => (
            <div key={thought.id} className="flex items-start gap-2">
              <Badge
                tone={thought.isAi ? 'accent' : 'neutral'}
                size="md"
                pill
                className="select-none"
              >
                {thought.isAi
                  ? <Sparkles className="size-[11px] shrink-0" aria-hidden="true" />
                  : <Highlighter className="size-[11px] shrink-0" aria-hidden="true" />}
                <span>{thought.isAi ? translate("AI 伴读") : translate("想法")}</span>
              </Badge>
              <p className="select-text min-w-0 flex-1 whitespace-pre-wrap leading-[21px]">
                {thought.content}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Transmit Slash Micro Actions */}
      <div className={`mt-auto flex flex-wrap items-center gap-x-3 gap-y-1.5 ${note.thoughts.length > 0 ? 'pt-1' : 'pt-1.5'}`}>
        {book && (
          <>
            <button
              type="button"
              onClick={() => onOpenBookAt(book, note)}
              className="plip-inline-act plip-nav-hit relative"
              data-tone="primary"
            >
              <BookOpen className="size-[13px] shrink-0" aria-hidden="true" />
              <span>{translate("回到原文")}</span>
            </button>
            <span className="plip-slash" aria-hidden="true">/</span>
            <button
              type="button"
              onClick={() => onEdit(note.id)}
              className="plip-inline-act plip-nav-hit relative"
              data-tone="muted"
            >
              <Pencil className="size-[13px] shrink-0" aria-hidden="true" />
              <span>{note.thoughts.length > 0 ? translate("编辑想法") : translate("写想法")}</span>
            </button>
            <span className="plip-slash" aria-hidden="true">/</span>
          </>
        )}
        <button
          type="button"
          aria-label={translate("删除笔记")}
          onClick={() => {
            triggerHaptic('warning');
            void onDelete(note.id);
          }}
          className="plip-inline-act plip-nav-hit relative"
          data-tone="danger"
        >
          <Trash2 className="size-[13px] shrink-0" aria-hidden="true" />
          <span>{translate("删除")}</span>
        </button>
        {deleteFailed && (
          <span role="alert" className="w-full text-[11px] text-[var(--plip-danger)]">
            {translate("笔记删除失败，请重试。")}
          </span>
        )}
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
        data-variant="plain"
        onClick={() => onSelectBook('all')}
        className="plip-chip plip-press-control plip-nav-hit relative shrink-0 whitespace-nowrap"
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
            data-variant="plain"
            onClick={() => onSelectBook(book.id)}
            className="plip-chip plip-press-control plip-nav-hit relative max-w-[260px] shrink-0 whitespace-nowrap pl-1.5 pr-2.5"
          >
            <BookCover
              book={book}
              size="xs"
              className="shrink-0"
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
  const deferredQuery = useDeferredValue(query);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [exportingTargetId, setExportingTargetId] = useState<string | null>(null);
  const headerRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const currentYear = new Date().getFullYear();
  const formatShortDate = useMemo(() => {
    return (timestamp: number) => {
      const date = new Date(timestamp);
      if (!Number.isFinite(date.getTime())) return '';
      const mm = String(date.getMonth() + 1).padStart(2, '0');
      const dd = String(date.getDate()).padStart(2, '0');
      return date.getFullYear() === currentYear ? `${mm} / ${dd}` : `${date.getFullYear()} / ${mm} / ${dd}`;
    };
  }, [currentYear]);

  const deleteNote = useCallback(async (id: string) => {
    setDeleteError(null);
    try {
      await onDeleteAnnotation(id);
    } catch {
      setDeleteError(id);
    }
  }, [onDeleteAnnotation]);

  const selectBook = useCallback((bookId: string) => {
    triggerHaptic('selection');
    setFilters(current => ({ ...current, bookId }));
  }, [setFilters]);

  const latestBooksRef = useRef(books);
  latestBooksRef.current = books;

  const resolveLatestBook = useCallback(
    (book: BookMeta) => latestBooksRef.current.find((item) => item.id === book.id) ?? book,
    [],
  );

  const handleOpenBookAt = useCallback(
    (book: BookMeta, note: Annotation) => {
      onOpenBookAt(resolveLatestBook(book), note);
    },
    [onOpenBookAt, resolveLatestBook],
  );

  // Stabilize bookMap and note-book metadata so background reading-progress saves on
  // unrelated books don't churn memoized filters, covers, or NoteCard rows.
  const stableBooksRef = useRef<{
    signature: string;
    map: Map<string, BookMeta>;
    list: BookMeta[];
  }>({
    signature: '',
    map: new Map(),
    list: [],
  });
  const { bookMap, stableBooks } = useMemo(() => {
    let signature = '';
    for (let i = 0; i < books.length; i += 1) {
      const b = books[i];
      signature += `${b.id}\u0000${b.title}\u0000${b.author}\u0000${b.coverDataUrl ?? ''}\u0000${b.coverTheme}\u0000${b.format}\u0000${b.isPrivate ? '1' : '0'}\u0001`;
    }
    if (signature === stableBooksRef.current.signature) {
      return { bookMap: stableBooksRef.current.map, stableBooks: stableBooksRef.current.list };
    }
    const prevMap = stableBooksRef.current.map;
    const nextMap = new Map<string, BookMeta>();
    const nextList: BookMeta[] = new Array(books.length);
    for (let i = 0; i < books.length; i += 1) {
      const b = books[i];
      const prev = prevMap.get(b.id);
      const resolved =
        prev
        && prev.title === b.title
        && prev.author === b.author
        && prev.coverDataUrl === b.coverDataUrl
        && prev.coverTheme === b.coverTheme
        && prev.format === b.format
        && Boolean(prev.isPrivate) === Boolean(b.isPrivate)
          ? prev
          : b;
      nextMap.set(b.id, resolved);
      nextList[i] = resolved;
    }
    stableBooksRef.current = { signature, map: nextMap, list: nextList };
    return { bookMap: nextMap, stableBooks: nextList };
  }, [books]);

  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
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
  }, [annotations, selectedBookId, colorFilter, kind, deferredQuery, bookMap]);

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
    () => stableBooks.filter((book) => bookNoteCounts.has(book.id)),
    [stableBooks, bookNoteCounts]
  );

  const selectedBook = bookMap.get(selectedBookId);
  const editingBook = editingNote ? bookMap.get(editingNote.bookId) : undefined;
  const [editingBusy, setEditingBusy] = useState(false);
  useEffect(() => {
    if (!editingNote || !editingBook) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !editingBusy) {
        event.preventDefault();
        setEditingNoteId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingBook, editingBusy, editingNote]);
  const hasSecondaryFilters = colorFilter !== 'all' || kind !== 'all';
  const hasFilters = Boolean(deferredQuery.trim()) || selectedBookId !== 'all' || hasSecondaryFilters;
  const resultsMotionRef = useListTransition<HTMLDivElement>(JSON.stringify([selectedBookId, colorFilter, kind]));

  function patchFilters(patch: Partial<NotesFilters>) {
    if ('color' in patch || 'kind' in patch) triggerHaptic('selection');
    setFilters((current) => ({ ...current, ...patch }));
  }

  return (
    <section
      aria-labelledby="notes-center-title"
      className="plip-aura-surface relative flex h-full min-h-0 flex-1 min-w-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]"
    >
      {/* Unified Compact Header */}
      <header
        ref={headerRef}
        data-tauri-drag-region
        className="plip-sticky-header plip-page-gutter shrink-0 pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5"
      >
        <div className="flex flex-col gap-2">
          <div className={`flex flex-col gap-2 @[720px]/page:flex-row @[720px]/page:items-center @[720px]/page:justify-between ${annotations.length ? '' : 'hidden'}`}>
            <div className="flex min-w-0 flex-1 items-center gap-2 @[720px]/page:max-w-sm">
              <label className="plip-search-bar relative flex min-w-0 flex-1 items-center">
                <Search className="pointer-events-none absolute left-2.5 size-3.5 text-[var(--plip-ink-muted)]" />
                <input
                  aria-label={translate("搜索笔记")}
                  type="search"
                  enterKeyHint="search"
                  value={query}
                  onChange={(event) => patchFilters({ query: event.target.value })}
                  placeholder={translate("搜索划线、想法或书名…")}
                  className="h-full w-full bg-transparent pl-8 pr-7 text-[inherit] text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => patchFilters({ query: '' })}
                    aria-label={translate("清空搜索")}
                    className="plip-close-button plip-close-clear absolute right-1.5 grid shrink-0 place-items-center cursor-pointer"
                  >
                    <X aria-hidden="true" />
                  </button>
                )}
              </label>
            </div>

            {annotations.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <SegmentedControl
                  ariaLabel={translate("按笔记类型筛选")}
                  size="lg"
                  value={kind}
                  onChange={(nextKind) => setFilters((current) => ({ ...current, kind: nextKind }))}
                  options={[
                    { value: 'all', label: translate("全部") },
                    { value: 'thoughts', label: translate("含想法") },
                    { value: 'highlights', label: translate("仅划线") },
                  ]}
                />
                <div
                  role="group"
                  aria-label={translate("按标注颜色筛选")}
                  className="flex shrink-0 items-center gap-0.5 page-desktop:gap-1"
                >
                  <button
                    type="button"
                    aria-pressed={colorFilter === 'all'}
                    data-variant="plain"
                    onClick={() => patchFilters({ color: 'all' })}
                    className="plip-chip plip-press-control plip-nav-hit relative mr-1 whitespace-nowrap"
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
                        className={`plip-nav-hit relative flex size-6 page-desktop:h-6 page-desktop:w-5 items-center justify-center rounded-full transition cursor-pointer ${
                          active
                            ? 'opacity-100'
                            : 'opacity-75 hover:opacity-100 hover:scale-105'
                        }`}
                      >
                        <span
                          className="grid size-4 place-items-center rounded-full shadow-[var(--plip-elev-ctrl)]"
                          style={{ backgroundColor: color.hex }}
                        >
                          {active && (
                            <Check
                              className={`size-2.5 ${color.id === 'amber' || color.id === 'green' ? 'text-black/85' : 'text-white'}`}
                              aria-hidden="true"
                            />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          <div className="order-first flex min-h-8 page-desktop:min-h-[var(--plip-control-h-lg)] items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-baseline gap-2">
              <h1
                id="notes-center-title"
                className="text-[16px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)] shrink-0"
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
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onExportBookNotes(resolveLatestBook(selectedBook))}
                >
                  <Download className="size-3.5" />
                  <span>{translate("导出 MD")}</span>
                </Button>
                {!selectedBook.isPrivate && exportTargets && exportTargets.length > 0 && onExportBookNotesToPlugin && (
                  exportTargets.map((target) => (
                    <Button
                      key={target.id}
                      variant="secondary"
                      size="sm"
                      disabled={exportingTargetId !== null}
                      onClick={() => {
                        setExportingTargetId(target.id);
                        void onExportBookNotesToPlugin(target.id, resolveLatestBook(selectedBook))
                          .catch(() => {})
                          .finally(() => setExportingTargetId(null));
                      }}
                    >
                      <span>{translate('导出到 {name}', { name: target.name })}</span>
                    </Button>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        <NoteBookFilters
          booksWithNotes={booksWithNotes}
          bookNoteCounts={bookNoteCounts}
          annotationCount={annotations.length}
          selectedBookId={selectedBookId}
          onSelectBook={selectBook}
        />
      </header>

      {/* Main Content Stage */}
      <div ref={viewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
      <div
        onScroll={(event) => {
          syncScrolledPair(headerRef.current, viewportRef.current, event.currentTarget.scrollTop > 4);
        }}
        className="plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2 page-desktop:pt-4"
      >
        {filtered.length === 0 ? (
          <div ref={resultsMotionRef} className="plip-eink-card plip-notes-empty mt-2 flex w-full flex-col items-center rounded-2xl bg-[var(--plip-card-bg)] px-6 py-[clamp(2rem,9vh,4rem)] text-center shadow-[var(--plip-settings-card-shadow)]">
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
              <Button
                variant="soft"
                size="sm"
                onClick={() => setFilters(DEFAULT_NOTES_FILTERS)}
                className="mt-4"
              >
                {translate("清除全部筛选")}
              </Button>
            )}
          </div>
        ) : (
          <div ref={filtered.length <= 24 ? resultsMotionRef : undefined} className="plip-notes-grid grid grid-cols-1 gap-3.5 @[700px]/page:grid-cols-2 @[1120px]/page:grid-cols-3 @[1540px]/page:grid-cols-4">
            {filtered.map((note, idx) => (
              <NoteCard
                key={note.id}
                note={note}
                book={bookMap.get(note.bookId)}
                deferred={idx >= 8}
                deleteFailed={deleteError === note.id}
                formatShortDate={formatShortDate}
                onEdit={setEditingNoteId}
                onOpenBookAt={handleOpenBookAt}
                onDelete={deleteNote}
              />
            ))}
          </div>
        )}
      </div>
      </div>

      {editingNote && editingBook && (
        <div
          key={editingNote.id}
          data-opaque-subpage="true"
          className="plip-motion-page absolute inset-0 z-20 flex min-h-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]"
        >
          <header
            data-tauri-drag-region
            className="plip-nav-bar plip-page-gutter shrink-0 page-desktop:pt-3 page-desktop:pb-2.5"
          >
            <div className="flex h-11 items-center gap-2 page-desktop:h-auto page-desktop:min-h-[var(--plip-control-h-lg)] page-desktop:gap-2">
              <div className="flex shrink-0 items-center gap-2">
                <NavBackButton
                  onClick={() => { if (!editingBusy) setEditingNoteId(null); }}
                  label={translate("返回")}
                  desktopLabel={translate("笔记")}
                />
                <span aria-hidden="true" className="plip-breadcrumb-slash hidden page-desktop:inline">/</span>
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-[15px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                  {translate("想法与划线")}
                </h2>
                <p className="truncate text-[11px] text-[var(--plip-ink-muted)]">
                  《{editingBook.title}》
                </p>
              </div>
            </div>
          </header>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden pb-[var(--plip-bottom-chrome-height,0px)]">
            <Suspense fallback={null}>
              <LazyThoughtEditorPanel
                annotation={editingNote}
                onClose={() => setEditingNoteId(null)}
                onUpdateAnnotation={onUpdateAnnotation}
                onDeleteAnnotation={onDeleteAnnotation}
                onBusyChange={setEditingBusy}
                variant="page"
                onAskAiAboutQuote={onAskAiAboutNote && !editingBook.isPrivate ? () => {
                  setEditingNoteId(null);
                  onAskAiAboutNote(resolveLatestBook(editingBook), editingNote);
                } : undefined}
              />
            </Suspense>
          </div>
        </div>
      )}
    </section>
  );
});
