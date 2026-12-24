import { useEffect, useMemo, useState } from 'react';
import {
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
  MessageSquare,
  readerDrawerHeaderPadding,
  ReaderSlideDrawer,
  Trash2,
  useLocale,
} from '../../../core/plugins/hostSdk';
import { localizeLabel, translate } from '../i18n';
import type { Annotation, BookMeta, HighlightColor } from '../../../types/book';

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
    for (const { items } of map.values()) {
      items.sort((a, b) => a.blockIndex - b.blockIndex || a.startOffset - b.startOffset);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [locale, filtered]);

  return (
    <ReaderSlideDrawer side="right" label={translate("笔记与想法")} maxWidth="max-w-md" onClose={onClose}>
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-[var(--plip-border)] px-4 sm:px-5 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-4')}`}
      >
        <div className="min-w-0">
          <h3 className="text-[15px] font-bold">{translate("笔记与想法")}</h3>
          <p className="truncate text-xs text-[var(--plip-ink-muted)]">
            {translate("《{title}》 · 共 {count} 条记录", { title: book.title, count: annotations.length })}
          </p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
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
            className="flex items-center gap-1 rounded-full px-2.5 py-1 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? translate("已复制") : translate("复制")}</span>
          </button>
          <button
            onClick={onExportMarkdown}
            className="flex items-center gap-1 rounded-full bg-[var(--plip-accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{translate("导出 MD")}</span>
          </button>
          <DrawerCloseButton onClose={onClose} />
        </div>
      </div>

        {!book.isPrivate && exportTargets && exportTargets.length > 0 && onExportToPlugin && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--plip-border)] px-4 sm:px-5 py-2">
            {exportTargets.map((target) => {
              const busy = exportingTargetId === target.id;
              return (
                <button
                  key={target.id}
                  type="button"
                  disabled={exportingTargetId !== null}
                  onClick={() => {
                    setExportingTargetId(target.id);
                    void onExportToPlugin(target.id).finally(() => setExportingTargetId(null));
                  }}
                  className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-full bg-[var(--plip-surface-muted)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-accent-soft)] hover:text-[var(--plip-accent)] disabled:opacity-50"
                >
                  {busy ? (
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <ExternalLink className="size-3" aria-hidden="true" />
                  )}
                  <span>{translate('导出到 {name}', { name: target.name })}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--plip-border)] px-4 sm:px-5 py-2.5">
          <div className="flex items-center gap-1 text-xs">
            {(
              [
                { id: 'all', label: translate("全部") },
                { id: 'thoughts', label: translate("含想法") },
                { id: 'highlights', label: translate("仅划线") },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                onClick={() => setFilterType(t.id)}
                aria-pressed={filterType === t.id}
                className={`rounded-full px-2.5 py-1 font-medium transition cursor-pointer ${
                  filterType === t.id
                    ? 'bg-[var(--plip-ink)] text-[var(--plip-paper)]'
                    : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
                }`}
              >
                {localizeLabel(t.label)}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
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
                  className={`grid size-4 cursor-pointer place-items-center rounded-full transition ${
                    active ? 'opacity-100' : 'opacity-75 hover:opacity-100'
                  }`}
                  style={{ backgroundColor: c.hex }}
                >
                  {active && <Check className="size-2.5 text-white" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {grouped.length === 0 ? (
            <div className="py-20 text-center">
              <Highlighter className="mx-auto mb-3 h-8 w-8 text-[var(--plip-ink-muted)] opacity-50" />
              <p className="text-sm text-[var(--plip-ink-soft)]">{translate("暂无划线与想法")}</p>
            </div>
          ) : (
            grouped.map(([chIdx, group]) => (
              <div key={chIdx}>
                <h4 className="mb-2.5 text-xs font-semibold text-[var(--plip-ink-muted)]">
                  {group.title}
                </h4>
                <div className="space-y-3">
                  {group.items.map((item) => {
                    const colorHex =
                      HIGHLIGHT_COLORS.find((c) => c.id === item.color)?.hex ?? '#1b88ee';
                    return (
                      <div
                        key={item.id}
                        className="rounded-xl bg-[var(--plip-paper)] p-3.5 transition hover:bg-[var(--plip-surface-muted)]/45"
                      >
                        <button
                          type="button"
                          title={translate("原文")}
                          onClick={() => {
                            onJumpToAnnotation(item);
                            onClose();
                          }}
                          className="w-full cursor-pointer rounded-lg px-3 py-2 text-left"
                          style={{ backgroundColor: `color-mix(in srgb, ${colorHex} 6%, transparent)` }}
                        >
                          <span className="block whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--plip-ink)] [overflow-wrap:anywhere]">
                            {item.quote}
                          </span>
                        </button>

                        {item.thoughts.length > 0 && (
                          <div className="mt-2.5 space-y-1.5 rounded-lg bg-[var(--plip-surface-muted)] p-2.5">
                            {item.thoughts.map((t) => (
                              <p
                                key={t.id}
                                className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]"
                              >
                                <span className="mr-1.5 font-semibold text-[var(--plip-accent)]">
                                  {t.isAi ? translate("AI 伴读") : translate("想法")}
                                </span>
                                {t.content}
                              </p>
                            ))}
                          </div>
                        )}

                        <div className="mt-2.5 flex items-center justify-between text-[11px] text-[var(--plip-ink-muted)]">
                          <span>{formatDate(item.updatedAt)}</span>
                          <div className="flex items-center gap-2">
                            <button
                              onClick={() => onOpenThoughtDrawer(item)}
                              className="flex items-center gap-1 hover:text-[var(--plip-accent)] cursor-pointer"
                            >
                              <MessageSquare className="h-3 w-3" />
                              <span>{item.thoughts.length > 0 ? translate("编辑想法") : translate("写想法")}</span>
                            </button>
                            <button
                              onClick={() => onDeleteAnnotation(item.id)}
                              aria-label={translate("删除笔记")}
                              className="hover:text-[var(--plip-danger)] cursor-pointer"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
    </ReaderSlideDrawer>
  );
}
