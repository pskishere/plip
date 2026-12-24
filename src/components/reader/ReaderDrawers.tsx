import { formatBookAuthor } from '../../lib/i18n/libraryLabels';
import { formatNumber, localizeLabel, translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { isNativeMobileApp } from '../../lib/native/mobileNative';
import { Drawer, DrawerCloseButton, DrawerHeader } from '../common/Drawer';
import { ReaderSlideDrawer, readerDrawerHeaderPadding } from './ReaderSlideDrawer';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark as BookmarkIcon,
  BookOpen,
  Columns2,
  FileText,
  GitBranch,
  Keyboard,
  List,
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
  BookMeta,
  Bookmark,
  ChapterData,
  FontFamily,
  PageFlipStyle,
  PageWidth,
  ReaderSettings,
  ReadingMode,
  ZhConvertMode,
} from '../../types/book';
import { DEFAULT_READER_SETTINGS } from '../../types/book';
import { useBuiltinPlugins } from '../../core/plugins/builtinPluginsContext';
import { useReaderThemes } from '../../core/plugins/hostSlots';
import { PaperBackgroundPicker, PaperColorPicker } from './PaperColorPicker';
import { ReaderControlDrawer, READER_CONTROL_BODY, READER_CONTROL_SECTION, READER_CONTROL_TITLE } from './ReaderControlDrawer';
import { searchBookText, type BookSearchHit } from '../../lib/text/librarySearch';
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

const TOC_VIRTUAL_THRESHOLD = 120;
const TOC_ROW_HEIGHT = 42;
const TOC_OVERSCAN = 12;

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
  const [tocScrollTop, setTocScrollTop] = useState(0);
  const [tocViewportHeight, setTocViewportHeight] = useState(640);
  const tabs = [
    { id: 'toc', label: translate("目录 ({count})", { count: book.toc.length }), icon: List },
    { id: 'bookmarks', label: translate("书签 ({count})", { count: bookmarks.length }), icon: BookmarkIcon },
    { id: 'mindmap', label: translate("全书导图"), icon: GitBranch },
  ] as const;

  function jumpToChapter(index: number) {
    triggerHaptic('selection');
    onSelectChapter(index);
    onClose();
  }

  const filteredToc = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return book.toc;
    return book.toc.filter((item) => item.title.toLowerCase().includes(q));
  }, [book.toc, filter]);

  const virtualizedToc = filteredToc.length > TOC_VIRTUAL_THRESHOLD;
  const hasFilter = filter.trim().length > 0;
  useLayoutEffect(() => {
    if (tab !== 'toc') return;
    const container = tocListRef.current;
    if (!container) return;
    setTocViewportHeight(Math.max(240, container.clientHeight || 640));
    if (hasFilter) return;
    if (virtualizedToc) {
      const idx = filteredToc.findIndex((item) => item.index === currentChapterIndex);
      if (idx < 0) return;
      const totalHeight = filteredToc.length * TOC_ROW_HEIGHT;
      const maxScroll = Math.max(0, totalHeight - container.clientHeight);
      const targetTop = idx * TOC_ROW_HEIGHT - (container.clientHeight - TOC_ROW_HEIGHT) / 2;
      const clamped = Math.max(0, Math.min(maxScroll, targetTop));
      container.scrollTop = clamped;
      setTocScrollTop(clamped);
      return;
    }
    const activeEl = activeChapterRef.current;
    if (!activeEl) return;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = activeEl.offsetTop - (container.clientHeight - activeEl.offsetHeight) / 2;
    container.scrollTop = Math.max(0, Math.min(maxScroll, targetTop));
  }, [tab, hasFilter, currentChapterIndex, book.id, virtualizedToc, filteredToc]);

  return (
    <ReaderSlideDrawer side="left" label={translate("目录与书签")} maxWidth="max-w-sm" onClose={onClose}>
      <div
        className={`flex items-center justify-between border-b border-[var(--plip-border)] px-4 sm:px-5 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-4')}`}
      >
        <div className="min-w-0 pr-2">
          <h3 className="truncate text-[15px] font-bold">{book.title}</h3>
          <p className="mt-0.5 truncate text-xs text-[var(--plip-ink-muted)]">
            {formatBookAuthor(book.author)} · {translate("{count} 章", { count: book.totalChapters })} · {formatCharCount(book.totalChars)}
          </p>
        </div>
        <DrawerCloseButton onClose={onClose} />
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
                  type="search"
                  enterKeyHint="search"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={translate("筛选章节目录...")}
                  className="h-9.5 page-desktop:h-8 w-full rounded-lg bg-[var(--plip-surface-muted)] pl-8 pr-3 text-[15px] page-desktop:text-xs outline-none"
                />
              </div>
            </div>
            <div
              ref={tocListRef}
              onScroll={virtualizedToc ? (event) => setTocScrollTop(event.currentTarget.scrollTop) : undefined}
              className="relative flex-1 overflow-y-auto overscroll-contain py-1"
            >
              {virtualizedToc ? (() => {
                const startIndex = Math.max(0, Math.floor(tocScrollTop / TOC_ROW_HEIGHT) - TOC_OVERSCAN);
                const endIndex = Math.min(
                  filteredToc.length,
                  Math.ceil((tocScrollTop + tocViewportHeight) / TOC_ROW_HEIGHT) + TOC_OVERSCAN,
                );
                return (
                  <div style={{ height: `${filteredToc.length * TOC_ROW_HEIGHT}px`, position: 'relative' }}>
                    <div style={{ transform: `translate3d(0, ${startIndex * TOC_ROW_HEIGHT}px, 0)` }}>
                      {filteredToc.slice(startIndex, endIndex).map((item) => {
                        const active = item.index === currentChapterIndex;
                        return (
                          <button
                            key={item.index}
                            aria-current={active ? 'location' : undefined}
                            onClick={() => jumpToChapter(item.index)}
                            style={{ paddingLeft: `${20 + item.level * 14}px`, height: `${TOC_ROW_HEIGHT}px` }}
                            className={`flex w-full items-center justify-between gap-2 pr-5 text-left text-[13px] transition hover:bg-[var(--plip-surface-hover)] cursor-pointer ${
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
                  </div>
                );
              })() : filteredToc.map((item) => {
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
                    triggerHaptic('selection');
                    onJumpBookmark(bm);
                    onClose();
                  }}
                  className="plip-press-surface group rounded-xl bg-[var(--plip-paper)] p-3 transition hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--plip-accent)]">
                    <span className="truncate">{bm.chapterTitle}</span>
                    <button
                      type="button"
                      aria-label={translate("删除")}
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerHaptic('warning');
                        onDeleteBookmark(bm.id);
                      }}
                      className="flex min-h-8 min-w-8 page-desktop:min-h-0 page-desktop:min-w-0 items-center justify-center rounded-md p-1.5 page-desktop:p-1 text-[var(--plip-ink-muted)] opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] cursor-pointer"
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
    </ReaderSlideDrawer>
  );
}

/* ==================== 3. Reader appearance and typography ==================== */
interface AppearancePanelProps {
  fixedLayout?: boolean;
  notesEnabled?: boolean;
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

const STEPPER_BUTTON = 'grid size-9 page-desktop:size-7 shrink-0 place-items-center rounded-lg text-[var(--plip-ink-soft)] transition-colors enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] disabled:opacity-30';
const APPEARANCE_SWITCH = 'flex min-h-10 page-desktop:min-h-8 cursor-pointer items-center justify-between gap-3 text-[13px] page-desktop:text-xs text-[var(--plip-ink-soft)]';

function AppearanceChoices<Value extends string>({ label, value, options, columns, onChange, hideLegend = false }: {
  label: string;
  value: Value;
  options: readonly { value: Value; label: string; icon?: IconComponent; sampleClass?: string; hiddenClass?: string }[];
  columns: string;
  onChange: (value: Value) => void;
  hideLegend?: boolean;
}) {
  return (
    <fieldset className="min-w-0">
      <legend className={hideLegend ? 'sr-only' : 'mb-1.5 text-xs font-medium text-[var(--plip-ink-soft)]'}>{label}</legend>
      <div className={`grid gap-0.5 rounded-lg bg-[var(--plip-surface-muted)]/85 p-0.5 ${columns}`}>
        {options.map(({ value: option, label, icon: Icon, sampleClass = '', hiddenClass = '' }) => (
          <button key={option} type="button" aria-pressed={value === option} onClick={() => { triggerHaptic('selection'); onChange(option); }}
            className={`flex min-h-9.5 page-desktop:min-h-7.5 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 py-1 text-center text-xs leading-tight text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-ink)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] aria-pressed:bg-[var(--plip-surface)] aria-pressed:font-semibold aria-pressed:text-[var(--plip-accent)] aria-pressed:shadow-[0_1px_3px_rgba(15,23,42,0.08)] ${sampleClass} ${hiddenClass}`}>
            {Icon && <Icon className="size-3.5 shrink-0" aria-hidden="true" />}
            <span className="min-w-0 truncate">{label}</span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function AppearancePanel({
  settings, onChange, onClose, toggleKey, fixedLayout = false, notesEnabled = true, comicDirection, onComicDirectionChange,
}: AppearancePanelProps) {
  const { isPluginEnabled } = useBuiltinPlugins();
  const pluginThemes = useReaderThemes(isPluginEnabled);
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

          <PaperColorPicker
            variant="swatch"
            showLabel
            label={translate("颜色")}
            value={settings.theme}
            customThemeId={settings.customThemeId}
            customThemes={pluginThemes}
            onChange={theme => onChange({ theme, customThemeId: undefined })}
            onSelectCustomTheme={theme => onChange({ theme: theme.base, customThemeId: theme.id })}
          />

          <PaperBackgroundPicker
            label={translate("背景")}
            theme={settings.theme}
            textured={settings.paperTexture !== false}
            onChange={paperTexture => onChange({ paperTexture })}
          />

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

        {fixedLayout && (
          <section aria-labelledby={sectionId + '-flow'} className={READER_CONTROL_SECTION}>
            <h3 id={sectionId + '-flow'} className={READER_CONTROL_TITLE}>
              <BookOpen className="size-3.5 text-[var(--plip-accent)]" aria-hidden="true" />
              <span>{translate("翻页设置")}</span>
            </h3>

            <AppearanceChoices<ReadingMode> label={translate("翻页模式")}
              value={settings.readingMode === 'dual' ? 'dual' : 'paged'}
              columns="grid-cols-2" onChange={readingMode => onChange({ readingMode })}
              options={[
                { value: 'paged', label: translate("单页翻页"), icon: BookOpen },
                { value: 'dual', label: translate("双页翻页"), icon: Columns2 },
              ]} />

            <AppearanceChoices<PageFlipStyle> label={translate("翻页动效")} value={settings.pageFlipStyle ?? 'curl'}
              columns="grid-cols-2" onChange={pageFlipStyle => onChange({ pageFlipStyle })}
              options={[
                { value: 'curl', label: translate("仿真翻书") },
                { value: 'slide', label: translate("轻快左右平移") },
              ]} />

            <label className={APPEARANCE_SWITCH}>
              <span>{translate("单手点击下一页")}</span>
              <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.tapAnywhereNext)}
                onChange={event => { triggerHaptic('selection'); onChange({ tapAnywhereNext: event.target.checked }); }} />
            </label>

            {isNativeMobileApp() && (
              <>
                <label className={APPEARANCE_SWITCH}>
                  <span>{translate("音量键翻页")}</span>
                  <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.volumePageTurn)}
                    onChange={event => { triggerHaptic('selection'); onChange({ volumePageTurn: event.target.checked }); }} />
                </label>
                <label className={APPEARANCE_SWITCH}>
                  <span>{translate("阅读时保持屏幕常亮")}</span>
                  <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.keepScreenOn)}
                    onChange={event => { triggerHaptic('selection'); onChange({ keepScreenOn: event.target.checked }); }} />
                </label>
                <label className={APPEARANCE_SWITCH}>
                  <span>{translate("沉浸阅读隐藏状态栏")}</span>
                  <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.hideStatusBar)}
                    onChange={event => { triggerHaptic('selection'); onChange({ hideStatusBar: event.target.checked }); }} />
                </label>
              </>
            )}
          </section>
        )}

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
              <div className={`grid gap-1.5 ${notesEnabled ? 'grid-cols-3' : 'grid-cols-2'}`}>
                {([
                  { key: 'textIndent', label: translate("首行缩进") },
                  { key: 'justify', label: translate("两端对齐") },
                  ...(notesEnabled ? [{ key: 'showInlineThoughts' as const, label: translate("行内想法气泡") }] : []),
                ] as Array<{ key: 'textIndent' | 'justify' | 'showInlineThoughts'; label: string }>).map(({ key, label }) => (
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
                columns={comicDirection ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-3'} onChange={readingMode => onChange({ readingMode })}
                options={[
                  { value: 'scroll', label: translate("上下滚动"), icon: ScrollText },
                  { value: 'paged', label: translate("单页翻页"), icon: BookOpen },
                  { value: 'dual', label: translate(comicDirection ? "双页翻页" : "桌面双栏"), icon: Columns2, hiddenClass: comicDirection ? '' : 'hidden sm:flex' },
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
                  onChange={event => { triggerHaptic('selection'); onChange({ tapAnywhereNext: event.target.checked }); }} />
              </label>

              {isNativeMobileApp() && (
                <>
                  <label className={APPEARANCE_SWITCH}>
                    <span>{translate("音量键翻页")}</span>
                    <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.volumePageTurn)}
                      onChange={event => { triggerHaptic('selection'); onChange({ volumePageTurn: event.target.checked }); }} />
                  </label>
                  <label className={APPEARANCE_SWITCH}>
                    <span>{translate("阅读时保持屏幕常亮")}</span>
                    <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.keepScreenOn)}
                      onChange={event => { triggerHaptic('selection'); onChange({ keepScreenOn: event.target.checked }); }} />
                  </label>
                  <label className={APPEARANCE_SWITCH}>
                    <span>{translate("沉浸阅读隐藏状态栏")}</span>
                    <input type="checkbox" role="switch" className="plip-setting-switch shrink-0" checked={Boolean(settings.hideStatusBar)}
                      onChange={event => { triggerHaptic('selection'); onChange({ hideStatusBar: event.target.checked }); }} />
                  </label>
                </>
              )}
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
  /** Precomputed search hits from the reader when `hitsQuery` matches `query` (avoids scanning the book twice). */
  hits?: BookSearchHit[];
  hitsQuery?: string;
  activeIndex?: number | null;
  onQueryChange: (q: string) => void;
  onSelectHit: (index: number, hits: BookSearchHit[]) => void;
  onClose: () => void;
}

export function SearchDrawer({
  allChapters,
  initialQuery,
  hits,
  hitsQuery,
  activeIndex = null,
  onQueryChange,
  onSelectHit,
  onClose,
}: SearchDrawerProps) {
  const [input, setInput] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery.trim());
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const id = setTimeout(() => {
      const next = input.trim();
      setQuery(next);
      onQueryChange(next);
    }, 180);
    return () => clearTimeout(id);
  }, [input, onQueryChange]);

  const results = useMemo(() => {
    if (hits && hitsQuery !== undefined && hitsQuery === query) return hits;
    return searchBookText(allChapters, query, 120);
  }, [allChapters, hits, hitsQuery, query]);
  const searching = query !== input.trim();

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const close = () => {
    onQueryChange(input.trim());
    onClose();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) return;
    const hits = trimmed === query ? results : searchBookText(allChapters, trimmed, 120);
    if (trimmed !== query) {
      setQuery(trimmed);
      onQueryChange(trimmed);
    }
    if (!hits.length) return;
    const nextIdx =
      trimmed === query && activeIndex !== null && activeIndex >= 0 && activeIndex < hits.length
        ? (event.shiftKey ? (activeIndex - 1 + hits.length) % hits.length : (activeIndex + 1) % hits.length)
        : 0;
    onSelectHit(nextIdx, hits);
    onClose();
  };

  return (
    <ReaderSlideDrawer side="right" label={translate("搜索全书正文内容...")} maxWidth="max-w-md" onClose={close}>
      <div
        className={`flex items-center gap-2 border-b border-[var(--plip-border)] px-4 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-3.5')}`}
      >
        <Search className="h-4 w-4 shrink-0 text-[var(--plip-ink-muted)]" />
        <input
          type="search"
          enterKeyHint="search"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={translate("搜索全书正文内容...")}
          autoFocus
          className="flex-1 bg-transparent text-[15px] page-desktop:text-sm outline-none placeholder:text-[var(--plip-ink-muted)]"
        />
        {input && (
          <button
            type="button"
            onClick={() => {
              setInput('');
              setQuery('');
              onQueryChange('');
            }}
            aria-label={translate("清空搜索")}
            className="plip-close-button flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
          >
            <X className="size-3.5" />
          </button>
        )}
        <DrawerCloseButton onClose={close} />
      </div>

        <div role="status" className="px-4 py-2 text-[11px] text-[var(--plip-ink-muted)] border-b border-[var(--plip-border)]">
          {searching ? translate("检索中…") : query
            ? translate("找到 {length} 处匹配{value2}", { length: results.length, value2: results.length >= 120 ? translate("（仅显示前 120 条）") : "" })
            : translate("输入关键词即可检索全书所有章节")}
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-[var(--plip-border)]">
          {!searching && results.map((hit, idx) => {
            const isActive = activeIndex === idx && query === input.trim();
            return (
              <button
                key={`${hit.chapterIndex}-${hit.blockIndex}-${hit.textOffset}`}
                ref={isActive ? activeItemRef : undefined}
                onClick={() => {
                  onSelectHit(idx, results);
                  onClose();
                }}
                className={`plip-press-surface block w-full px-4 py-3 text-left transition hover:bg-[var(--plip-surface-hover)] cursor-pointer ${
                  isActive ? 'border-l-2 border-[var(--plip-accent)] bg-[var(--plip-accent-soft)]/50' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-[var(--plip-accent)]">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <FileText className="h-3 w-3 shrink-0" />
                    <span className="truncate">{hit.chapterTitle}</span>
                  </span>
                  <span className="shrink-0 tabular-nums text-[10px] text-[var(--plip-ink-muted)]">
                    {idx + 1} / {results.length}
                  </span>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                  {hit.before}
                  <mark className="rounded-sm bg-amber-400/45 text-[var(--plip-ink)]">{hit.match}</mark>
                  {hit.after}
                </p>
              </button>
            );
          })}
        </div>
    </ReaderSlideDrawer>
  );
}

/* ==================== 5. Keyboard Shortcuts Drawer ==================== */
export function ShortcutsDrawer({
  onClose,
  notesEnabled = true,
  aiEnabled = true,
}: {
  onClose: () => void;
  notesEnabled?: boolean;
  aiEnabled?: boolean;
}) {
  const rows: Array<[string, string]> = [
    [translate("← / →  或  J / K"), translate("翻页 / 滚动阅读（到页尾自动切章）")],
    ['[  /  ]', translate("上一章 / 下一章")],
    ['Space', translate("向下翻页 / 暂停或继续自动阅读")],
    ['G', translate("开启 / 停止自动阅读滚屏")],
    ['M', translate("切换 滚动 / 单页翻页 / 桌面双栏 模式")],
    ['T', translate("打开 / 关闭章节目录与书签")],
    ...(notesEnabled ? [['N', translate("打开 / 关闭笔记与想法")] as [string, string]] : []),
    ['A', translate("打开 / 关闭排版、亮度与繁简设置")],
    ['D', translate("快速切换日间 / 深色主题")],
    ['R', translate("开始 / 暂停听书")],
    ...(aiEnabled ? [['I', translate("打开 / 关闭伴读问答")] as [string, string]] : []),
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
