import { useEffect, useState } from 'react';
import { formatNumber, translate } from '../../lib/i18n';
import {
  DEFAULT_TRANSLATION_PACK_ID,
  type TranslationGlossaryEntry,
  type TranslationLanguage,
} from '../../lib/ai/bookTranslation';
import {
  defaultTranslatedBookTitle,
  exportTranslatedBookAsEpubFile,
  inspectBookTranslationCoverage,
  saveTranslatedBookToBookshelf,
  type TranslatedBookCoverage,
  type TranslatedBookExportMode,
} from '../../lib/ai/exportTranslatedBook';
import type { BookTranslationPackStat } from '../../lib/storage/db';
import { describeTranslationParams, formatResourceBytes } from '../../lib/media/resourceMeta';
import { triggerHaptic } from '../../lib/native/haptics';
import { Badge } from '../common/Badge';
import { READER_CONTROL_TITLE } from './ReaderControlDrawer';
import { ChevronDown, Download, Languages, Plus, Sparkles, Trash2, X } from '../icons/IconfontIcons';
import {
  actionButton,
  CONTROL_GRID_CLASS,
  CONTROL_LABEL_CLASS,
  SEGMENTED_BUTTON_ACTIVE_CLASS,
  SEGMENTED_BUTTON_BASE_CLASS,
  SEGMENTED_BUTTON_INACTIVE_CLASS,
  SEGMENTED_TRACK_CLASS,
  statusDotClass,
} from './readerTranslationStyles';

export function TranslationPacksSection({
  packs,
  activePackId,
  deletingPackKey,
  canRetranslateChapter,
  wholeBookRunning,
  desktopQueueActive,
  hasLiveDesktopProgress,
  showNewPackButton,
  newPackDisabled,
  onRetranslateChapter,
  onSelectPack,
  onDeletePack,
  onTranslateBookWithNewPack,
}: {
  packs: readonly BookTranslationPackStat[];
  activePackId: string;
  deletingPackKey: string | null;
  canRetranslateChapter: boolean;
  wholeBookRunning: boolean;
  desktopQueueActive: boolean;
  hasLiveDesktopProgress: boolean;
  showNewPackButton: boolean;
  newPackDisabled: boolean;
  onRetranslateChapter: () => void;
  onSelectPack: (packId: string) => void;
  onDeletePack: (pack: BookTranslationPackStat) => void;
  onTranslateBookWithNewPack: () => void;
}) {
  if (packs.length === 0) return null;

  return (
    <div className="space-y-2 pt-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className={READER_CONTROL_TITLE}>
          <Languages className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
          <span>{translate('译文数据包')}</span>
        </h3>
        {canRetranslateChapter && (
          <button
            type="button"
            onClick={onRetranslateChapter}
            data-variant="ghost"
            data-size="xs"
            className={`${actionButton} shrink-0`}
          >
            {translate('重新翻译本章')}
          </button>
        )}
      </div>
      <div className="space-y-2">
        {packs.map((pack) => {
          const isDefault = pack.packId === DEFAULT_TRANSLATION_PACK_ID;
          const isActive = pack.packId === activePackId;
          const packKey = `${pack.language}:${pack.packId}`;
          const isDeleting = deletingPackKey === packKey;
          const metaTags = pack.meta
            ? describeTranslationParams({
                engine: pack.meta.engine,
                model: pack.meta.model,
                glossaryCount: pack.meta.glossaryCount,
              })
            : [];
          const primaryTitle = isDefault
            ? translate('默认译文')
            : (metaTags[0] || pack.packId);
          const detailLine = [
            ...(isDefault ? metaTags : metaTags.slice(1)),
            translate('{count} 章', { count: pack.chapters }),
            ...(pack.bytes > 0 ? [formatResourceBytes(pack.bytes)] : []),
          ].join(' · ');
          return (
            <div
              key={packKey}
              className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 transition-colors ${
                isActive
                  ? 'bg-[var(--plip-accent-soft-solid)]'
                  : 'bg-[var(--plip-ctrl-fill)]/75'
              }`}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={`size-[5px] shrink-0 rounded-full ${statusDotClass(
                      isActive && (wholeBookRunning || desktopQueueActive || hasLiveDesktopProgress)
                        ? 'generating'
                        : 'saved',
                    )}`}
                    aria-hidden="true"
                  />
                  <span className="truncate text-[12px] font-semibold text-[var(--plip-ink)]">
                    {primaryTitle}
                  </span>
                </div>
                <p className="truncate text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                  {detailLine}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {isActive ? (
                  <Badge tone="accent" size="sm" className="h-6 px-2.5">
                    {translate('当前使用')}
                  </Badge>
                ) : (
                  <button
                    type="button"
                    disabled={wholeBookRunning || deletingPackKey !== null}
                    onClick={() => {
                      triggerHaptic('selection');
                      onSelectPack(pack.packId);
                    }}
                    data-variant="secondary"
                    data-size="xs"
                    className={actionButton}
                  >
                    {translate('切换')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={deletingPackKey !== null || (wholeBookRunning && isActive)}
                  aria-label={translate('删除数据包')}
                  title={translate('删除数据包')}
                  onClick={() => onDeletePack(pack)}
                  className="plip-nav-hit relative inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-danger)] disabled:opacity-40"
                >
                  <Trash2 className={`size-3.5 ${isDeleting ? 'opacity-50' : ''}`} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {showNewPackButton && (
        <button
          type="button"
          disabled={newPackDisabled}
          onClick={onTranslateBookWithNewPack}
          data-variant="secondary"
          data-size="sm"
          className={`${actionButton} w-full`}
        >
          {translate('生成新包')}
        </button>
      )}
    </div>
  );
}

export function TranslationExportSection({
  bookId,
  bookTitle,
  language,
  activePackId,
  activePackStorageId,
  ready,
  packStatsCount,
  hasChapterTranslation,
  wholeBookCompleted,
  wholeBookPhase,
  getChapterParagraphs,
  onToast,
}: {
  bookId: string;
  bookTitle?: string;
  language: TranslationLanguage;
  activePackId: string;
  activePackStorageId?: string;
  ready: boolean;
  packStatsCount: number;
  hasChapterTranslation: boolean;
  wholeBookCompleted?: number;
  wholeBookPhase?: string;
  getChapterParagraphs: (chapterIndex: number) => Record<number, string> | undefined;
  onToast?: (message: string) => void;
}) {
  const [exportOpen, setExportOpen] = useState(false);
  const [exportMode, setExportMode] = useState<TranslatedBookExportMode>('translated');
  const [exportTitle, setExportTitle] = useState('');
  const [exportTitleCustomized, setExportTitleCustomized] = useState(false);
  const [exportCoverage, setExportCoverage] = useState<TranslatedBookCoverage | null>(null);
  const [exportCoverageLoading, setExportCoverageLoading] = useState(false);
  const [exportBusy, setExportBusy] = useState<'bookshelf' | 'epub' | null>(null);
  const [exportError, setExportError] = useState('');

  useEffect(() => {
    setExportTitleCustomized(false);
    setExportError('');
  }, [bookId]);

  useEffect(() => {
    if (!exportTitleCustomized) {
      setExportTitle(defaultTranslatedBookTitle(bookTitle ?? '', language, exportMode));
    }
  }, [bookTitle, exportMode, exportTitleCustomized, language]);

  useEffect(() => {
    if (!exportOpen) return;
    let active = true;
    const refreshCoverage = () => {
      setExportCoverageLoading(true);
      void inspectBookTranslationCoverage({
        bookId,
        targetLanguage: language,
        packId: activePackStorageId,
        getLiveChapterParagraphs: getChapterParagraphs,
      })
        .then((stats) => {
          if (active) setExportCoverage(stats);
        })
        .catch(() => {
          if (active) setExportCoverage(null);
        })
        .finally(() => {
          if (active) setExportCoverageLoading(false);
        });
    };
    refreshCoverage();
    window.addEventListener('plip:library-synced', refreshCoverage);
    return () => {
      active = false;
      window.removeEventListener('plip:library-synced', refreshCoverage);
    };
  }, [activePackId, activePackStorageId, bookId, exportOpen, getChapterParagraphs, hasChapterTranslation, language, packStatsCount, wholeBookCompleted, wholeBookPhase]);

  const handleExportToBookshelf = async () => {
    if (exportBusy) return;
    setExportBusy('bookshelf');
    setExportError('');
    try {
      await saveTranslatedBookToBookshelf({
        bookId,
        targetLanguage: language,
        packId: activePackStorageId,
        mode: exportMode,
        title: exportTitle.trim() || undefined,
        getLiveChapterParagraphs: getChapterParagraphs,
      });
      onToast?.(translate('已保存到书架'));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setExportError(
        code === 'NO_TRANSLATIONS_TO_EXPORT'
          ? translate('当前语言尚无已保存译文，请先翻译至少一段内容。')
          : translate('导出译本失败，请稍后重试。'),
      );
    } finally {
      setExportBusy(null);
    }
  };

  const handleExportAsEpub = async () => {
    if (exportBusy) return;
    setExportBusy('epub');
    setExportError('');
    try {
      const result = await exportTranslatedBookAsEpubFile({
        bookId,
        targetLanguage: language,
        packId: activePackStorageId,
        mode: exportMode,
        title: exportTitle.trim() || undefined,
        getLiveChapterParagraphs: getChapterParagraphs,
      });
      if (result.outcome === 'saved') {
        onToast?.(translate('已导出 EPUB 译本'));
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setExportError(
        code === 'NO_TRANSLATIONS_TO_EXPORT'
          ? translate('当前语言尚无已保存译文，请先翻译至少一段内容。')
          : translate('导出译本失败，请稍后重试。'),
      );
    } finally {
      setExportBusy(null);
    }
  };

  return (
    <section aria-label={translate('导出译本新书')} className="py-1">
      <button
        type="button"
        aria-expanded={exportOpen}
        aria-controls="plip-translation-export-panel"
        onClick={() => {
          triggerHaptic('selection');
          setExportOpen((open) => !open);
        }}
        className="plip-collapse-trigger min-h-8.5 py-1"
      >
        <span className={READER_CONTROL_TITLE}>
          <Download className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
          <span className="[overflow-wrap:anywhere]">{translate('导出译本新书')}</span>
          {exportCoverage && exportCoverage.percent > 0 && (
            <span className="shrink-0 text-[12px] font-normal tabular-nums text-[var(--plip-ink-muted)]">
              {exportCoverage.percent}%
            </span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-[var(--plip-ink-muted)]">
          <span>{translate(exportOpen ? '收起' : '展开')}</span>
          <span className="plip-collapse-chev" aria-hidden="true">
            <ChevronDown className="size-3.5" />
          </span>
        </span>
      </button>
      <div
        id="plip-translation-export-panel"
        data-open={exportOpen ? 'true' : undefined}
        inert={!exportOpen || undefined}
        className="plip-collapse-body"
      >
        <div className="plip-collapse-inner">
          <div className="space-y-3 pt-2.5 pb-1">
            <div className={CONTROL_GRID_CLASS}>
              <span className={CONTROL_LABEL_CLASS}>{translate('内容模式')}</span>
              <div
                role="group"
                aria-label={translate('内容模式')}
                className={`${SEGMENTED_TRACK_CLASS} min-w-[186px] grid-cols-2`}
              >
                <button
                  type="button"
                  disabled={exportBusy !== null}
                  aria-pressed={exportMode === 'translated'}
                  onClick={() => { triggerHaptic('selection'); setExportMode('translated'); }}
                  className={`${SEGMENTED_BUTTON_BASE_CLASS} ${
                    exportMode === 'translated'
                      ? SEGMENTED_BUTTON_ACTIVE_CLASS
                      : SEGMENTED_BUTTON_INACTIVE_CLASS
                  }`}
                >
                  <span className="truncate">{translate('仅译文')}</span>
                </button>
                <button
                  type="button"
                  disabled={exportBusy !== null}
                  aria-pressed={exportMode === 'bilingual'}
                  onClick={() => { triggerHaptic('selection'); setExportMode('bilingual'); }}
                  className={`${SEGMENTED_BUTTON_BASE_CLASS} ${
                    exportMode === 'bilingual'
                      ? SEGMENTED_BUTTON_ACTIVE_CLASS
                      : SEGMENTED_BUTTON_INACTIVE_CLASS
                  }`}
                >
                  <span className="truncate">{translate('双语对照')}</span>
                </button>
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="plip-export-book-title" className="block text-[12.5px] font-medium text-[var(--plip-ink)]">
                {translate('新书书名')}
              </label>
              <input
                id="plip-export-book-title"
                type="text"
                value={exportTitle}
                disabled={exportBusy !== null}
                onChange={(event) => {
                  setExportTitleCustomized(true);
                  setExportTitle(event.target.value);
                }}
                placeholder={defaultTranslatedBookTitle(bookTitle ?? '', language, exportMode)}
                className="h-9 w-full rounded-[10px] bg-[var(--plip-field-bg)] px-3 text-[13px] text-[var(--plip-ink)] shadow-[var(--plip-field-shadow)] outline-none transition hover:bg-[var(--plip-field-hover-bg)] hover:shadow-[var(--plip-field-hover-shadow)] focus:bg-[var(--plip-field-elevated-focus-bg)] focus:shadow-[var(--plip-field-focus-shadow)] placeholder:text-[var(--plip-ink-muted)]"
              />
            </div>
            <p className="text-[12px] leading-relaxed text-[var(--plip-ink-muted)]">
              {exportCoverageLoading && !exportCoverage
                ? translate('正在统计已译内容…')
                : !exportCoverage || exportCoverage.translatedParagraphs === 0
                  ? translate('当前语言尚无已保存译文，请先翻译至少一段内容。')
                  : exportCoverage.percent >= 100
                    ? translate('全书 {total} 章译文已就绪，可直接导出。', {
                      total: formatNumber(exportCoverage.totalChapters),
                    })
                    : translate('已译 {translated}/{total} 章（{percent}% 段落），未翻译段落将保留原文。', {
                      translated: formatNumber(exportCoverage.translatedChapters),
                      total: formatNumber(exportCoverage.totalChapters),
                      percent: formatNumber(exportCoverage.percent),
                    })}
            </p>
            {exportError && (
              <p role="alert" className="text-[12px] text-[var(--plip-danger)]">{exportError}</p>
            )}
            <div className="grid grid-cols-2 gap-2 pt-0.5">
              <button
                type="button"
                disabled={
                  exportBusy !== null
                  || !ready
                  || !exportCoverage
                  || exportCoverage.translatedParagraphs === 0
                }
                onClick={() => void handleExportToBookshelf()}
                data-variant="soft"
                data-size="md"
                className={`${actionButton} w-full`}
              >
                {exportBusy === 'bookshelf' ? translate('导出中…') : translate('保存为书架新书')}
              </button>
              <button
                type="button"
                disabled={
                  exportBusy !== null
                  || !ready
                  || !exportCoverage
                  || exportCoverage.translatedParagraphs === 0
                }
                onClick={() => void handleExportAsEpub()}
                data-variant="secondary"
                data-size="md"
                className={`${actionButton} w-full`}
              >
                {exportBusy === 'epub' ? translate('导出中…') : translate('导出 EPUB')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export function TranslationGlossarySection({
  glossary,
  extractingGlossary,
  ready,
  onExtractGlossary,
  onUpdateGlossary,
}: {
  glossary: readonly TranslationGlossaryEntry[];
  extractingGlossary: boolean;
  ready: boolean;
  onExtractGlossary: () => Promise<unknown>;
  onUpdateGlossary: (next: TranslationGlossaryEntry[]) => void;
}) {
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const [newTermSource, setNewTermSource] = useState('');
  const [newTermTarget, setNewTermTarget] = useState('');
  const [glossaryError, setGlossaryError] = useState('');

  return (
    <section aria-label={translate('本书术语表')} className="py-1">
      <button
        type="button"
        aria-expanded={glossaryOpen}
        aria-controls="plip-translation-glossary-panel"
        onClick={() => {
          triggerHaptic('selection');
          setGlossaryOpen((open) => !open);
        }}
        className="plip-collapse-trigger min-h-8.5 py-1"
      >
        <span className={READER_CONTROL_TITLE}>
          <Sparkles className="-ml-[2px] size-[15px] shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
          <span className="[overflow-wrap:anywhere]">{translate('本书术语表')}</span>
          {glossary.length > 0 && (
            <span className="shrink-0 text-[12px] font-normal tabular-nums text-[var(--plip-ink-muted)]">
              ({glossary.length})
            </span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-[var(--plip-ink-muted)]">
          <span>{translate(glossaryOpen ? '收起' : '展开')}</span>
          <span className="plip-collapse-chev" aria-hidden="true">
            <ChevronDown className="size-3.5" />
          </span>
        </span>
      </button>
      <div
        id="plip-translation-glossary-panel"
        data-open={glossaryOpen ? 'true' : undefined}
        inert={!glossaryOpen || undefined}
        className="plip-collapse-body"
      >
        <div className="plip-collapse-inner">
          <div className="space-y-3 pt-2.5 pb-1">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[12px] leading-relaxed text-[var(--plip-ink-muted)]">
                {translate('固定专有名词与人名译法，整本翻译保持前后一致。')}
              </p>
              <button
                type="button"
                disabled={extractingGlossary || !ready}
                onClick={() => {
                  setGlossaryError('');
                  void onExtractGlossary().catch(() => {
                    setGlossaryError(translate('提取术语失败，请检查在线服务连接。'));
                  });
                }}
                data-variant="soft"
                data-size="sm"
                className={`${actionButton} shrink-0`}
              >
                {extractingGlossary ? translate('提取中…') : translate('自动提取')}
              </button>
            </div>
            {glossaryError && (
              <p role="alert" className="text-[12px] text-[var(--plip-danger)]">{glossaryError}</p>
            )}
            {glossary.length > 0 && (
              <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
                {glossary.map((item) => (
                  <Badge
                    key={item.source}
                    tone="neutral"
                    size="sm"
                    className="max-w-full gap-1 pr-1 text-[var(--plip-ink)]"
                  >
                    <span className="font-medium [overflow-wrap:anywhere]">{item.source}</span>
                    <span className="text-[var(--plip-ink-muted)]">→</span>
                    <span className="text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">{item.target}</span>
                    <button
                      type="button"
                      aria-label={translate('移除')}
                      onClick={() => onUpdateGlossary(glossary.filter((g) => g.source !== item.source))}
                      className="relative plip-nav-hit inline-flex size-4.5 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                    >
                      <X className="size-3" />
                    </button>
                  </Badge>
                ))}
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!newTermSource.trim() || !newTermTarget.trim()) return;
                onUpdateGlossary([...glossary, { source: newTermSource, target: newTermTarget }]);
                setNewTermSource('');
                setNewTermTarget('');
              }}
              className="flex items-center gap-1.5"
            >
              <input
                type="text"
                value={newTermSource}
                onChange={(e) => setNewTermSource(e.target.value)}
                placeholder={translate('原文词条')}
                className="h-8 min-w-0 flex-1 rounded-[9px] bg-[var(--plip-field-bg)] px-2.5 text-[12.5px] text-[var(--plip-ink)] shadow-[var(--plip-field-shadow)] outline-none transition hover:bg-[var(--plip-field-hover-bg)] hover:shadow-[var(--plip-field-hover-shadow)] focus:bg-[var(--plip-field-elevated-focus-bg)] focus:shadow-[var(--plip-field-focus-shadow)] placeholder:text-[var(--plip-ink-muted)]"
              />
              <input
                type="text"
                value={newTermTarget}
                onChange={(e) => setNewTermTarget(e.target.value)}
                placeholder={translate('固定译法')}
                className="h-8 min-w-0 flex-1 rounded-[9px] bg-[var(--plip-field-bg)] px-2.5 text-[12.5px] text-[var(--plip-ink)] shadow-[var(--plip-field-shadow)] outline-none transition hover:bg-[var(--plip-field-hover-bg)] hover:shadow-[var(--plip-field-hover-shadow)] focus:bg-[var(--plip-field-elevated-focus-bg)] focus:shadow-[var(--plip-field-focus-shadow)] placeholder:text-[var(--plip-ink-muted)]"
              />
              <button
                type="submit"
                disabled={!newTermSource.trim() || !newTermTarget.trim()}
                aria-label={translate('添加')}
                className="plip-nav-hit relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)] disabled:opacity-40"
              >
                <Plus className="size-3.5" />
              </button>
            </form>
          </div>
        </div>
      </div>
    </section>
  );
}
