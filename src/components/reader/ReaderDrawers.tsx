import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { formatDate, formatNumber, localizeLabel, translate, useLocale } from '../../lib/i18n';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { useMotionClosing } from '../common/MotionPresence';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  Bookmark as BookmarkIcon,
  BookOpen,
  Check,
  Columns2,
  Copy,
  Download,
  FileText,
  Highlighter,
  Keyboard,
  List,
  MessageSquare,
  Minus,
  Plus,
  ScrollText,
  Search,
  Trash2,
  X,
} from '../icons/IconfontIcons';
import type {
  Annotation,
  BookMeta,
  Bookmark,
  ChapterData,
  FontFamily,
  HighlightColor,
  PageWidth,
  ReaderSettings,
  ReadingMode,
  ZhConvertMode,
} from '../../types/book';
import { DEFAULT_READER_SETTINGS } from '../../types/book';
import { PaperColorPicker } from './PaperColorPicker';
import { HIGHLIGHT_COLORS } from './SelectionToolbar';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { searchBookText } from '../../lib/text/librarySearch';
import { formatCharCount } from '../../lib/utils';

/* ==================== 1. TOC & Bookmarks Drawer ==================== */
interface TocDrawerProps {
  book: BookMeta;
  currentChapterIndex: number;
  bookmarks: Bookmark[];
  onClose: () => void;
  onSelectChapter: (index: number) => void;
  onJumpBookmark: (bm: Bookmark) => void;
  onDeleteBookmark: (id: string) => void;
}

export function TocDrawer({
  book,
  currentChapterIndex,
  bookmarks,
  onClose,
  onSelectChapter,
  onJumpBookmark,
  onDeleteBookmark,
}: TocDrawerProps) {
  const [tab, setTab] = useState<'toc' | 'bookmarks'>('toc');
  const [filter, setFilter] = useState('');

  const filteredToc = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return book.toc;
    return book.toc.filter((item) => item.title.toLowerCase().includes(q));
  }, [book.toc, filter]);

  const closing = useMotionClosing();
  return (
    <div
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay fixed inset-0 z-40 flex justify-start bg-black/22 backdrop-blur-[2px] p-0 sm:p-3 ${
        isTauriApp() ? 'sm:pt-9' : ''
      }`}
      onClick={onClose}
    >
      <aside
        data-ios-back-reader-panel={closing ? undefined : ''}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-sm flex-col overflow-hidden sm:rounded-2xl border-r sm:border border-[var(--plip-border-strong)]/80 bg-[var(--plip-surface)]/95 backdrop-blur-2xl shadow-[0_18px_50px_rgba(15,23,42,0.16)] plip-safe-bottom plip-motion-panel plip-motion-panel-left"
      >
        <div
          className={`flex items-center justify-between border-b border-[var(--plip-border)] px-4 sm:px-5 pb-3.5 ${
            isTauriApp()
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
            className="rounded-full p-1.5 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex border-b border-[var(--plip-border)] px-5">
          <button
            onClick={() => setTab('toc')}
            className={`flex items-center gap-1.5 border-b-2 py-2.5 pr-4 text-xs font-semibold transition cursor-pointer ${
              tab === 'toc'
                ? 'border-[var(--plip-accent)] text-[var(--plip-accent)]'
                : 'border-transparent text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
            }`}
          >
            <List className="h-3.5 w-3.5" />
            <span>{translate("目录 ({count})", { count: book.toc.length })}</span>
          </button>
          <button
            onClick={() => setTab('bookmarks')}
            className={`flex items-center gap-1.5 border-b-2 py-2.5 px-4 text-xs font-semibold transition cursor-pointer ${
              tab === 'bookmarks'
                ? 'border-[var(--plip-accent)] text-[var(--plip-accent)]'
                : 'border-transparent text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
            }`}
          >
            <BookmarkIcon className="h-3.5 w-3.5" />
            <span>{translate("书签 ({count})", { count: bookmarks.length })}</span>
          </button>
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
            <div className="flex-1 overflow-y-auto py-1">
              {filteredToc.map((item) => {
                const active = item.index === currentChapterIndex;
                return (
                  <button
                    key={item.index}
                    onClick={() => {
                      onSelectChapter(item.index);
                      onClose();
                    }}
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
        ) : (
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
        title: a.chapterTitle || translate("第 {value1} 章", { value1: a.chapterIndex + 1 }),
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
      className={`plip-motion-overlay fixed inset-0 z-40 flex justify-end bg-black/22 backdrop-blur-[2px] p-0 sm:p-3 ${
        isTauriApp() ? 'sm:pt-9' : ''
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
            isTauriApp()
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
              className="rounded-full p-1.5 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
            >
              <X className="h-4 w-4" />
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
                        className="rounded-xl bg-[var(--plip-paper)] p-3.5 transition hover:bg-[var(--plip-surface-hover)]"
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
  settings: ReaderSettings;
  onChange: (patch: Partial<ReaderSettings>) => void;
  onClose: () => void;
  toggleKey?: string;
}

const FONTS: Array<{ id: FontFamily; label: string; sampleClass: string }> = [
  { id: 'sans', label: '系统黑体', sampleClass: 'plip-font-sans' },
  { id: 'serif', label: '雅致宋体', sampleClass: 'plip-font-serif' },
  { id: 'kai', label: '楷体韵味', sampleClass: 'plip-font-kai' },
  { id: 'mono', label: '清晰等宽', sampleClass: 'plip-font-mono' },
];

const SPACING_CONTROLS = [
  { key: 'lineHeight', label: '行距', unit: '×', min: 1.4, max: 2.5, step: 0.1 },
  { key: 'letterSpacing', label: '字距', unit: 'em', min: 0, max: 0.14, step: 0.02 },
  { key: 'paragraphSpacing', label: '段距', unit: 'em', min: 0.5, max: 2, step: 0.15 },
] as const;

const SPACING_BUTTON_CLASS =
  'flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--plip-ink-soft)] pointer-coarse:size-11 transition-colors enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] enabled:active:bg-[var(--plip-accent-soft)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--plip-accent)] disabled:opacity-30';

export function AppearancePanel({ settings, onChange, onClose, toggleKey, fixedLayout = false }: AppearancePanelProps) {
  const brightnessId = useId();
  const fontSizeId = useId();
  const brightness = settings.brightness ?? DEFAULT_READER_SETTINGS.brightness;
  const brightnessLabel = formatNumber(brightness, { style: 'percent' });
  return (
    <Drawer label={translate("排版、亮度与纸色")} width="sm:max-w-[400px]" onClose={onClose} toggleKey={toggleKey}>
      <DrawerHeader title={translate("排版、亮度与纸色")} onClose={onClose} />
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
        <PaperColorPicker label={translate("纸色")} value={settings.theme} onChange={theme => onChange({ theme })} />

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3 text-xs">
            <label htmlFor={brightnessId} className="font-medium text-[var(--plip-ink-soft)]">{translate("阅读亮度")}</label>
            <output htmlFor={brightnessId} className="font-semibold tabular-nums">{brightnessLabel}</output>
          </div>
          <input
            id={brightnessId}
            type="range" min={0.35} max={1} step={0.05}
            value={brightness} aria-valuetext={brightnessLabel}
            onChange={event => onChange({ brightness: Number(event.target.value) })}
            className="block w-full cursor-pointer accent-[var(--plip-accent)] pointer-coarse:h-11"
          />
          <label className="flex min-h-7 pointer-coarse:min-h-11 cursor-pointer items-center justify-between gap-3 text-xs text-[var(--plip-ink-soft)]">
            {translate("暖光滤镜")}
            <input type="checkbox" role="switch" checked={settings.warmFilter}
              onChange={event => onChange({ warmFilter: event.target.checked })}
              className="plip-setting-switch" />
          </label>
        </div>

        {!fixedLayout && (
          <>
        {/* 3 Reading Modes */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--plip-ink-muted)]">
            {translate("翻页模式")}
          </label>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'scroll', label: translate("上下滚动"), icon: ScrollText },
                { id: 'paged', label: translate("单页翻页"), icon: BookOpen },
                { id: 'dual', label: translate("桌面双栏"), icon: Columns2 },
              ] as Array<{ id: ReadingMode; label: string; icon: typeof ScrollText }>
            ).map((m) => {
              const Icon = m.icon;
              return (
                <button
                  key={m.id}
                  aria-pressed={settings.readingMode === m.id}
                  onClick={() => onChange({ readingMode: m.id })}
                  className={`flex items-center justify-center gap-1 rounded-xl py-2 text-xs font-medium transition cursor-pointer ${
                    settings.readingMode === m.id
                      ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                      : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Page Flip Animation (when paginated) */}
        {settings.readingMode !== 'scroll' && (
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--plip-ink-muted)]">
              {translate("翻页动效")}
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                aria-pressed={(settings.pageFlipStyle ?? 'curl') === 'curl'}
                onClick={() => onChange({ pageFlipStyle: 'curl' })}
                className={`rounded-xl py-1.5 text-xs font-medium cursor-pointer ${
                  (settings.pageFlipStyle ?? 'curl') === 'curl'
                    ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
                }`}
              >
                {translate("仿真翻书")}
              </button>
              <button
                aria-pressed={settings.pageFlipStyle === 'slide'}
                onClick={() => onChange({ pageFlipStyle: 'slide' })}
                className={`rounded-xl py-1.5 text-xs font-medium cursor-pointer ${
                  settings.pageFlipStyle === 'slide'
                    ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                    : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
                }`}
              >
                {translate("轻快左右平移")}
              </button>
            </div>
          </div>
        )}

        {/* Font Size Slider + Line/Letter/Paragraph Spacing */}
        <div className="space-y-3">
          <div>
            <label htmlFor={fontSizeId} className="mb-1 flex items-center justify-between text-xs text-[var(--plip-ink-soft)]">
              <span className="pointer-coarse:hidden">{translate("字号大小（⌘+ / ⌘-）")}</span>
              <span className="hidden pointer-coarse:inline">{translate("字号")}</span>
              <span className="font-semibold text-[var(--plip-ink)]">{settings.fontSize}px</span>
            </label>
            <div className="flex items-center gap-2">
              <button
                onClick={() => onChange({ fontSize: Math.max(12, settings.fontSize - 1) })}
                disabled={settings.fontSize <= 12}
                aria-label={translate("减小字号")}
                className="flex h-7 w-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md enabled:hover:bg-[var(--plip-surface-hover)] enabled:cursor-pointer disabled:opacity-30 text-xs font-semibold"
              >
                A-
              </button>
              <input
                type="range"
                id={fontSizeId}
                min={12}
                max={36}
                step={1}
                value={settings.fontSize}
                aria-label={translate("调节字号大小")}
                onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
                className="min-w-0 flex-1 accent-[var(--plip-accent)] cursor-pointer pointer-coarse:h-11"
              />
              <button
                onClick={() => onChange({ fontSize: Math.min(36, settings.fontSize + 1) })}
                disabled={settings.fontSize >= 36}
                aria-label={translate("增大字号")}
                className="flex h-7 w-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md enabled:hover:bg-[var(--plip-surface-hover)] enabled:cursor-pointer disabled:opacity-30 text-sm font-bold"
              >
                A+
              </button>
            </div>
          </div>

          <div role="group" aria-label={translate("排版间距")}>
            {SPACING_CONTROLS.map(({ key, label, unit, min, max, step }) => {
              const displayLabel = translate(label);
              const value = settings[key] ?? DEFAULT_READER_SETTINGS[key];
              const adjust = (amount: number) => {
                const next = Number((value + amount).toFixed(2));
                onChange({ [key]: Math.min(max, Math.max(min, next)) });
              };

              return (
                <div key={key} className="flex min-h-8 items-center justify-between gap-2">
                  <span className="min-w-0 text-xs font-medium leading-tight text-[var(--plip-ink)]">
                    {displayLabel}
                  </span>
                  <div className="flex shrink-0 items-center">
                    <button
                      type="button"
                      aria-label={translate("减小{label}", { label: displayLabel })}
                      disabled={value <= min}
                      onClick={() => adjust(-step)}
                      className={SPACING_BUTTON_CLASS}
                    >
                      <Minus className="size-3" aria-hidden="true" />
                    </button>
                    <output aria-label={displayLabel} className="flex w-14 items-baseline justify-center gap-0.5 text-xs font-semibold tabular-nums text-[var(--plip-ink)]">
                      {formatNumber(value, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      <span className="text-[10px] font-normal text-[var(--plip-ink-soft)]">{unit}</span>
                    </output>
                    <button
                      type="button"
                      aria-label={translate("增大{label}", { label: displayLabel })}
                      disabled={value >= max}
                      onClick={() => adjust(step)}
                      className={SPACING_BUTTON_CLASS}
                    >
                      <Plus className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Font Family */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--plip-ink-muted)]">{translate("字体")}</label>
          <div className="grid grid-cols-2 gap-2">
            {FONTS.map((f) => (
              <button
                key={f.id}
                aria-pressed={settings.fontFamily === f.id}
                onClick={() => onChange({ fontFamily: f.id })}
                className={`rounded-xl py-2 text-xs transition cursor-pointer ${f.sampleClass} ${
                  settings.fontFamily === f.id
                    ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                    : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
                }`}
              >
                {localizeLabel(f.label)}
              </button>
            ))}
          </div>
        </div>

        {/* Simplified / Traditional real-time converter */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--plip-ink-muted)]">
            {translate("繁简实时转换")}
          </label>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'original', label: translate("保持原文") },
                { id: 'simplified', label: translate("转为简体") },
                { id: 'traditional', label: translate("轉為繁體") },
              ] as Array<{ id: ZhConvertMode; label: string }>
            ).map((z) => (
              <button
                key={z.id}
                aria-pressed={(settings.zhConvert ?? 'original') === z.id}
                onClick={() => onChange({ zhConvert: z.id })}
                className={`rounded-xl py-1.5 text-xs transition cursor-pointer ${
                  (settings.zhConvert ?? 'original') === z.id
                    ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                    : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
                }`}
              >
                {z.label}
              </button>
            ))}
          </div>
        </div>

        {/* Page Width (applies cleanly to all reading modes!) */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--plip-ink-muted)]">
            {translate("阅读页宽")}
          </label>
          <div className="grid grid-cols-4 gap-1.5">
            {(
              [
                { id: 'auto', label: translate("自适应") },
                { id: 'narrow', label: translate("精致") },
                { id: 'medium', label: translate("标准") },
                { id: 'wide', label: translate("铺满") },
              ] as Array<{ id: PageWidth; label: string }>
            ).map((w) => (
              <button
                key={w.id}
                aria-pressed={(settings.pageWidth ?? 'auto') === w.id}
                onClick={() => onChange({ pageWidth: w.id })}
                className={`rounded-xl py-1.5 text-xs transition cursor-pointer ${
                  (settings.pageWidth ?? 'auto') === w.id
                    ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                    : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)]'
                }`}
              >
                {w.label}
              </button>
            ))}
          </div>
        </div>

        {/* Typography and interaction settings */}
        <div className="flex flex-wrap gap-1.5 pt-2 border-t border-[var(--plip-border)]">
          {(
            [
              { key: 'textIndent', label: translate("首行缩进") },
              { key: 'justify', label: translate("两端对齐") },
              { key: 'showInlineThoughts', label: translate("行内想法气泡") },
              { key: 'tapAnywhereNext', label: translate("单手点击下一页") },
            ] as const
          ).map((opt) => (
            <button
              key={opt.key}
              aria-pressed={settings[opt.key]}
              onClick={() => onChange({ [opt.key]: !settings[opt.key] })}
              className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                settings[opt.key]
                  ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                  : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
          </>
        )}
      </div>
    </Drawer>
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
      className={`plip-motion-overlay fixed inset-0 z-40 flex justify-end bg-black/22 backdrop-blur-[2px] p-0 sm:p-3 ${
        isTauriApp() ? 'sm:pt-9' : ''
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
            isTauriApp()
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
    ['R', translate("切换沉浸式 AI 神经听书")],
    ['I', translate("打开 / 关闭 AI 问书伴读")],
    ['O', translate("打开 / 关闭全书大纲与思维导图")],
    ['H', translate("显示 / 隐藏沉浸阅读上下菜单栏")],
    ['B', translate("添加 / 移除本章书签")],
    ['⌘ / Ctrl + K', translate("全局快捷命令面板（跨书搜/换主播）")],
    ['⌘ / Ctrl + J', translate("打开书库 AI")],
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
