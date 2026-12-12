import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { formatDate, formatNumber, localizeLabel, translate, useLocale } from '../../lib/i18n';
import { chapterTitle } from '../../lib/utils/chapterTitles.ts';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { useMotionClosing } from '../common/MotionPresence';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark as BookmarkIcon,
  BookOpen,
  Check,
  Columns2,
  Copy,
  Download,
  FileText,
  GitBranch,
  Highlighter,
  Keyboard,
  List,
  MessageSquare,
  Minus,
  Plus,
  ScrollText,
  Search,
  Sun,
  Trash2,
  Type,
  X,
  type IconComponent,
} from '../icons/IconfontIcons';
import type {
  Annotation,
  BookMeta,
  Bookmark,
  ChapterData,
  FontFamily,
  HighlightColor,
  PageFlipStyle,
  PageWidth,
  ReaderSettings,
  ReadingMode,
  ZhConvertMode,
} from '../../types/book';
import { DEFAULT_READER_SETTINGS } from '../../types/book';
import { PaperColorPicker } from './PaperColorPicker';
import { ReaderControlDrawer, READER_CONTROL_BODY, READER_CONTROL_SECTION, READER_CONTROL_TITLE } from './ReaderControlDrawer';
import { HIGHLIGHT_COLORS } from './SelectionToolbar';
import { hasMacOverlayTitlebar } from '../../lib/native/tauriBridge';
import { searchBookText } from '../../lib/text/librarySearch';
import { formatCharCount } from '../../lib/utils';
import { BookMindMapContent } from './BookMindMapDrawer';

/* ==================== 1. TOC & Bookmarks Drawer ==================== */
export type TocTab = 'toc' | 'bookmarks' | 'mindmap';

interface TocDrawerProps {
  book: BookMeta;
  currentChapterIndex: number;
  bookmarks: Bookmark[];
  chapters: ChapterData[];
  tab: TocTab;
  onTabChange: (tab: TocTab) => void;
  onClose: () => void;
  onSelectChapter: (index: number) => void;
  onJumpBookmark: (bm: Bookmark) => void;
  onDeleteBookmark: (id: string) => void;
  onToast: (message: string) => void;
}

export function TocDrawer({
  book,
  currentChapterIndex,
  bookmarks,
  chapters,
  tab,
  onTabChange,
  onClose,
  onSelectChapter,
  onJumpBookmark,
  onDeleteBookmark,
  onToast,
}: TocDrawerProps) {
  const [filter, setFilter] = useState('');
  const tocListRef = useRef<HTMLDivElement>(null);
  const activeChapterRef = useRef<HTMLButtonElement>(null);
  const tabs = [
    { id: 'toc', label: translate("目录 ({count})", { count: book.toc.length }), icon: List },
    { id: 'bookmarks', label: translate("书签 ({count})", { count: bookmarks.length }), icon: BookmarkIcon },
    { id: 'mindmap', label: translate("全书导图"), icon: GitBranch },
  ] as const;

  function jumpToChapter(index: number) {
    onSelectChapter(index);
    onClose();
  }

  const filteredToc = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return book.toc;
    return book.toc.filter((item) => item.title.toLowerCase().includes(q));
  }, [book.toc, filter]);

  const hasFilter = filter.trim().length > 0;
  useLayoutEffect(() => {
    if (tab !== 'toc' || hasFilter) return;
    const container = tocListRef.current;
    const activeEl = activeChapterRef.current;
    if (!container || !activeEl) return;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = activeEl.offsetTop - (container.clientHeight - activeEl.offsetHeight) / 2;
    container.scrollTop = Math.max(0, Math.min(maxScroll, targetTop));
  }, [tab, hasFilter, currentChapterIndex, book.id]);

  const closing = useMotionClosing();
  return (
    <div
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-reader-drawer-overlay fixed inset-0 z-40 flex justify-start bg-black/22 backdrop-blur-[2px] ${
        hasMacOverlayTitlebar() ? 'pointer-fine:sm:pt-9' : ''
      }`}
      onClick={onClose}
    >
      <aside
        role="dialog"
        aria-label={translate("目录与书签")}
        data-ios-back-reader-panel={closing ? undefined : ''}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-sm flex-col overflow-hidden sm:rounded-2xl border-r sm:border border-[var(--plip-border-strong)]/80 bg-[var(--plip-surface)]/95 backdrop-blur-2xl shadow-[0_18px_50px_rgba(15,23,42,0.16)] plip-safe-bottom plip-motion-panel plip-motion-panel-left"
      >
        <div
          className={`flex items-center justify-between border-b border-[var(--plip-border)] px-4 sm:px-5 pb-3.5 ${
            hasMacOverlayTitlebar()
              ? 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] pointer-fine:pt-9 sm:pt-4 sm:pointer-fine:pt-4'
              : 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] sm:pt-4'
          }`}
        >
          <div className="min-w-0 pr-2">
            <h3 className="truncate text-[15px] font-bold">{book.title}</h3>
            <p className="mt-0.5 truncate text-xs text-[var(--plip-ink-muted)]">
              {formatBookAuthor(book.author)} · {translate("{count} 章", { count: book.totalChapters })} · {formatCharCount(book.totalChars)}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label={translate("关闭")}
            className="flex size-6 items-center justify-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] cursor-pointer plip-close-button"
          >
            <X className="size-3.5" />
          </button>
        </div>

        <div role="group" aria-label={translate("目录")} className="grid shrink-0 grid-cols-3 border-b border-[var(--plip-border)] px-3">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={tab === id}
              onClick={() => onTabChange(id)}
              className="flex min-h-10 min-w-0 items-center justify-center gap-1.5 border-b-2 border-transparent px-1 py-2 text-xs font-semibold text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] aria-pressed:border-[var(--plip-accent)] aria-pressed:text-[var(--plip-accent)] cursor-pointer"
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
            </button>
          ))}
        </div>

        {tab === 'toc' ? (
          <>
            <div className="p-3 border-b border-[var(--plip-border)]">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--plip-ink-muted)]" />
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={translate("筛选章节目录...")}
                  className="h-8 w-full rounded-lg bg-[var(--plip-surface-muted)] pl-8 pr-3 text-xs outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                />
              </div>
            </div>
            <div ref={tocListRef} className="relative flex-1 overflow-y-auto py-1">
              {filteredToc.map((item) => {
                const active = item.index === currentChapterIndex;
                return (
                  <button
                    key={item.index}
                    ref={active ? activeChapterRef : undefined}
                    aria-current={active ? 'location' : undefined}
                    onClick={() => jumpToChapter(item.index)}
                    style={{ paddingLeft: `${20 + item.level * 14}px` }}
                    className={`flex w-full items-center justify-between gap-2 py-2.5 pr-5 text-left text-[13px] transition hover:bg-[var(--plip-surface-hover)] cursor-pointer ${
                      active
                        ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                        : 'text-[var(--plip-ink)]'
                    }`}
                  >
                    <span className="truncate">{item.title}</span>
                    <span className="shrink-0 text-[11px] text-[var(--plip-ink-muted)]">
                      {formatCharCount(item.charCount)}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        ) : tab === 'bookmarks' ? (
          <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
            {bookmarks.length === 0 ? (
              <div className="py-16 text-center text-xs text-[var(--plip-ink-muted)]">
                {translate("暂无书签。按 B 或点击书签按钮即可添加。")}
              </div>
            ) : (
              bookmarks.map((bm) => (
                <div
                  key={bm.id}
                  onClick={() => {
                    onJumpBookmark(bm);
                    onClose();
                  }}
                  className="group rounded-xl bg-[var(--plip-paper)] p-3 transition hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--plip-accent)]">
                    <span className="truncate">{bm.chapterTitle}</span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteBookmark(bm.id);
                      }}
                      className="rounded p-1 text-[var(--plip-ink-muted)] opacity-0 group-hover:opacity-100 hover:bg-red-500/10 hover:text-red-500 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                    {bm.excerpt}
                  </p>
                </div>
              ))
            )}
          </div>
        ) : (
          <BookMindMapContent
            book={book}
            chapters={chapters}
            currentChapterIndex={currentChapterIndex}
            onJumpChapter={jumpToChapter}
            onToast={onToast}
          />
        )}
      </aside>
    </div>
  );
}

/* ==================== 2. Notes & Highlights Drawer ==================== */
interface NotesDrawerProps {
  book: BookMeta;
  annotations: Annotation[];
  onClose: () => void;
  onJumpToAnnotation: (anno: Annotation) => void;
  onOpenThoughtDrawer: (anno: Annotation) => void;
  onDeleteAnnotation: (id: string) => void;
  onExportMarkdown: () => void;
  onCopyMarkdown: () => Promise<boolean>;
}

export function NotesDrawer({
  book,
  annotations,
  onClose,
  onJumpToAnnotation,
  onOpenThoughtDrawer,
  onDeleteAnnotation,
  onExportMarkdown,
  onCopyMarkdown,
}: NotesDrawerProps) {
  const locale = useLocale();
  const [filterType, setFilterType] = useState<'all' | 'thoughts' | 'highlights'>('all');
  const [colorFilter, setColorFilter] = useState<HighlightColor | 'all'>('all');
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);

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

  const closing = useMotionClosing();
  return (
    <div
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-reader-drawer-overlay fixed inset-0 z-40 flex justify-end bg-black/22 backdrop-blur-[2px] ${
        hasMacOverlayTitlebar() ? 'pointer-fine:sm:pt-9' : ''
      }`}
      onClick={onClose}
    >
      <aside
        data-ios-back-reader-panel={closing ? undefined : ''}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-md flex-col overflow-hidden sm:rounded-2xl border-l sm:border border-[var(--plip-border-strong)]/80 bg-[var(--plip-surface)]/95 backdrop-blur-2xl shadow-[0_18px_50px_rgba(15,23,42,0.16)] plip-safe-bottom plip-motion-panel plip-motion-panel-right"
      >
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-b border-[var(--plip-border)] px-4 sm:px-5 pb-3.5 ${
            hasMacOverlayTitlebar()
              ? 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] pointer-fine:pt-9 sm:pt-4 sm:pointer-fine:pt-4'
              : 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] sm:pt-4'
          }`}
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
            <button
              onClick={onClose}
              aria-label={translate("关闭")}
              className="flex size-6 items-center justify-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] cursor-pointer plip-close-button"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>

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
            {HIGHLIGHT_COLORS.map((c) => (
              <button
                key={c.id}
                onClick={() => setColorFilter(colorFilter === c.id ? 'all' : c.id)}
                aria-label={translate("筛选{label}划线", { label: localizeLabel(c.label) })}
                aria-pressed={colorFilter === c.id}
                className={`h-3.5 w-3.5 rounded-full cursor-pointer ${
                  colorFilter === c.id ? 'ring-2 ring-[var(--plip-ink)] ring-offset-1' : 'opacity-75'
                }`}
                style={{ backgroundColor: c.hex }}
              />
            ))}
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
                              className="hover:text-red-500 cursor-pointer"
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
      </aside>
    </div>
  );
}

/* ==================== 3. Reader appearance and typography ==================== */
interface AppearancePanelProps {
  fixedLayout?: boolean;
  comicDirection?: 'ltr' | 'rtl';
  onComicDirectionChange?: (direction: 'ltr' | 'rtl') => void;
  settings: ReaderSettings;
  onChange: (patch: Partial<ReaderSettings>) => void;
  onClose: () => void;
  toggleKey?: string;
}

const FONTS: Array<{ value: FontFamily; label: string; sampleClass: string }> = [
  { value: 'sans', label: '系统黑体', sampleClass: 'plip-font-sans' },
  { value: 'serif', label: '雅致宋体', sampleClass: 'plip-font-serif' },
  { value: 'kai', label: '楷体韵味', sampleClass: 'plip-font-kai' },
  { value: 'mono', label: '清晰等宽', sampleClass: 'plip-font-mono' },
];

const SPACING_CONTROLS = [
  { key: 'lineHeight', label: '行距', unit: '×', min: 1.4, max: 2.5, step: 0.1 },
  { key: 'letterSpacing', label: '字距', unit: 'em', min: 0, max: 0.14, step: 0.02 },
  { key: 'paragraphSpacing', label: '段距', unit: 'em', min: 0.5, max: 2, step: 0.15 },
] as const;

const STEPPER_BUTTON = 'grid size-7 shrink-0 place-items-center rounded-lg text-[var(--plip-ink-soft)] transition-colors enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] disabled:opacity-30';
const APPEARANCE_SWITCH = 'flex min-h-8 cursor-pointer items-center justify-between gap-3 text-xs text-[var(--plip-ink-soft)]';

function AppearanceChoices<Value extends string>({ label, value, options, columns, onChange, hideLegend = false }: {
  label: string;
  value: Value;
  options: readonly { value: Value; label: string; icon?: IconComponent; sampleClass?: string }[];
  columns: string;
  onChange: (value: Value) => void;
  hideLegend?: boolean;
}) {
  return (
    <fieldset className="min-w-0">
      <legend className={hideLegend ? 'sr-only' : 'mb-1.5 text-xs font-medium text-[var(--plip-ink-soft)]'}>{label}</legend>
      <div className={`grid gap-0.5 rounded-lg bg-[var(--plip-surface-muted)]/85 p-0.5 ${columns}`}>
        {options.map(({ value: option, label, icon: Icon, sampleClass = '' }) => (
          <button key={option} type="button" aria-pressed={value === option} onClick={() => onChange(option)}
            className={`flex min-h-7.5 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 py-1 text-center text-xs leading-tight text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] aria-pressed:bg-[var(--plip-surface)] aria-pressed:font-semibold aria-pressed:text-[var(--plip-accent)] aria-pressed:shadow-[0_1px_3px_rgba(15,23,42,0.08)] ${sampleClass}`}>
            {Icon && <Icon className="size-3.5 shrink-0" aria-hidden="true" />}
            <span className="min-w-0 truncate">{label}</span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function AppearancePanel({
  settings, onChange, onClose, toggleKey, fixedLayout = false, comicDirection, onComicDirectionChange,
}: AppearancePanelProps) {
  const sectionId = useId();
  const brightnessId = useId();
  const fontSizeId = useId();
  const brightness = settings.brightness ?? DEFAULT_READER_SETTINGS.brightness;
  const brightnessLabel = formatNumber(brightness, { style: 'percent' });
  const brightnessProgress = `${((brightness - 0.35) / (1 - 0.35)) * 100}%`;
  const fontSizeProgress = `${((settings.fontSize - 12) / (36 - 12)) * 100}%`;
  return (
    <ReaderControlDrawer title={translate("排版、亮度与纸色")} onClose={onClose} toggleKey={toggleKey}>
      <div className={`${READER_CONTROL_BODY} divide-y divide-[var(--plip-border)]/75`}>
        {/* 1. Light & Paper */}
        <section aria-labelledby={sectionId + '-display'} className={READER_CONTROL_SECTION}>
          <h3 id={sectionId + '-display'} className={READER_CONTROL_TITLE}>
            <Sun className="size-3.5 text-[var(--plip-accent)]" aria-hidden="true" />
            <span>{translate("阅读显示")}</span>
          </h3>

          <PaperColorPicker variant="swatch" label={translate("纸色")} value={settings.theme} onChange={theme => onChange({ theme })} />

          <div className="space-y-1 pt-0.5">
            <div className="grid grid-cols-[auto_minmax(0,1fr)_2.75rem] items-center gap-2.5 text-xs">
              <label htmlFor={brightnessId} className="text-[var(--plip-ink-soft)]">{translate("阅读亮度")}</label>
              <input
                id={brightnessId}
                type="range"
                min={0.35}
                max={1}
                step={0.05}
                value={brightness}
                aria-valuetext={brightnessLabel}
                style={{ '--slider-progress': brightnessProgress } as React.CSSProperties}
                onChange={event => onChange({ brightness: Number(event.target.value) })}
                className="plip-appearance-range"
              />
              <output htmlFor={brightnessId} className="text-end font-semibold tabular-nums text-[var(--plip-ink)]">{brightnessLabel}</output>
            </div>

            <label className={APPEARANCE_SWITCH}>
              <span>{translate("暖光滤镜")}</span>
              <input type="checkbox" role="switch" checked={settings.warmFilter}
                onChange={event => onChange({ warmFilter: event.target.checked })} className="plip-setting-switch shrink-0" />
            </label>
          </div>
        </section>

        {!fixedLayout && (
          <>
            {/* 2. Typography */}
            <section aria-labelledby={sectionId + '-text'} className={`@container/appearance ${READER_CONTROL_SECTION}`}>
              <h3 id={sectionId + '-text'} className={READER_CONTROL_TITLE}>
                <Type className="size-3.5 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate("文字排版")}</span>
              </h3>

              {/* Font Size */}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <label htmlFor={fontSizeId} className="font-medium text-[var(--plip-ink-soft)]">{translate("字号")}</label>
                  <output htmlFor={fontSizeId} className="font-semibold tabular-nums text-[var(--plip-ink)]">{settings.fontSize}px</output>
                </div>
                <div className="flex items-center gap-1.5">
                  <button type="button" aria-label={translate("减小字号")} disabled={settings.fontSize <= 12}
                    onClick={() => onChange({ fontSize: Math.max(12, settings.fontSize - 1) })}
                    className={`${STEPPER_BUTTON} text-xs font-semibold`}>A−</button>
                  <input
                    id={fontSizeId}
                    type="range"
                    min={12}
                    max={36}
                    step={1}
                    value={settings.fontSize}
                    aria-label={translate("调节字号大小")}
                    style={{ '--slider-progress': fontSizeProgress } as React.CSSProperties}
                    onChange={event => onChange({ fontSize: Number(event.target.value) })}
                    className="plip-appearance-range min-w-0 flex-1"
                  />
                  <button type="button" aria-label={translate("增大字号")} disabled={settings.fontSize >= 36}
                    onClick={() => onChange({ fontSize: Math.min(36, settings.fontSize + 1) })}
                    className={`${STEPPER_BUTTON} text-[13px] font-semibold`}>A+</button>
                </div>
              </div>

              {/* Font Family */}
              <fieldset className="min-w-0">
                <legend className="mb-1.5 text-xs font-medium text-[var(--plip-ink-soft)]">{translate("字体")}</legend>
                <div className="grid grid-cols-2 gap-1.5">
                  {FONTS.map(font => {
                    const selected = settings.fontFamily === font.value;
                    return (
                      <button
                        key={font.value}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onChange({ fontFamily: font.value })}
                        className={`flex min-h-8.5 min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-2 py-1 text-left transition focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] ${
                          selected
                            ? 'border-[var(--plip-accent)]/45 bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                            : 'border-transparent bg-[var(--plip-surface-muted)]/75 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`grid size-5.5 shrink-0 place-items-center rounded-md text-[11px] font-semibold ${font.sampleClass} ${
                            selected
                              ? 'bg-[var(--plip-surface)]/85 text-[var(--plip-accent)]'
                              : 'bg-[var(--plip-surface)]/75 text-[var(--plip-ink)]'
                          }`}
                        >
                          Aa
                        </span>
                        <span className={`min-w-0 truncate text-xs ${selected ? 'font-semibold' : 'font-medium'} ${font.sampleClass}`}>
                          {localizeLabel(font.label)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              {/* Spacing Steppers */}
              <div role="group" aria-label={translate("排版间距")} className="grid gap-1.5 @[300px]/appearance:grid-cols-3">
                {SPACING_CONTROLS.map(({ key, label, unit, min, max, step }) => {
                  const displayLabel = translate(label);
                  const value = settings[key] ?? DEFAULT_READER_SETTINGS[key];
                  const adjust = (delta: number) => {
                    const next = Number((value + delta).toFixed(2));
                    onChange({ [key]: Math.min(max, Math.max(min, next)) });
                  };
                  return (
                    <div key={key} className="flex min-w-0 items-center justify-between rounded-lg bg-[var(--plip-surface-muted)]/70 px-2 py-1 @[300px]/appearance:flex-col @[300px]/appearance:gap-0.5 @[300px]/appearance:px-1">
                      <span className="text-[11px] font-medium leading-tight text-[var(--plip-ink-muted)]">{displayLabel}</span>
                      <div className="flex shrink-0 items-center justify-center">
                        <button type="button" aria-label={translate("减小{label}", { label: displayLabel })}
                          disabled={value <= min} onClick={() => adjust(-step)} className={STEPPER_BUTTON}>
                          <Minus className="size-3" aria-hidden="true" />
                        </button>
                        <output aria-label={displayLabel} className="flex min-w-9 items-baseline justify-center gap-px text-xs font-semibold tabular-nums text-[var(--plip-ink)]">
                          {formatNumber(value, { minimumFractionDigits: 1, maximumFractionDigits: 2 })}
                          <span className="text-[9px] font-normal text-[var(--plip-ink-muted)]">{unit}</span>
                        </output>
                        <button type="button" aria-label={translate("增大{label}", { label: displayLabel })}
                          disabled={value >= max} onClick={() => adjust(step)} className={STEPPER_BUTTON}>
                          <Plus className="size-3" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Zh Convert */}
              <AppearanceChoices<ZhConvertMode> label={translate("繁简实时转换")} value={settings.zhConvert ?? 'original'}
                columns="grid-cols-3" onChange={zhConvert => onChange({ zhConvert })}
                options={[
                  { value: 'original', label: translate("保持原文") },
                  { value: 'simplified', label: translate("转为简体") },
                  { value: 'traditional', label: translate("轉為繁體") },
                ]} />

              {/* Paragraph & Inline toggles */}
              <div className="grid grid-cols-3 gap-1.5">
                {([
                  { key: 'textIndent', label: translate("首行缩进") },
                  { key: 'justify', label: translate("两端对齐") },
                  { key: 'showInlineThoughts', label: translate("行内想法气泡") },
                ] as const).map(({ key, label }) => (
                  <button key={key} type="button" aria-pressed={settings[key]}
                    onClick={() => onChange({ [key]: !settings[key] })}
                    className="flex min-h-8 cursor-pointer items-center justify-center rounded-lg border border-transparent bg-[var(--plip-surface-muted)]/75 px-1.5 text-center text-[11px] font-medium leading-tight text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] aria-pressed:border-[var(--plip-accent)]/35 aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:font-semibold aria-pressed:text-[var(--plip-accent)]">
                    <span className="truncate">{label}</span>
                  </button>
                ))}
              </div>
            </section>

            {/* 3. Reading Flow & Page Layout */}
            <section aria-labelledby={sectionId + '-flow'} className={READER_CONTROL_SECTION}>
              <h3 id={sectionId + '-flow'} className={READER_CONTROL_TITLE}>
                <BookOpen className="size-3.5 text-[var(--plip-accent)]" aria-hidden="true" />
                <span>{translate("翻页设置")}</span>
              </h3>

              <AppearanceChoices<ReadingMode> label={translate("翻页模式")} value={settings.readingMode}
                columns="grid-cols-3" onChange={readingMode => onChange({ readingMode })}
                options={[
                  { value: 'scroll', label: translate("上下滚动"), icon: ScrollText },
                  { value: 'paged', label: translate("单页翻页"), icon: BookOpen },
                  { value: 'dual', label: translate(comicDirection ? "双页翻页" : "桌面双栏"), icon: Columns2 },
                ]} />

              {comicDirection && onComicDirectionChange && settings.readingMode !== 'scroll' && (
                <AppearanceChoices<'ltr' | 'rtl'> label={translate("翻页方向")} value={comicDirection}
                  columns="grid-cols-2" onChange={onComicDirectionChange}
                  options={[
                    { value: 'ltr', label: translate("从左到右") },
                    { value: 'rtl', label: translate("从右到左") },
                  ]} />
              )}

              {settings.readingMode !== 'scroll' && (
                <AppearanceChoices<PageFlipStyle> label={translate("翻页动效")} value={settings.pageFlipStyle ?? 'curl'}
                  columns="grid-cols-2" onChange={pageFlipStyle => onChange({ pageFlipStyle })}
                  options={[
                    { value: 'curl', label: translate("仿真翻书") },
                    { value: 'slide', label: translate("轻快左右平移") },
                  ]} />
              )}

              <AppearanceChoices<PageWidth> label={translate("阅读页宽")} value={settings.pageWidth ?? 'auto'}
                columns="grid-cols-4" onChange={pageWidth => onChange({ pageWidth })}
                options={[
                  { value: 'auto', label: translate("自适应") },
                  { value: 'narrow', label: translate("精致") },
                  { value: 'medium', label: translate("标准") },
                  { value: 'wide', label: translate("铺满") },
                ]} />

              <label className={APPEARANCE_SWITCH}>
                <span>{translate("单手点击下一页")}</span>
                <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.tapAnywhereNext)}
                  onChange={event => onChange({ tapAnywhereNext: event.target.checked })} />
              </label>
            </section>
          </>
        )}
      </div>
    </ReaderControlDrawer>
  );
}

/* ==================== 4. In-Book Full-Text Search Drawer ==================== */
interface SearchDrawerProps {
  allChapters: ChapterData[];
  initialQuery: string;
  onQueryChange: (q: string) => void;
  onJump: (chapterIndex: number, blockIndex: number, textOffset: number) => void;
  onClose: () => void;
}

export function SearchDrawer({
  allChapters,
  initialQuery,
  onQueryChange,
  onJump,
  onClose,
}: SearchDrawerProps) {
  const [input, setInput] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery.trim());

  useEffect(() => {
    const id = setTimeout(() => {
      const next = input.trim();
      setQuery(next);
      onQueryChange(next);
    }, 180);
    return () => clearTimeout(id);
  }, [input, onQueryChange]);

  const results = useMemo(() => searchBookText(allChapters, query, 120), [allChapters, query]);
  const searching = query !== input.trim();
  const close = () => {
    onQueryChange(input.trim());
    onClose();
  };

  const closing = useMotionClosing();
  return (
    <div
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-reader-drawer-overlay fixed inset-0 z-40 flex justify-end bg-black/22 backdrop-blur-[2px] ${
        hasMacOverlayTitlebar() ? 'pointer-fine:sm:pt-9' : ''
      }`}
      onClick={close}
    >
      <aside
        data-ios-back-reader-panel={closing ? undefined : ''}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-md flex-col overflow-hidden sm:rounded-2xl border-l sm:border border-[var(--plip-border-strong)]/80 bg-[var(--plip-surface)]/95 backdrop-blur-2xl shadow-[0_18px_50px_rgba(15,23,42,0.16)] plip-safe-bottom plip-motion-panel plip-motion-panel-right"
      >
        <div
          className={`flex items-center gap-2 border-b border-[var(--plip-border)] px-4 pb-3.5 ${
            hasMacOverlayTitlebar()
              ? 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] pointer-fine:pt-9 sm:pt-3.5 sm:pointer-fine:pt-3.5'
              : 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] sm:pt-3.5'
          }`}
        >
          <Search className="h-4 w-4 shrink-0 text-[var(--plip-ink-muted)]" />
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={translate("搜索全书正文内容...")}
            autoFocus
            className="flex-1 bg-transparent text-sm outline-none"
          />
          {input && (
            <button
              onClick={() => {
                setInput('');
                setQuery('');
                onQueryChange('');
              }}
              aria-label={translate("清空搜索")}
              className="rounded-full p-1 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            onClick={close}
            className="rounded-full px-2 py-1 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            {translate("关闭")}
          </button>
        </div>

        <div role="status" className="px-4 py-2 text-[11px] text-[var(--plip-ink-muted)] border-b border-[var(--plip-border)]">
          {searching ? translate("检索中…") : query
            ? translate("找到 {length} 处匹配{value2}", { length: results.length, value2: results.length >= 120 ? translate("（仅显示前 120 条）") : "" })
            : translate("输入关键词即可检索全书所有章节")}
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-[var(--plip-border)]">
          {!searching && results.map(hit => (
            <button
              key={`${hit.chapterIndex}-${hit.blockIndex}-${hit.textOffset}`}
              onClick={() => {
                onJump(hit.chapterIndex, hit.blockIndex, hit.textOffset);
                close();
              }}
              className="block w-full px-4 py-3 text-left transition hover:bg-[var(--plip-surface-hover)] cursor-pointer"
            >
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--plip-accent)]">
                <FileText className="h-3 w-3 shrink-0" />
                <span className="truncate">{hit.chapterTitle}</span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                {hit.before}
                <mark className="rounded-sm bg-amber-400/45 text-[var(--plip-ink)]">{hit.match}</mark>
                {hit.after}
              </p>
            </button>
          ))}
        </div>
      </aside>
    </div>
  );
}

/* ==================== 5. Keyboard Shortcuts Drawer ==================== */
export function ShortcutsDrawer({ onClose }: { onClose: () => void }) {
  const rows: Array<[string, string]> = [
    [translate("← / →  或  J / K"), translate("翻页 / 滚动阅读（到页尾自动切章）")],
    ['[  /  ]', translate("上一章 / 下一章")],
    ['Space', translate("向下翻页 / 暂停或继续自动阅读")],
    ['G', translate("开启 / 停止自动阅读滚屏")],
    ['M', translate("切换 滚动 / 单页翻页 / 桌面双栏 模式")],
    ['T', translate("打开 / 关闭章节目录与书签")],
    ['N', translate("打开 / 关闭笔记与想法")],
    ['A', translate("打开 / 关闭排版、亮度与繁简设置")],
    ['D', translate("快速切换日间 / 深色主题")],
    ['R', translate("开始 / 暂停听书")],
    ['I', translate("打开 / 关闭伴读问答")],
    ['O', translate("打开 / 关闭目录中的全书导图")],
    ['H', translate("显示 / 隐藏沉浸阅读上下菜单栏")],
    ['B', translate("添加 / 移除本章书签")],
    ['⌘ / Ctrl + K', translate("全局快捷命令面板（跨书搜/换主播）")],
    ['⌘ / Ctrl + F', translate("全书正文搜索")],
    ['F', translate("进入 / 退出沉浸全屏")],
    ['Esc', translate("关闭面板或返回书架")],
  ];

  return (
    <Drawer label={translate("快捷键")} onClose={onClose}>
      <DrawerHeader title={translate("快捷键")} onClose={onClose} icon={<Keyboard className="size-4 text-[var(--plip-accent)]" />} />
      <div className="min-h-0 flex-1 divide-y divide-[var(--plip-border)] overflow-y-auto overscroll-contain px-4 py-2 sm:px-5">
        {rows.map(([keys, desc]) => (
          <div key={keys} className="flex items-center justify-between gap-4 py-1.5 text-xs">
            <span className="text-[var(--plip-ink-soft)]">{desc}</span>
            <kbd className="max-w-[52%] rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5 text-right font-mono text-[11px] font-medium text-[var(--plip-ink)]">
              {keys}
            </kbd>
          </div>
        ))}
      </div>
    </Drawer>
  );
}
