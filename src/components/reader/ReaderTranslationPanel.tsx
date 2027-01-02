import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import { isEphemeralBookId } from '../../lib/books/ephemeralBook';
import {
  buildTranslationPackId,
  DEFAULT_TRANSLATION_PACK_ID,
  isBaihuaTranslationLanguage,
  type TranslationEngine,
  type TranslationLanguage,
} from '../../lib/ai/bookTranslation';
import {
  CHAPTER_TRANSLATION_UPDATED_EVENT,
  wholeBookTranslationManager,
  type ChapterTranslationUpdate,
} from '../../lib/ai/wholeBookTranslationManager';
import {
  deleteBookTranslationPack,
  getBookTranslationPackStats,
  type BookTranslationPackStat,
} from '../../lib/storage/db';
import {
  describeTranslationParams,
  formatResourceBytes,
  formatResourceLanguage,
} from '../../lib/media/resourceMeta';
import type { useBookStudyAnnotations } from '../../hooks/useBookStudyAnnotations';
import type { useBookTranslation } from '../../hooks/useBookTranslation';
import { cancelLocalMt } from '../../lib/native/tauriBridge';
import { isHandheldDevice } from '../../lib/mobilePerf';
import {
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  desktopTextResultIsLocal,
  enqueueDesktopBookTranslationJob,
  listDesktopComputeJobsForBook,
  loadDesktopComputeJobs,
  useCloudDriveConnected,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import { useHasOnlineDesktop, useLiveJobProgress } from '../../lib/media/deviceEventBus';
import {
  DEFAULT_TRANSLATION_TEXT_COLOR,
  TRANSLATION_TEXT_COLOR_OPTIONS,
  type ReaderTheme,
  type TranslationTextColor,
} from '../../types/book';
import { jobProgressRatio } from '../profile/DesktopJobRow';
import { ReaderControlDrawer } from './ReaderControlDrawer';
import { SelectMenu } from '../common/SelectMenu';
import { Switch } from '../common/Switch';
import { triggerHaptic } from '../../lib/native/haptics';
import { RefreshCw, Sparkles } from '../icons/IconfontIcons';
import {
  actionButton,
  CONTROL_GRID_CLASS,
  CONTROL_LABEL_CLASS,
  languageOptions,
  problems,
  SEGMENTED_BUTTON_ACTIVE_CLASS,
  SEGMENTED_BUTTON_BASE_CLASS,
  SEGMENTED_BUTTON_CORE_CLASS,
  SEGMENTED_BUTTON_DISABLED_CLASS,
  SEGMENTED_BUTTON_INACTIVE_CLASS,
  SEGMENTED_FLEX_TRACK_CLASS,
  SEGMENTED_TRACK_CLASS,
  statusDotClass,
  SWITCH_ROW_CLASS,
  type WholeBookTranslationPanelState,
} from './readerTranslationStyles';
import { ReaderStudyTabContent } from './ReaderStudyTabContent';
import {
  TranslationExportSection,
  TranslationGlossarySection,
  TranslationPacksSection,
} from './ReaderTranslationSecondaryTools';
import { ReaderWholeBookFooter } from './ReaderWholeBookFooter';

type PanelTab = 'translation' | 'study';

export function ReaderTranslationPanel({
  bookId, bookTitle, totalChapters,
  translation, study, narrationLanguage, canListenToTranslation, onListen, onClose, onToast,
  wholeBook, onTranslateBook, onStopBookTranslation, onCancelBookTranslation,
  translationColor = DEFAULT_TRANSLATION_TEXT_COLOR, readerTheme = 'light', onChangeTranslationColor,
}: {
  bookId?: string;
  bookTitle?: string;
  totalChapters?: number;
  translation: ReturnType<typeof useBookTranslation>;
  study?: ReturnType<typeof useBookStudyAnnotations>;
  narrationLanguage?: TranslationLanguage | null;
  canListenToTranslation: boolean;
  onListen?: (language: TranslationLanguage | null) => void;
  onClose: () => void;
  onToast?: (message: string) => void;
  wholeBook?: WholeBookTranslationPanelState;
  onTranslateBook?: () => void;
  onStopBookTranslation?: () => void;
  onCancelBookTranslation?: () => void;
  translationColor?: TranslationTextColor;
  readerTheme?: ReaderTheme;
  onChangeTranslationColor?: (color: TranslationTextColor) => void;
}) {
  useLocale();
  const [activeTab, setActiveTab] = useState<PanelTab>('translation');
  const [bodyScrolled, setBodyScrolled] = useState(false);
  useEffect(() => {
    setBodyScrolled(false);
  }, [activeTab]);
  const {
    ready, language, engine, desktopEngine, autoTranslate, showSavedTranslations, usingDesktopLive, running, runningPhase, problem, wholeBookProblem,
    localMtStatus, localMtProgress, localMtError, glossary, extractingGlossary, aiConfigured,
  } = translation;
  const hunyuanUnavailable = engine === 'hy_mt' && localMtStatus?.supported === false;
  const aiMissing = engine === 'llm' && !aiConfigured;
  const hyMtLoading = engine === 'hy_mt' && localMtStatus === null;
  const hyMtNotReady = engine === 'hy_mt' && localMtStatus?.supported === true && localMtStatus.ready !== true;
  const baihuaUnsupportedByLocal = engine === 'local' && isBaihuaTranslationLanguage(language);
  const engineBlocked = aiMissing || hunyuanUnavailable || hyMtLoading || hyMtNotReady || baihuaUnsupportedByLocal;
  const canSuggestBaihua = language === 'zh-CN' || language === 'zh-TW';
  const suggestedBaihuaLanguage: TranslationLanguage = language === 'zh-TW' ? 'zh-TW-baihua' : 'zh-CN-baihua';
  const isMobileDevice = isHandheldDevice();
  const cloudConnected = useCloudDriveConnected();
  const canDelegateToDesktop = Boolean(cloudConnected && bookId && !canRunDesktopComputeJobs());
  const hasOnlineDesktop = useHasOnlineDesktop();
  const activePackId = translation.activePackId || DEFAULT_TRANSLATION_PACK_ID;
  const activePackStorageId = activePackId === DEFAULT_TRANSLATION_PACK_ID ? undefined : activePackId;
  const [desktopJob, setDesktopJob] = useState<DesktopComputeJob | null>(null);
  const [otherActiveDesktopJob, setOtherActiveDesktopJob] = useState<DesktopComputeJob | null>(null);
  const [packStats, setPackStats] = useState<BookTranslationPackStat[]>([]);
  const [deletingPackKey, setDeletingPackKey] = useState<string | null>(null);
  const [selectedDesktopEngine, setSelectedDesktopEngine] = useState<TranslationEngine>(() =>
    isBaihuaTranslationLanguage(language) && desktopEngine === 'local' ? 'llm' : desktopEngine,
  );
  const pendingShowSavedPackRef = useRef<string | null>(null);
  const [desktopResultLocal, setDesktopResultLocal] = useState(false);
  const [desktopBusyAction, setDesktopBusyAction] = useState<'default' | 'new_pack' | null>(null);
  const desktopBusy = desktopBusyAction !== null;
  const ephemeralBook = isEphemeralBookId(bookId);

  useEffect(() => {
    setSelectedDesktopEngine(desktopEngine);
  }, [desktopEngine]);

  useEffect(() => {
    if (isBaihuaTranslationLanguage(language) && selectedDesktopEngine === 'local') {
      setSelectedDesktopEngine('llm');
    }
  }, [language, selectedDesktopEngine]);

  useEffect(() => {
    if (pendingShowSavedPackRef.current && pendingShowSavedPackRef.current === activePackId) {
      pendingShowSavedPackRef.current = null;
      if (!autoTranslate && showSavedTranslations !== true) {
        translation.setShowSavedTranslations(true);
      }
    }
  }, [activePackId, autoTranslate, showSavedTranslations, translation]);

  const savedLanguageStats = useMemo(() => {
    const byLang = new Map<
      TranslationLanguage,
      { language: TranslationLanguage; chapters: number; bytes: number; packCount: number }
    >();
    for (const stat of packStats) {
      const prev = byLang.get(stat.language);
      if (prev) {
        prev.chapters = Math.max(prev.chapters, stat.chapters);
        prev.bytes += stat.bytes;
        prev.packCount += 1;
      } else {
        byLang.set(stat.language, {
          language: stat.language,
          chapters: stat.chapters,
          bytes: stat.bytes,
          packCount: 1,
        });
      }
    }
    return Array.from(byLang.values()).sort(
      (a, b) => b.bytes - a.bytes || b.chapters - a.chapters || a.language.localeCompare(b.language),
    );
  }, [packStats]);

  const currentLanguagePacks = useMemo(
    () => packStats.filter((s) => s.language === language),
    [packStats, language],
  );

  const activePackStat = useMemo(
    () => currentLanguagePacks.find((s) => s.packId === activePackId) ?? null,
    [currentLanguagePacks, activePackId],
  );

  useEffect(() => {
    if (!bookId || ephemeralBook) {
      setPackStats([]);
      return;
    }
    let active = true;
    const refreshStats = () => {
      void getBookTranslationPackStats(bookId)
        .then((stats) => {
          if (active) setPackStats(stats);
        })
        .catch(() => {});
    };
    refreshStats();
    const onChapterUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<ChapterTranslationUpdate>)?.detail;
      if (detail?.bookId === bookId) refreshStats();
    };
    window.addEventListener('plip:library-synced', refreshStats);
    window.addEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, onChapterUpdated);
    return () => {
      active = false;
      window.removeEventListener('plip:library-synced', refreshStats);
      window.removeEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, onChapterUpdated);
    };
  }, [bookId, ephemeralBook, wholeBook?.completed, wholeBook?.phase, desktopJob?.completedChapters, desktopJob?.status]);

  const handleDeletePack = async (pack: BookTranslationPackStat) => {
    if (!bookId || ephemeralBook || deletingPackKey) return;
    const key = `${pack.language}:${pack.packId}`;
    setDeletingPackKey(key);
    try {
      await deleteBookTranslationPack(bookId, pack.language, pack.packId);
      if (pack.language === language && pack.packId === activePackId) {
        translation.setActivePackId(DEFAULT_TRANSLATION_PACK_ID);
      }
      const nextStats = await getBookTranslationPackStats(bookId).catch(() => null);
      if (nextStats) setPackStats(nextStats);
    } finally {
      setDeletingPackKey(null);
    }
  };

  useEffect(() => {
    if (!cloudConnected || !bookId) {
      setDesktopJob(null);
      setOtherActiveDesktopJob(null);
      return;
    }
    let active = true;
    const refresh = () => {
      void loadDesktopComputeJobs()
        .then((store) => {
          if (!active) return;
          const jobs = listDesktopComputeJobsForBook(store, bookId, 'book_translation');
          // Match strictly by selected target language and active pack so switching
          // languages or packs always targets the matching translation pack.
          const exact = jobs.find(
            (job) =>
              job.targetLanguage === language
              && (job.translationPackId || DEFAULT_TRANSLATION_PACK_ID) === activePackId,
          ) ?? null;
          const otherActive = jobs.find(
            (job) =>
              (job.targetLanguage !== language
                || (job.translationPackId || DEFAULT_TRANSLATION_PACK_ID) !== activePackId)
              && (job.status === 'pending' || job.status === 'running'),
          ) ?? null;
          setDesktopJob(exact);
          setOtherActiveDesktopJob(otherActive);
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    window.addEventListener('plip:library-synced', refresh);
    return () => {
      active = false;
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
      window.removeEventListener('plip:library-synced', refresh);
    };
  }, [activePackId, bookId, cloudConnected, language]);

  useEffect(() => {
    if (!desktopJob || desktopJob.status !== 'done') {
      setDesktopResultLocal(false);
      return;
    }
    let active = true;
    void desktopTextResultIsLocal(desktopJob)
      .then((readyState) => { if (active) setDesktopResultLocal(readyState); })
      .catch(() => { if (active) setDesktopResultLocal(false); });
    return () => { active = false; };
  }, [desktopJob]);

  const rawLiveDesktopProgress = useLiveJobProgress(desktopJob?.id);
  const liveDesktopProgress =
    desktopJob && (desktopJob.status === 'pending' || desktopJob.status === 'running')
      ? rawLiveDesktopProgress
      : undefined;
  const dispatchDesktopTranslation = async (createNewPack = false) => {
    if (!cloudConnected || !bookId || desktopBusy) return;
    const targetEngine: TranslationEngine =
      isBaihuaTranslationLanguage(language) && selectedDesktopEngine === 'local'
        ? 'llm'
        : selectedDesktopEngine;
    setDesktopBusyAction(createNewPack ? 'new_pack' : 'default');
    try {
      let packId = activePackId;
      if (createNewPack) {
        const candidate = buildTranslationPackId({ language, engine: targetEngine });
        packId = currentLanguagePacks.some((p) => p.packId === candidate)
          ? `${candidate}_${Date.now().toString(36).slice(-4)}`.slice(0, 64)
          : candidate;
      }
      if (packId !== activePackId) {
        if (!autoTranslate && showSavedTranslations !== true) {
          pendingShowSavedPackRef.current = packId;
        }
        translation.setActivePackId(packId);
      } else if (!autoTranslate && showSavedTranslations !== true) {
        translation.setShowSavedTranslations(true);
      }
      const job = await enqueueDesktopBookTranslationJob({
        bookId,
        bookTitle: bookTitle || '',
        targetLanguage: language,
        translationEngine: targetEngine,
        translationGlossaryCount: glossary.length,
        translationPackId: packId === DEFAULT_TRANSLATION_PACK_ID ? undefined : packId,
        totalChapters,
      });
      setDesktopJob(job);
    } finally {
      setDesktopBusyAction(null);
    }
  };
  const unloadLocalMtAfterDesktopHalt = (haltedJobId: string) => {
    if (canDelegateToDesktop || wholeBookTranslationManager.getActiveJobsSnapshot().length > 0) return;
    void loadDesktopComputeJobs()
      .then((store) => {
        const otherRunning = store.jobs.some(
          (item) => item.kind === 'book_translation' && item.status === 'running' && item.id !== haltedJobId,
        );
        if (!otherRunning && wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
          void cancelLocalMt({ unload: true });
        }
      })
      .catch(() => {});
  };
  const wholeBookRunning = wholeBook?.phase === 'running';
  // On the computer that runs the queue, the reader used to keep offering
  // "translate the whole book" while that job was already underway.
  const desktopQueueActive = !canDelegateToDesktop
    && (desktopJob?.status === 'pending' || desktopJob?.status === 'running');
  const desktopPaused = !canDelegateToDesktop && desktopJob?.status === 'paused';
  const desktopQueuePercent = desktopJob && (desktopQueueActive || desktopPaused)
    ? jobProgressRatio(desktopJob, liveDesktopProgress)
    : 0;
  const desktopDelegatePercent = Math.max(
    5,
    Math.round(
      (liveDesktopProgress
        ? liveDesktopProgress.progress
        : desktopJob?.totalChapters
          ? (desktopJob.completedChapters ?? 0) / desktopJob.totalChapters
          : 0.1) * 100,
    ),
  );
  const translationSettingsDisabled = !ready || wholeBookRunning;

  const getEngineStatus = (target: TranslationEngine): 'generating' | 'saved' | null => {
    const activeJobEngine = desktopJob?.translationEngine ?? (canDelegateToDesktop ? selectedDesktopEngine : engine);
    if (
      (wholeBookRunning && engine === target)
      || ((desktopQueueActive || desktopJob?.status === 'pending' || desktopJob?.status === 'running' || Boolean(liveDesktopProgress))
        && activeJobEngine === target)
    ) {
      return 'generating';
    }
    if (currentLanguagePacks.some((p) => p.meta?.engine === target)) {
      return 'saved';
    }
    return null;
  };

  const engineChoices: Array<{ id: TranslationEngine; label: string }> = [
    { id: 'llm', label: translate('在线 AI') },
    ...((canDelegateToDesktop || (!isMobileDevice && localMtStatus?.supported))
      ? [{ id: 'hy_mt' as const, label: translate('离线高精度') }]
      : []),
    ...((canDelegateToDesktop || !isMobileDevice)
      ? [{ id: 'local' as const, label: translate('本地离线') }]
      : []),
  ];
  const activeEngineChoice: TranslationEngine = canDelegateToDesktop ? selectedDesktopEngine : engine;

  const wholeBookMetaLine = (() => {
    const tags = describeTranslationParams({
      language,
      engine: canDelegateToDesktop
        ? (desktopJob?.translationEngine ?? selectedDesktopEngine)
        : (wholeBook ? engine : (desktopJob?.translationEngine ?? engine)),
      model: wholeBook?.modelName ?? desktopJob?.translationModel,
      glossaryCount: wholeBook?.glossaryCount ?? desktopJob?.translationGlossaryCount ?? glossary.length,
    });
    const bytes = Math.max(
      wholeBook?.totalBytes ?? 0,
      liveDesktopProgress?.totalBytes ?? 0,
      desktopJob?.totalBytes ?? 0,
      activePackStat?.bytes ?? 0,
    );
    return [...tags, ...(bytes > 0 ? [formatResourceBytes(bytes)] : [])].join(' · ');
  })();

  const localFooterCaption = aiMissing
    ? translate(isMobileDevice
      ? '还没有连接 AI 服务。请先在设置里连接。'
      : '还没有连接 AI 服务。请先在设置里连接，或换成本地离线翻译。')
    : baihuaUnsupportedByLocal
      ? translate('白话文翻译需使用「在线 AI」或「离线高精度」引擎。')
      : hunyuanUnavailable
        ? translate('当前设备暂不支持高精度离线翻译，可切换到「本地离线」。')
        : hyMtNotReady
          ? translate(problems.hy_mt_not_ready)
          : usingDesktopLive
            ? translate('桌面端在线，边读边译将优先使用桌面端资源')
            : wholeBookMetaLine
              ? wholeBookMetaLine
              : translate(engine === 'llm'
                ? '待翻译的原文会发送到你当前使用的 AI 服务，译文会保存在本机。'
                : '逐章翻译，已翻译的段落会保存在本机。');

  const canRetranslateChapter = Boolean(
    autoTranslate && !running && !wholeBookRunning && !problem && translation.hasChapterTranslation,
  );
  const showHyMtInstall = Boolean(!isMobileDevice && engine === 'hy_mt' && localMtStatus?.supported && !localMtStatus.ready);
  const showLiveProblem = Boolean(
    autoTranslate && problem && !(problem === 'hy_mt_not_ready' && engine === 'hy_mt' && !localMtStatus?.ready),
  );
  const showWholeBookFooter = Boolean(onTranslateBook);

  return (
    <ReaderControlDrawer
      title={translate(study ? '翻译与精读' : '阅读翻译')}
      width="sm:max-w-[380px]"
      onClose={onClose}
    >
      {study && (
        <div className="shrink-0 bg-[var(--plip-surface)] px-5 pt-2.5 pb-2.5">
          <div
            role="tablist"
            aria-label={translate('翻译与精读')}
            className="relative grid w-full grid-cols-2"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 w-1/2 px-0.5 transition-transform duration-200 ease-out"
              style={{ transform: `translate3d(${activeTab === 'study' ? '100%' : '0%'}, 0, 0)` }}
            >
              <span className="block h-full w-full rounded-full bg-[var(--plip-card-bg)] shadow-[var(--plip-elev-card)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]" />
            </span>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'translation'}
              onClick={() => { triggerHaptic('selection'); setActiveTab('translation'); }}
              className={`plip-nav-hit relative z-[1] flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2 text-[12.5px] transition-colors ${
                activeTab === 'translation'
                  ? 'font-semibold text-[var(--plip-accent)]'
                  : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
              }`}
            >
              <span className="truncate">{translate('对照翻译')}</span>
              {translation.visible && (
                <span className="size-[5px] shrink-0 rounded-full bg-[var(--plip-accent)]" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'study'}
              onClick={() => { triggerHaptic('selection'); setActiveTab('study'); }}
              className={`plip-nav-hit relative z-[1] flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2 text-[12.5px] transition-colors ${
                activeTab === 'study'
                  ? 'font-semibold text-[var(--plip-accent)]'
                  : 'font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
              }`}
            >
              <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{translate('精读辅助')}</span>
              {study.anyActive && (
                <span className="size-[5px] shrink-0 rounded-full bg-[var(--plip-accent)]" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      )}

      {study && activeTab === 'study' ? (
        <ReaderStudyTabContent
          study={study}
          language={language}
          translationVisible={translation.visible}
          bodyScrolled={bodyScrolled}
          onBodyScrolledChange={(next) => setBodyScrolled((prev) => (prev === next ? prev : next))}
          onEnableTranslation={() => translation.setVisible(true)}
        />
      ) : (
        <>
          {/* Top fixed parameter grid (mirrors MiniPlayerVoicePopover top controls) */}
          <div className="shrink-0 bg-[var(--plip-surface)] px-5 pt-1 pb-2.5">
            <div className={CONTROL_GRID_CLASS}>
              {engineChoices.length > 1 && (
                <>
                  <span className={CONTROL_LABEL_CLASS}>{translate('翻译方式')}</span>
                  <div
                    role="group"
                    aria-label={translate('翻译方式')}
                    className={SEGMENTED_FLEX_TRACK_CLASS}
                  >
                    {engineChoices.map((item) => {
                      const active = activeEngineChoice === item.id;
                      const itemDisabled = canDelegateToDesktop
                        ? desktopBusy || !ready || (item.id === 'local' && isBaihuaTranslationLanguage(language))
                        : translationSettingsDisabled;
                      const dotStatus = getEngineStatus(item.id);
                      const statusTitle =
                        dotStatus === 'generating'
                          ? `${item.label} · ${translate('翻译中')}`
                          : dotStatus === 'saved'
                            ? `${item.label} · ${translate('已存译文')}`
                            : item.label;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={itemDisabled}
                          aria-pressed={active}
                          title={statusTitle}
                          onClick={() => {
                            triggerHaptic('selection');
                            if (canDelegateToDesktop) {
                              setSelectedDesktopEngine(item.id);
                            } else {
                              translation.changeEngine(item.id);
                            }
                          }}
                          className={`${SEGMENTED_BUTTON_BASE_CLASS} flex-auto ${
                            itemDisabled
                              ? SEGMENTED_BUTTON_DISABLED_CLASS
                              : active
                                ? SEGMENTED_BUTTON_ACTIVE_CLASS
                                : SEGMENTED_BUTTON_INACTIVE_CLASS
                          }`}
                        >
                          {dotStatus && (
                            <span
                              className={`size-[5px] shrink-0 rounded-full ${statusDotClass(dotStatus)}`}
                              aria-hidden="true"
                            />
                          )}
                          <span className="truncate">{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              <span className={CONTROL_LABEL_CLASS}>{translate('目标语言')}</span>
              <div className="flex min-w-0 justify-end">
                <SelectMenu<TranslationLanguage>
                  label={translate('目标语言')}
                  size="md"
                  value={language}
                  options={languageOptions}
                  disabled={translationSettingsDisabled}
                  onChange={translation.changeLanguage}
                  chevronDirection="right"
                  className="-mr-1.5 max-w-full !px-2 font-medium text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]"
                />
              </div>

              {savedLanguageStats.length > 0 && (
                <>
                  <span className={CONTROL_LABEL_CLASS}>{translate('已存译文')}</span>
                  <div
                    role="group"
                    aria-label={translate('已存译文')}
                    className={
                      savedLanguageStats.length === 1
                        ? 'inline-flex w-fit justify-self-end items-center gap-[2px] rounded-[calc(var(--plip-control-radius-sm)+2px)] bg-[var(--plip-ctrl-fill)] p-[2px] text-[length:var(--plip-control-font-sm)]'
                        : savedLanguageStats.length <= 3
                          ? `${SEGMENTED_TRACK_CLASS} ${savedLanguageStats.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`
                          : `${SEGMENTED_TRACK_CLASS} !flex overflow-x-auto plip-no-scrollbar`
                    }
                  >
                    {savedLanguageStats.map((stat) => {
                      const active = stat.language === language;
                      const langLabel = formatResourceLanguage(stat.language);
                      const isLangRunning =
                        (wholeBookRunning && stat.language === language)
                        || otherActiveDesktopJob?.targetLanguage === stat.language;
                      const detailTooltip = [
                        langLabel,
                        stat.packCount > 1
                          ? translate('{count} 份', { count: stat.packCount })
                          : translate('{count} 章', { count: stat.chapters }),
                        ...(stat.bytes > 0 ? [formatResourceBytes(stat.bytes)] : []),
                      ].join(' · ');
                      return (
                        <button
                          key={stat.language}
                          type="button"
                          disabled={translationSettingsDisabled}
                          aria-pressed={active}
                          title={detailTooltip}
                          onClick={() => {
                            triggerHaptic('selection');
                            translation.changeLanguage(stat.language);
                          }}
                          className={`${SEGMENTED_BUTTON_BASE_CLASS} ${
                            savedLanguageStats.length === 1 || savedLanguageStats.length > 3 ? 'shrink-0 px-2.5' : ''
                          } ${
                            translationSettingsDisabled
                              ? SEGMENTED_BUTTON_DISABLED_CLASS
                              : active
                                ? SEGMENTED_BUTTON_ACTIVE_CLASS
                                : SEGMENTED_BUTTON_INACTIVE_CLASS
                          }`}
                        >
                          <span
                            className={`size-[5px] shrink-0 rounded-full ${statusDotClass(isLangRunning ? 'generating' : 'saved')}`}
                            aria-hidden="true"
                          />
                          <span className="truncate">{langLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Scrollable middle controls, saved packs, and collapsible tools */}
          <div
            data-scrolled={bodyScrolled ? 'true' : undefined}
            style={{ '--plip-mask-bottom': '20px' } as CSSProperties}
            className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
          >
            <div
              onScroll={(event) => {
                const next = event.currentTarget.scrollTop > 4;
                setBodyScrolled((prev) => (prev === next ? prev : next));
              }}
              className={`min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain bg-[var(--plip-surface)] px-5 pt-2.5 ${
                showWholeBookFooter ? 'pb-5' : 'pb-[max(1.75rem,calc(var(--plip-safe-bottom)+0.75rem))] sm:pb-5'
              }`}
            >
              {showHyMtInstall && localMtStatus && (
                <div className="space-y-2 rounded-xl bg-[var(--plip-surface-muted)] p-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-medium text-[var(--plip-ink)]">{translate('离线高精度翻译')}</p>
                      <p className="text-[11px] text-[var(--plip-ink-soft)]">
                        {localMtProgress?.message || translate('首次需下载约 1.35 GB 的离线翻译内容，下载完成后即可离线翻译。')}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={localMtStatus.installing}
                      onClick={() => void translation.installLocalMtModel()}
                      data-variant="primary"
                      data-size="sm"
                      className={`${actionButton} shrink-0`}
                    >
                      {localMtStatus.installing ? translate('正在下载…') : translate('下载离线翻译')}
                    </button>
                  </div>
                  {localMtProgress && (
                    <div className="flex items-center gap-2">
                      <div
                        role="progressbar"
                        aria-label={translate('离线高精度翻译')}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(localMtProgress.progress * 100)}
                        className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]"
                      >
                        <div
                          className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                          style={{ width: `${Math.max(4, Math.round(localMtProgress.progress * 100))}%` }}
                        />
                      </div>
                      <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                        {Math.round(localMtProgress.progress * 100)}%
                      </span>
                    </div>
                  )}
                  {localMtError && (
                    <p role="alert" className="text-[11px] text-[var(--plip-danger)]">{localMtError}</p>
                  )}
                </div>
              )}

              {running && (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-1.5">
                  <p role="status" className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-[var(--plip-accent)]">
                    <RefreshCw aria-hidden="true" className="size-3 shrink-0 motion-safe:animate-spin" />
                    <span className="truncate">
                      {translate(
                        runningPhase === 'prefetch'
                          ? '正在预译后续段落…'
                          : usingDesktopLive
                            ? '正在通过桌面端实时翻译…'
                            : '正在翻译当前段落…',
                      )}
                    </span>
                  </p>
                  <button
                    type="button"
                    onClick={translation.stopTranslation}
                    data-variant="secondary"
                    data-size="xs"
                    className={`${actionButton} shrink-0`}
                  >
                    {translate('停止翻译')}
                  </button>
                </div>
              )}

              {showLiveProblem && problem && (
                <div className="space-y-2 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2">
                  <p role="alert" className="text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate(problem === 'ai_unconfigured' && isMobileDevice
                      ? '尚未连接在线服务。请先在设置中连接账号。'
                      : problem === 'unsupported' && isBaihuaTranslationLanguage(language)
                        ? '白话文翻译需使用「在线 AI」或「离线高精度」引擎。'
                        : problems[problem])}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {problem === 'same' && canSuggestBaihua && (
                      <button
                        type="button"
                        onClick={() => translation.changeLanguage(suggestedBaihuaLanguage)}
                        data-variant="soft"
                        data-size="sm"
                        className={actionButton}
                      >
                        {translate('改用白话文翻译')}
                      </button>
                    )}
                    {(problem === 'download' || problem === 'engine' || problem === 'ai_unconfigured') && (
                      <button
                        type="button"
                        onClick={translation.retry}
                        data-variant="soft"
                        data-size="sm"
                        className={actionButton}
                      >
                        {translate('重试')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Reading display & audio controls */}
              <div className="space-y-2">
                <label className={SWITCH_ROW_CLASS}>
                  <span className="min-w-0 truncate text-[13px] font-medium text-[var(--plip-ink)]">
                    {translate('边读边译')}
                  </span>
                  <Switch
                    checked={autoTranslate}
                    disabled={!ready}
                    onCheckedChange={(checked) => translation.setVisible(checked)}
                  />
                </label>

                {!autoTranslate && (showSavedTranslations !== undefined || translation.hasChapterTranslation) && (
                  <label className={SWITCH_ROW_CLASS}>
                    <span className="min-w-0 truncate text-[13px] font-medium text-[var(--plip-ink)]">
                      {translate('显示已存译文')}
                    </span>
                    <Switch
                      checked={showSavedTranslations === true}
                      onCheckedChange={(checked) => translation.setShowSavedTranslations(checked)}
                    />
                  </label>
                )}

                {(onChangeTranslationColor || onListen) && (
                  <div className={`${CONTROL_GRID_CLASS} pt-0.5`}>
                    {onChangeTranslationColor && (
                      <>
                        <span className={CONTROL_LABEL_CLASS}>{translate('译文颜色')}</span>
                        <div
                          role="group"
                          aria-label={translate('译文颜色')}
                          className={`${SEGMENTED_TRACK_CLASS} grid-cols-3`}
                        >
                          {TRANSLATION_TEXT_COLOR_OPTIONS.map((option) => {
                            const activeColor = TRANSLATION_TEXT_COLOR_OPTIONS.some(o => o.id === translationColor)
                              ? translationColor
                              : DEFAULT_TRANSLATION_TEXT_COLOR;
                            const selected = activeColor === option.id;
                            const swatchColor = readerTheme === 'dark' ? option.dark : option.light;
                            const label = translate(option.label);
                            return (
                              <button
                                key={option.id}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => {
                                  triggerHaptic('selection');
                                  onChangeTranslationColor(option.id);
                                }}
                                className={`${SEGMENTED_BUTTON_CORE_CLASS} px-1 ${
                                  selected
                                    ? SEGMENTED_BUTTON_ACTIVE_CLASS
                                    : SEGMENTED_BUTTON_INACTIVE_CLASS
                                }`}
                              >
                                <span
                                  aria-hidden="true"
                                  className="size-1.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: swatchColor }}
                                />
                                <span className="truncate">{label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </>
                    )}

                    {onListen && (
                      <>
                        <span className={CONTROL_LABEL_CLASS}>{translate('朗读内容')}</span>
                        <div
                          role="group"
                          aria-label={translate('朗读内容')}
                          className={`${SEGMENTED_TRACK_CLASS} grid-cols-2`}
                        >
                          <button
                            type="button"
                            aria-pressed={narrationLanguage == null}
                            onClick={() => {
                              triggerHaptic('selection');
                              onListen(null);
                            }}
                            className={`${SEGMENTED_BUTTON_BASE_CLASS} ${
                              narrationLanguage == null
                                ? SEGMENTED_BUTTON_ACTIVE_CLASS
                                : SEGMENTED_BUTTON_INACTIVE_CLASS
                            }`}
                          >
                            <span className="truncate">{translate('听原文')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={!canListenToTranslation}
                            aria-pressed={narrationLanguage === language}
                            onClick={() => {
                              triggerHaptic('selection');
                              onListen(language);
                            }}
                            className={`${SEGMENTED_BUTTON_BASE_CLASS} ${
                              !canListenToTranslation
                                ? SEGMENTED_BUTTON_DISABLED_CLASS
                                : narrationLanguage === language
                                  ? SEGMENTED_BUTTON_ACTIVE_CLASS
                                  : SEGMENTED_BUTTON_INACTIVE_CLASS
                            }`}
                          >
                            <span className="truncate">{translate('听译文')}</span>
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {canRetranslateChapter && currentLanguagePacks.length === 0 && (
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={translation.retranslateChapter}
                      data-variant="secondary"
                      data-size="sm"
                      className={`${actionButton} w-full`}
                    >
                      {translate('重新翻译本章')}
                    </button>
                  </div>
                )}
              </div>

              <TranslationPacksSection
                packs={currentLanguagePacks}
                activePackId={activePackId}
                deletingPackKey={deletingPackKey}
                canRetranslateChapter={canRetranslateChapter}
                wholeBookRunning={wholeBookRunning}
                desktopQueueActive={desktopQueueActive}
                hasLiveDesktopProgress={Boolean(liveDesktopProgress)}
                showNewPackButton={Boolean(
                  onTranslateBook
                  && !canDelegateToDesktop
                  && !wholeBookRunning
                  && !desktopQueueActive
                  && wholeBook?.phase !== 'completed',
                )}
                newPackDisabled={!ready || engineBlocked}
                onRetranslateChapter={translation.retranslateChapter}
                onSelectPack={translation.setActivePackId}
                onDeletePack={(pack) => void handleDeletePack(pack)}
                onTranslateBookWithNewPack={translation.translateBookWithNewPack}
              />

              {((bookId && !ephemeralBook && !bookId.startsWith('ext-web:')) || activeEngineChoice === 'llm') && (
                <div className="space-y-1 pt-1">
                  {bookId && !ephemeralBook && !bookId.startsWith('ext-web:') && (
                    <TranslationExportSection
                      bookId={bookId}
                      bookTitle={bookTitle}
                      language={language}
                      activePackId={activePackId}
                      activePackStorageId={activePackStorageId}
                      ready={ready}
                      packStatsCount={packStats.length}
                      hasChapterTranslation={translation.hasChapterTranslation}
                      wholeBookCompleted={wholeBook?.completed}
                      wholeBookPhase={wholeBook?.phase}
                      getChapterParagraphs={translation.getChapterParagraphs}
                      onToast={onToast}
                    />
                  )}
                  {activeEngineChoice === 'llm' && (
                    <TranslationGlossarySection
                      glossary={glossary}
                      extractingGlossary={extractingGlossary}
                      ready={ready}
                      onExtractGlossary={translation.extractGlossary}
                      onUpdateGlossary={translation.updateGlossary}
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          {showWholeBookFooter && onTranslateBook && (
            <ReaderWholeBookFooter
              language={language}
              ready={ready}
              ephemeralBook={ephemeralBook}
              engineBlocked={engineBlocked}
              canDelegateToDesktop={canDelegateToDesktop}
              hasOnlineDesktop={hasOnlineDesktop}
              desktopBusy={desktopBusy}
              desktopBusyAction={desktopBusyAction}
              desktopJob={desktopJob}
              otherActiveDesktopJob={otherActiveDesktopJob}
              liveDesktopProgress={liveDesktopProgress}
              desktopResultLocal={desktopResultLocal}
              hasChapterTranslation={translation.hasChapterTranslation}
              hasSavedPacks={currentLanguagePacks.length > 0}
              desktopDelegatePercent={desktopDelegatePercent}
              desktopQueueActive={desktopQueueActive}
              desktopPaused={desktopPaused}
              desktopQueuePercent={desktopQueuePercent}
              wholeBook={wholeBook}
              wholeBookRunning={wholeBookRunning}
              wholeBookProblem={wholeBookProblem}
              canSuggestBaihua={canSuggestBaihua}
              suggestedBaihuaLanguage={suggestedBaihuaLanguage}
              wholeBookMetaLine={wholeBookMetaLine}
              localFooterCaption={localFooterCaption}
              onDispatchDesktopTranslation={dispatchDesktopTranslation}
              onUnloadLocalMtAfterDesktopHalt={unloadLocalMtAfterDesktopHalt}
              onTranslateBook={onTranslateBook}
              onStopBookTranslation={onStopBookTranslation}
              onCancelBookTranslation={onCancelBookTranslation}
              onTranslateBookWithNewPack={translation.translateBookWithNewPack}
              onChangeLanguage={translation.changeLanguage}
            />
          )}
        </>
      )}
    </ReaderControlDrawer>
  );
}
