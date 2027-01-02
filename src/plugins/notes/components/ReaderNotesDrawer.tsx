import { memo, type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  BookOpen,
  Button,
  chapterTitle,
  Check,
  Copy,
  Download,
  DrawerCloseButton,
  ExternalLink,
  formatDate,
  HIGHLIGHT_COLORS,
  Highlighter,
  Loader2,
  Pencil,
  readerDrawerHeaderPadding,
  ReaderSlideDrawer,
  SegmentedControl,
  Sparkles,
  Trash2,
  useLocale,
} from '../../../core/plugins/hostSdk';
import { localizeLabel, translate } from '../i18n';
import type { Annotation, BookMeta, HighlightColor } from '../../../types/book';

function syncViewportScrolled(viewport: HTMLElement | null, scrolled: boolean) {
  if (!viewport) return;
  const next = scrolled ? 'true' : 'false';
  if (viewport.dataset.scrolled !== next) {
    viewport.dataset.scrolled = next;
  }
}

interface ReaderNoteCardProps {
  item: Annotation;
  deferred: boolean;
  onJumpAndClose: (anno: Annotation) => void;
  onOpenThoughtDrawer: (anno: Annotation) => void;
  onDeleteAnnotation: (id: string) => void;
}

const ReaderNoteCard = memo(function ReaderNoteCard({
  item,
  deferred,
  onJumpAndClose,
  onOpenThoughtDrawer,
  onDeleteAnnotation,
}: ReaderNoteCardProps) {
  useLocale();
  const colorHex =
    HIGHLIGHT_COLORS.find((c) => c.id === item.color)?.hex;

  return (
    <div
      className={`plip-eink-card flex flex-col gap-2.5 rounded-[14px] bg-[var(--plip-card-bg)] p-3.5 shadow-[var(--plip-settings-card-shadow)] transition-shadow hover:shadow-[var(--plip-toolbar-shadow)]${deferred ? ' plip-deferred-note' : ''}`}
    >
      <button
        type="button"
        title={translate("回到原文")}
        onClick={() => onJumpAndClose(item)}
        className="w-full cursor-pointer rounded-xl bg-[var(--plip-quote-bg)] px-3 py-2 text-left transition hover:brightness-[0.98]"
        style={colorHex ? {
          backgroundColor: `color-mix(in srgb, ${colorHex} 6.5%, transparent)`,
        } : undefined}
      >
        <span className="plip-font-serif block whitespace-pre-wrap text-[14.5px] leading-[1.8] text-[var(--plip-ink)] [overflow-wrap:anywhere]">
          {item.quote}
        </span>
      </button>

      {item.thoughts.length > 0 && (
        <div className="space-y-2 text-xs text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">
          {item.thoughts.map((t) => (
            <div
              key={t.id}
              className="flex items-start gap-2"
            >
              <Badge
                tone={t.isAi ? 'accent' : 'neutral'}
                size="md"
                pill
                className="select-none"
              >
                {t.isAi
                  ? <Sparkles className="size-[11px] shrink-0" aria-hidden="true" />
                  : <Highlighter className="size-[11px] shrink-0" aria-hidden="true" />}
                <span>{t.isAi ? translate("AI 伴读") : translate("想法")}</span>
              </Badge>
              <p className="select-text min-w-0 flex-1 whitespace-pre-wrap leading-[21px]">
                {t.content}
              </p>
            </div>
          ))}
        </div>
      )}

      <div className={`mt-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 ${item.thoughts.length > 0 ? 'pt-1' : 'pt-1.5'}`}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            onClick={() => onJumpAndClose(item)}
            className="plip-inline-act plip-nav-hit relative"
            data-tone="primary"
          >
            <BookOpen className="size-[13px] shrink-0" aria-hidden="true" />
            <span>{translate("回到原文")}</span>
          </button>
          <span className="plip-slash" aria-hidden="true">/</span>
          <button
            type="button"
            onClick={() => onOpenThoughtDrawer(item)}
            className="plip-inline-act plip-nav-hit relative"
            data-tone="muted"
          >
            <Pencil className="size-[13px] shrink-0" aria-hidden="true" />
            <span>{item.thoughts.length > 0 ? translate("编辑想法") : translate("写想法")}</span>
          </button>
          <span className="plip-slash" aria-hidden="true">/</span>
          <button
            type="button"
            onClick={() => onDeleteAnnotation(item.id)}
            aria-label={translate("删除笔记")}
            className="plip-inline-act plip-nav-hit relative"
            data-tone="danger"
          >
            <Trash2 className="size-[13px] shrink-0" aria-hidden="true" />
            <span>{translate("删除")}</span>
          </button>
        </div>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
          {formatDate(item.updatedAt)}
        </span>
      </div>
    </div>
  );
});

/** Reader notes & highlights panel of the Notes plugin (`reader.drawer`, layer `panel`). */
interface NotesDrawerProps {
  book: BookMeta;
  annotations: Annotation[];
  onClose: () => void;
  onJumpToAnnotation: (anno: Annotation) => void;
  onOpenThoughtDrawer: (anno: Annotation) => void;
  onDeleteAnnotation: (id: string) => void;
  onExportMarkdown: () => void;
  onCopyMarkdown: () => Promise<boolean>;
  exportTargets?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  onExportToPlugin?: (pluginId: string) => Promise<void>;
}

export function ReaderNotesDrawer({
  book,
  annotations,
  onClose,
  onJumpToAnnotation,
  onOpenThoughtDrawer,
  onDeleteAnnotation,
  onExportMarkdown,
  onCopyMarkdown,
  exportTargets,
  onExportToPlugin,
}: NotesDrawerProps) {
  const locale = useLocale();
  const [filterType, setFilterType] = useState<'all' | 'thoughts' | 'highlights'>('all');
  const [colorFilter, setColorFilter] = useState<HighlightColor | 'all'>('all');
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const [exportingTargetId, setExportingTargetId] = useState<string | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const handleJumpAndClose = useCallback(
    (anno: Annotation) => {
      onJumpToAnnotation(anno);
      onClose();
    },
    [onJumpToAnnotation, onClose],
  );

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const filtered = useMemo(() => {
    return annotations.filter((a) => {
      if (filterType === 'thoughts' && a.thoughts.length === 0) return false;
      if (filterType === 'highlights' && a.thoughts.length > 0) return false;
      if (colorFilter !== 'all' && a.color !== colorFilter) return false;
      return true;
    });
  }, [annotations, filterType, colorFilter]);

  const grouped = useMemo(() => {
    const map = new Map<number, { title: string; items: Annotation[] }>();
    for (const a of filtered) {
      const entry = map.get(a.chapterIndex) ?? {
        title: a.chapterTitle || chapterTitle(a.chapterIndex),
        items: [],
      };
      entry.items.push(a);
      map.set(a.chapterIndex, entry);
    }
    const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
    let offset = 0;
    return entries.map(([chIdx, group]) => {
      group.items.sort((a, b) => a.blockIndex - b.blockIndex || a.startOffset - b.startOffset);
      const startIndex = offset;
      offset += group.items.length;
      return [chIdx, { ...group, startIndex }] as const;
    });
  }, [locale, filtered]);

  const hasFilters = filterType !== 'all' || colorFilter !== 'all';

  useEffect(() => {
    syncViewportScrolled(viewportRef.current, (scrollRef.current?.scrollTop ?? 0) > 4);
  }, [filterType, colorFilter, grouped.length]);

  return (
    <ReaderSlideDrawer side="right" label={translate("笔记与想法")} maxWidth="sm:max-w-[460px]" onClose={onClose}>
      <div
        className={`flex items-center justify-between gap-2 px-4 sm:px-5 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-4')}`}
      >
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h3 className="truncate text-[15px] font-semibold">{translate("笔记与想法")}</h3>
          <span className="shrink-0 text-xs tabular-nums text-[var(--plip-ink-muted)]">
            {annotations.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={copying}
            onClick={async () => {
              setCopying(true);
              setCopied(false);
              try {
                setCopied(await onCopyMarkdown());
              } finally {
                setCopying(false);
              }
            }}
          >
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--plip-success)]" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? translate("已复制") : translate("复制")}</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={onExportMarkdown}
          >
            <Download className="h-3.5 w-3.5" />
            <span>{translate("导出 MD")}</span>
          </Button>
          <DrawerCloseButton onClose={onClose} />
        </div>
      </div>

        {!book.isPrivate && exportTargets && exportTargets.length > 0 && onExportToPlugin && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 sm:px-5 pb-2.5">
            {exportTargets.map((target) => {
              const busy = exportingTargetId === target.id;
              return (
                <Button
                  key={target.id}
                  variant="secondary"
                  size="sm"
                  disabled={exportingTargetId !== null}
                  onClick={() => {
                    setExportingTargetId(target.id);
                    void onExportToPlugin(target.id)
                      .catch(() => {})
                      .finally(() => setExportingTargetId(null));
                  }}
                >
                  {busy ? (
                    <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  ) : (
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  )}
                  <span>{translate('导出到 {name}', { name: target.name })}</span>
                </Button>
              );
            })}
          </div>
        )}

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 sm:px-5 pt-0.5 pb-2.5">
          <SegmentedControl
            ariaLabel={translate("按笔记类型筛选")}
            size="sm"
            value={filterType}
            onChange={setFilterType}
            options={[
              { value: 'all', label: translate("全部") },
              { value: 'thoughts', label: translate("含想法") },
              { value: 'highlights', label: translate("仅划线") },
            ]}
          />
          <div className="flex items-center gap-0.5 sm:gap-1">
            {HIGHLIGHT_COLORS.map((c) => {
              const active = colorFilter === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  title={localizeLabel(c.label)}
                  onClick={() => setColorFilter(active ? 'all' : c.id)}
                  aria-label={translate("筛选{label}划线", { label: localizeLabel(c.label) })}
                  aria-pressed={active}
                  className={`plip-nav-hit relative flex size-6 sm:size-5 cursor-pointer items-center justify-center rounded-full transition ${
                    active ? 'opacity-100' : 'opacity-75 hover:opacity-100 hover:scale-105'
                  }`}
                >
                  <span
                    className="grid size-4 place-items-center rounded-full shadow-[var(--plip-elev-ctrl)]"
                    style={{ backgroundColor: c.hex }}
                  >
                    {active && (
                      <Check
                        className={`size-2.5 ${c.id === 'amber' || c.id === 'green' ? 'text-black/85' : 'text-white'}`}
                        aria-hidden="true"
                      />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div
          ref={viewportRef}
          style={{ '--plip-mask-bottom': '24px' } as CSSProperties}
          className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
        >
        <div
          ref={scrollRef}
          onScroll={(event) => {
            syncViewportScrolled(viewportRef.current, event.currentTarget.scrollTop > 4);
          }}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5 pt-3 pb-7 space-y-5"
        >
          {grouped.length === 0 ? (
            <div className="py-20 text-center">
              <Highlighter className="mx-auto mb-3 h-8 w-8 text-[var(--plip-ink-muted)] opacity-50" />
              <p className="text-sm text-[var(--plip-ink-soft)]">
                {hasFilters && annotations.length > 0
                  ? translate("没有符合筛选条件的笔记")
                  : translate("暂无划线与想法")}
              </p>
              {hasFilters && annotations.length > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setFilterType('all');
                    setColorFilter('all');
                  }}
                  className="mt-3"
                >
                  {translate("清除全部筛选")}
                </Button>
              )}
            </div>
          ) : (
            grouped.map(([chIdx, group]) => (
              <div key={chIdx}>
                <h4 className="mb-2.5 text-xs font-semibold text-[var(--plip-ink-muted)]">
                  {group.title}
                </h4>
                <div className="space-y-3">
                  {group.items.map((item, itemIdx) => (
                    <ReaderNoteCard
                      key={item.id}
                      item={item}
                      deferred={group.startIndex + itemIdx >= 8}
                      onJumpAndClose={handleJumpAndClose}
                      onOpenThoughtDrawer={onOpenThoughtDrawer}
                      onDeleteAnnotation={onDeleteAnnotation}
                    />
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
        </div>
    </ReaderSlideDrawer>
  );
}
