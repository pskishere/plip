import { useMemo, useRef, useState } from 'react';
import { Badge } from '../../src/components/common/Badge';
import { Button } from '../../src/components/common/Button';
import { SegmentedControl } from '../../src/components/common/SegmentedControl';
import { ReaderControlDrawer } from '../../src/components/reader/ReaderControlDrawer';
import {
  Copy,
  ExternalLink,
  Highlighter,
  History,
  Search,
  Trash2,
} from '../../src/components/icons/IconfontIcons';
import { getAllAnnotations } from '../../src/lib/storage/db';
import { extText } from './extI18n';
import type { ExtensionHistoryEntry } from './protocol';

interface ExtensionHistoryDrawerProps {
  entries: ExtensionHistoryEntry[];
  currentBookId?: string;
  onRemoveEntry: (bookId: string) => void;
  onClearAll: () => void;
  onToast: (message: string) => void;
  onClose: () => void;
}

type HistoryFilterTab = 'all' | 'notes';

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return extText('刚刚');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return new Date(timestamp).toLocaleDateString();
}

export function ExtensionHistoryDrawer({
  entries,
  currentBookId,
  onRemoveEntry,
  onClearAll,
  onToast,
  onClose,
}: ExtensionHistoryDrawerProps) {
  const [query, setQuery] = useState('');
  const [filterTab, setFilterTab] = useState<HistoryFilterTab>('all');
  const viewportRef = useRef<HTMLDivElement>(null);

  const notesCount = useMemo(
    () => entries.filter((entry) => entry.annotationCount > 0).length,
    [entries],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((item) => {
      if (filterTab === 'notes' && item.annotationCount <= 0) return false;
      if (!q) return true;
      return item.title.toLowerCase().includes(q)
        || item.domain.toLowerCase().includes(q)
        || item.url.toLowerCase().includes(q);
    });
  }, [entries, filterTab, query]);

  const handleExportAllNotes = async () => {
    try {
      const all = await getAllAnnotations();
      const webNotes = all.filter((item) => item.bookId.startsWith('ext-web:'));
      if (webNotes.length === 0) {
        onToast(extText('还没有保存任何网页划线或笔记'));
        return;
      }
      const metaById = new Map(entries.map((entry) => [entry.bookId, entry]));
      const grouped = new Map<string, typeof webNotes>();
      for (const note of webNotes) {
        const list = grouped.get(note.bookId) ?? [];
        list.push(note);
        grouped.set(note.bookId, list);
      }

      const blocks: string[] = ['# Plip Web Highlights & Notes'];
      for (const [bookId, notes] of grouped.entries()) {
        const meta = metaById.get(bookId);
        blocks.push(`## ${meta?.title || bookId}`);
        if (meta?.url) blocks.push(`> ${meta.url}`);
        for (const item of notes) {
          const quote = item.quote.trim().replace(/\n+/g, '\n> ');
          blocks.push(`> ${quote}`);
          for (const thought of item.thoughts ?? []) {
            if (thought.content?.trim()) {
              blocks.push(`- ${thought.content.trim()}`);
            }
          }
        }
      }

      await navigator.clipboard.writeText(`${blocks.join('\n\n')}\n`);
      onToast(extText('已复制全部网页笔记为 Markdown'));
    } catch {
      onToast(extText('导出网页笔记失败'));
    }
  };

  return (
    <ReaderControlDrawer
      title={extText('阅读与笔记记录')}
      width="sm:max-w-[420px]"
      onClose={onClose}
    >
      <div className="flex shrink-0 flex-col gap-2.5 bg-[var(--plip-surface)] px-5 pt-2 pb-3">
        <div className="plip-search-bar flex items-center gap-2 px-3">
          <Search className="size-3.5 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={extText('搜索标题或域名…')}
            className="min-w-0 flex-1 bg-transparent text-[length:var(--plip-control-font-md)] text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none"
          />
        </div>

        <div className="flex items-center justify-between gap-2">
          <SegmentedControl<HistoryFilterTab>
            size="sm"
            ariaLabel={extText('阅读与笔记记录')}
            value={filterTab}
            onChange={setFilterTab}
            options={[
              { value: 'all', label: `${extText('全部')} (${entries.length})` },
              { value: 'notes', label: `${extText('含笔记')} (${notesCount})` },
            ]}
          />

          <div className="flex items-center gap-1">
            <Button variant="soft" size="xs" onClick={() => void handleExportAllNotes()} className="gap-1">
              <Copy className="size-3" aria-hidden="true" />
              <span>{extText('导出笔记')}</span>
            </Button>
            {entries.length > 0 && (
              <Button
                variant="danger"
                size="xs"
                iconOnly
                onClick={onClearAll}
                title={extText('清空阅读历史')}
                aria-label={extText('清空阅读历史')}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </div>

      <div
        ref={viewportRef}
        style={{ '--plip-mask-bottom': '24px' } as React.CSSProperties}
        className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col bg-[var(--plip-surface)]"
      >
        <div
          onScroll={(event) => {
            const vp = viewportRef.current;
            if (!vp) return;
            const next = event.currentTarget.scrollTop > 4 ? 'true' : 'false';
            if (vp.dataset.scrolled !== next) vp.dataset.scrolled = next;
          }}
          className="relative flex-1 overflow-y-auto overscroll-contain px-4 pt-1.5 pb-6"
        >
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
              <div className="flex size-10 items-center justify-center rounded-2xl bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]">
                {query.trim() ? <Search className="size-4" aria-hidden="true" /> : <History className="size-4" aria-hidden="true" />}
              </div>
              <p className="mt-3 text-xs text-[var(--plip-ink-muted)]">
                {entries.length === 0 ? extText('暂无阅读记录') : extText('没有匹配的网页记录')}
              </p>
              {query.trim() && (
                <Button variant="secondary" size="sm" onClick={() => setQuery('')} className="mt-3">
                  {extText('清空搜索')}
                </Button>
              )}
            </div>
          ) : (
            <ul className="space-y-2.5">
              {filtered.map((item) => {
                const isCurrent = item.bookId === currentBookId;
                return (
                  <li
                    key={item.bookId}
                    className="plip-eink-card flex flex-col gap-2 rounded-[14px] bg-[var(--plip-card-bg)] p-3.5 shadow-[var(--plip-settings-card-shadow)] transition-shadow hover:shadow-[var(--plip-toolbar-shadow)]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noreferrer"
                        className="min-w-0 flex-1 text-[13.5px] font-semibold leading-snug tracking-[-0.01em] text-[var(--plip-ink)] transition-colors hover:text-[var(--plip-accent)] [overflow-wrap:anywhere]"
                      >
                        {item.title}
                      </a>
                      {isCurrent && (
                        <Badge tone="accent" size="sm" pill className="shrink-0 select-none">
                          {extText('当前')}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--plip-ink-muted)]">
                      <span className="truncate">{item.domain}</span>
                      {item.annotationCount > 0 && (
                        <Badge tone="accent" size="sm" pill className="select-none">
                          <Highlighter className="size-[11px] shrink-0" aria-hidden="true" />
                          <span className="tabular-nums">{item.annotationCount}</span>
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-0.5">
                      <div className="flex items-center gap-x-3">
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noreferrer"
                          className="plip-inline-act plip-nav-hit relative"
                          data-tone="primary"
                        >
                          <ExternalLink className="size-[13px] shrink-0" aria-hidden="true" />
                          <span>{extText('打开原网页')}</span>
                        </a>
                        <span className="plip-slash" aria-hidden="true">/</span>
                        <button
                          type="button"
                          onClick={() => onRemoveEntry(item.bookId)}
                          className="plip-inline-act plip-nav-hit relative"
                          data-tone="danger"
                        >
                          <Trash2 className="size-[13px] shrink-0" aria-hidden="true" />
                          <span>{extText('移除记录')}</span>
                        </button>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                        {formatRelativeTime(item.lastReadAt)}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </ReaderControlDrawer>
  );
}
