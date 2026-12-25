import { useEffect, useState } from 'react';
import { formatNumber, translate, useLocale } from '../../lib/i18n';
import { isEphemeralBookId } from '../../lib/books/ephemeralBook';
import { translationLanguages, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import type { useBookTranslation } from '../../hooks/useBookTranslation';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { isHandheldDevice } from '../../lib/mobilePerf';
import {
  cancelDesktopComputeJob,
  pauseDesktopComputeJob,
  retryDesktopComputeJob,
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
  TRANSLATION_TEXT_COLOR_OPTIONS,
  type ReaderTheme, type TranslationTextColor,
} from '../../types/book';
import { jobProgressRatio, jobStatusLabel, presentJobError } from '../profile/DesktopJobRow';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { SelectMenu } from '../common/SelectMenu';
import { BookOpen, ChevronDown, FileText, Headphones, Palette, Plus, RefreshCw, Sparkles, Type, X } from '../icons/IconfontIcons';

const languageOptions = (Object.keys(translationLanguages) as TranslationLanguage[]).map(value => ({
  value, label: translationLanguages[value], lang: value,
}));
const settingRow = 'flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1';
const settingLabel = 'plip-settings-module-title min-w-0 text-[13px] font-medium leading-5 text-[var(--plip-ink)] [overflow-wrap:anywhere]';
const actionButton = 'plip-settings-action min-h-[1.875rem] rounded-lg px-2.5 text-xs font-medium enabled:cursor-pointer disabled:opacity-50';
const primaryAction = `${actionButton} bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] hover:bg-[var(--plip-surface-hover)]`;
const problems = {
  same: '原文已是所选语言，请选择其他目标语言。',
  unknown: '无法识别原文语言。',
  unsupported: '本机翻译暂不支持这个语言组合。',
  download: '离线翻译下载失败。请检查网络后重试。',
  ai_unconfigured: '尚未连接在线服务。请先在设置中连接账号，或切换为本地离线翻译。',
  hy_mt_not_ready: '离线高精度翻译还没下载，请先下载（约 1.35 GB）或换一种翻译方式。',
  engine: '翻译中断。已翻译的段落会保留，可以重试。',
} as const;

const wholeBookStatus = {
  running: '正在翻译整本书…',
  paused: '整本翻译已暂停',
  completed: '整本翻译已完成',
  error: '整本翻译已中断',
} as const;

export function ReaderTranslationPanel({
  bookId, bookTitle, totalChapters,
  translation, narrationLanguage, canListenToTranslation, onListen, onClose,
  wholeBook, onTranslateBook, onStopBookTranslation,
  translationColor = 'default', readerTheme = 'light', onChangeTranslationColor,
}: {
  bookId?: string;
  bookTitle?: string;
  totalChapters?: number;
  translation: ReturnType<typeof useBookTranslation>;
  narrationLanguage?: TranslationLanguage | null;
  canListenToTranslation: boolean;
  onListen?: (language: TranslationLanguage | null) => void;
  onClose: () => void;
  wholeBook?: {
    phase: keyof typeof wholeBookStatus;
    completed: number;
    total: number;
    waiting?: 'offline' | 'background';
  };
  onTranslateBook?: () => void;
  onStopBookTranslation?: () => void;
  translationColor?: TranslationTextColor;
  readerTheme?: ReaderTheme;
  onChangeTranslationColor?: (color: TranslationTextColor) => void;
}) {
  useLocale();
  const {
    ready, language, engine, desktopEngine, autoTranslate, showSavedTranslations, running, problem, wholeBookProblem,
    localMtStatus, localMtProgress, localMtError, glossary, extractingGlossary, aiConfigured,
  } = translation;
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const [newTermSource, setNewTermSource] = useState('');
  const [newTermTarget, setNewTermTarget] = useState('');
  const [glossaryError, setGlossaryError] = useState('');
  const hunyuanUnavailable = engine === 'hy_mt' && localMtStatus?.supported === false;
  const aiMissing = engine === 'llm' && !aiConfigured;
  const hyMtNotReady = engine === 'hy_mt' && localMtStatus?.ready !== true;
  const engineBlocked = aiMissing || hunyuanUnavailable || hyMtNotReady;
  const isMobileDevice = isHandheldDevice();
  const desktopApp = isTauriApp() && !isMobileDevice;
  const cloudConnected = useCloudDriveConnected();
  const canDelegateToDesktop = Boolean(cloudConnected && bookId && !canRunDesktopComputeJobs());
  const hasOnlineDesktop = useHasOnlineDesktop();
  const [desktopJob, setDesktopJob] = useState<DesktopComputeJob | null>(null);
  const [desktopResultLocal, setDesktopResultLocal] = useState(false);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const ephemeralBook = isEphemeralBookId(bookId);

  useEffect(() => {
    if (!cloudConnected || !bookId) {
      setDesktopJob(null);
      return;
    }
    let active = true;
    const refresh = () => {
      void loadDesktopComputeJobs()
        .then((store) => {
          if (!active) return;
          const jobs = listDesktopComputeJobsForBook(store, bookId, 'book_translation');
          const activeStatus = (status: DesktopComputeJob['status']) =>
            status === 'pending' || status === 'running' || status === 'paused';
          const running = jobs.find((job) =>
            activeStatus(job.status) && job.targetLanguage === language,
          ) ?? jobs.find((job) => activeStatus(job.status));
          const exact = jobs.find((job) => job.targetLanguage === language);
          setDesktopJob(running ?? exact ?? null);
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
  }, [bookId, cloudConnected, language]);

  useEffect(() => {
    if (!desktopJob || desktopJob.status !== 'done') {
      setDesktopResultLocal(false);
      return;
    }
    let active = true;
    void desktopTextResultIsLocal(desktopJob)
      .then((ready) => { if (active) setDesktopResultLocal(ready); })
      .catch(() => { if (active) setDesktopResultLocal(false); });
    return () => { active = false; };
  }, [desktopJob]);

  const liveDesktopProgress = useLiveJobProgress(desktopJob?.id);
  const dispatchDesktopTranslation = async () => {
    if (!cloudConnected || !bookId || desktopBusy) return;
    setDesktopBusy(true);
    try {
      const job = await enqueueDesktopBookTranslationJob({
        bookId,
        bookTitle: bookTitle || '',
        targetLanguage: language,
        translationEngine: desktopEngine,
        totalChapters,
      });
      setDesktopJob(job);
    } finally {
      setDesktopBusy(false);
    }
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
  const translationSettingsDisabled = !ready || wholeBookRunning;

  return (
    <Drawer
      label={translate("阅读翻译")}
      placement={desktopApp ? 'side' : 'responsive'}
      width={desktopApp ? 'max-w-[380px]' : 'sm:max-w-[380px]'}
      onClose={onClose}
    >
      <DrawerHeader title={translate("阅读翻译")} onClose={onClose} />
      <div className="plip-settings-stage min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-3">
        <div className="plip-settings-card py-1.5">
          <div className={settingRow}>
            <span className={settingLabel}>
              <FileText className="plip-settings-row-icon" aria-hidden="true" />{translate("翻译方式")}
            </span>
            <div role="group" aria-label={translate("翻译方式")}
              className="plip-chat-config plip-chat-connection-modes ml-auto">
              <button type="button" disabled={translationSettingsDisabled} onClick={() => translation.changeEngine('llm')} aria-pressed={engine === 'llm'}>
                {translate("在线 AI 翻译")}
              </button>
              {!isMobileDevice && localMtStatus?.supported && (
                <button type="button" disabled={translationSettingsDisabled} onClick={() => translation.changeEngine('hy_mt')} aria-pressed={engine === 'hy_mt'}>
                  {translate("离线高精度")}
                </button>
              )}
              {!isMobileDevice && (
                <button type="button" disabled={translationSettingsDisabled} onClick={() => translation.changeEngine('local')} aria-pressed={engine === 'local'}>
                  {translate("本地离线")}
                </button>
              )}
            </div>
          </div>
          <div className={settingRow}>
            <span className={settingLabel}>
              <Type className="plip-settings-row-icon" aria-hidden="true" />{translate("目标语言")}
            </span>
            <SelectMenu<TranslationLanguage> label={translate("目标语言")} value={language}
              options={languageOptions} disabled={translationSettingsDisabled} onChange={translation.changeLanguage}
              chevronDirection="right"
              className="plip-settings-language ml-auto -mr-2 max-w-[55%] !px-2 !min-h-8 text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]" />
          </div>
          <label className={`${settingRow} cursor-pointer`}>
            <span className={settingLabel}>
              <FileText className="plip-settings-row-icon" aria-hidden="true" />{translate("边读边译")}
            </span>
            <input type="checkbox" role="switch" checked={autoTranslate} disabled={!ready}
              onChange={event => translation.setVisible(event.target.checked)}
              className="plip-setting-switch shrink-0 disabled:opacity-50" />
          </label>
          {onChangeTranslationColor && (
            <div className={settingRow}>
              <span className={settingLabel}>
                <Palette className="plip-settings-row-icon" aria-hidden="true" />{translate("译文颜色")}
              </span>
              <div
                role="group"
                aria-label={translate("译文颜色")}
                className="plip-chat-config plip-chat-connection-modes ml-auto"
              >
                {TRANSLATION_TEXT_COLOR_OPTIONS.map(option => {
                  const selected = (translationColor ?? 'default') === option.id;
                  const swatchColor = readerTheme === 'dark' ? option.dark : option.light;
                  const label = translate(option.label);
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onChangeTranslationColor(option.id)}
                      className="flex items-center gap-1"
                    >
                      <span
                        aria-hidden="true"
                        className="size-1.5 shrink-0 rounded-full ring-1 ring-inset ring-black/10 dark:ring-white/15"
                        style={{ backgroundColor: swatchColor ?? 'var(--plip-ink)' }}
                      />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {onListen && (
            <div className={settingRow}>
              <span className={settingLabel}>
                <Headphones className="plip-settings-row-icon" aria-hidden="true" />{translate("朗读内容")}
              </span>
              <div role="group" aria-label={translate("朗读内容")}
                className="plip-chat-config plip-chat-connection-modes ml-auto">
                <button type="button" onClick={() => onListen(null)} aria-pressed={narrationLanguage == null}>
                  {translate("听原文")}
                </button>
                <button type="button" onClick={() => onListen(language)}
                  aria-pressed={narrationLanguage === language} disabled={!canListenToTranslation}>
                  {translate("听译文")}
                </button>
              </div>
            </div>
          )}
        </div>

        {onTranslateBook && (
          <div className="plip-settings-card space-y-2.5 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <span className={settingLabel}>
                <BookOpen className="plip-settings-row-icon" aria-hidden="true" />
                {translate('整本翻译')}
              </span>
              {wholeBookRunning && onStopBookTranslation && (
                <button type="button" onClick={onStopBookTranslation}
                  className={`${actionButton} bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}>
                  {translate('暂停翻译')}
                </button>
              )}
              {desktopQueueActive && desktopJob?.status === 'running' && (
                <button type="button" onClick={() => void pauseDesktopComputeJob(desktopJob.id)}
                  className={`${actionButton} bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}>
                  {translate('暂停翻译')}
                </button>
              )}
              {desktopQueueActive && desktopJob?.status === 'pending' && (
                <button type="button" onClick={() => void cancelDesktopComputeJob(desktopJob.id)}
                  className={`${actionButton} bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}>
                  {translate('取消')}
                </button>
              )}
              {desktopPaused && desktopJob && (
                <button type="button" onClick={() => void retryDesktopComputeJob(desktopJob.id)}
                  className={primaryAction}>
                  {translate('继续翻译')}
                </button>
              )}
              {!wholeBookRunning && !desktopQueueActive && !desktopPaused && wholeBook?.phase !== 'completed' && (
                <button type="button" disabled={!ready || engineBlocked} onClick={onTranslateBook} className={primaryAction}>
                  {translate(wholeBook?.phase === 'paused' ? '继续翻译' : wholeBook?.phase === 'error' ? '重试' : '翻译整本书')}
                </button>
              )}
            </div>
            {wholeBook ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-[var(--plip-ink-soft)]">
                  <p role="status" className={wholeBookRunning ? 'text-[var(--plip-accent)]' : undefined}>
                    {translate(
                      wholeBook.phase === 'running'
                        ? wholeBook.waiting === 'offline'
                          ? '网络恢复后将自动继续翻译…'
                          : wholeBook.waiting === 'background'
                            ? '返回应用后将自动继续翻译…'
                            : '正在翻译整本书…'
                        : wholeBookStatus[wholeBook.phase],
                    )}
                  </p>
                  {wholeBook.total > 0 && (
                    <span>
                      {translate('已完成 {completed}/{total} 章', {
                        completed: formatNumber(wholeBook.completed),
                        total: formatNumber(wholeBook.total),
                      })}
                    </span>
                  )}
                </div>
                {wholeBookRunning && !wholeBook.waiting && (
                  <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate('离开当前书籍或切换到其他应用后，翻译仍会继续。')}
                  </p>
                )}
                {wholeBook.total > 0 && (
                  <div className="flex items-center gap-3">
                    <div role="progressbar" aria-label={translate('整本翻译')}
                      aria-valuemin={0} aria-valuemax={wholeBook.total} aria-valuenow={wholeBook.completed}
                      className="h-1 w-72 max-w-[58%] overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                      <div className="h-full rounded-full bg-[var(--plip-accent)] motion-safe:transition-[width]"
                        style={{ width: `${Math.round(wholeBook.completed / wholeBook.total * 100)}%` }} />
                    </div>
                    <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                      {Math.round(wholeBook.completed / wholeBook.total * 100)}%
                    </span>
                  </div>
                )}
                {wholeBook.phase === 'error' && (
                  <p role="alert" className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate(problems[wholeBookProblem ?? 'engine'])}
                  </p>
                )}
              </>
            ) : (desktopQueueActive || desktopPaused) && desktopJob ? (
              <div className="space-y-1.5">
                <p role="status" className="text-xs text-[var(--plip-accent)]">
                  {jobStatusLabel(desktopJob, { live: liveDesktopProgress, onDesktop: true })}
                </p>
                <div className="flex items-center gap-3">
                  <div role="progressbar" aria-label={translate('整本翻译')}
                    aria-valuemin={0} aria-valuemax={100} aria-valuenow={desktopQueuePercent}
                    className="h-1 w-72 max-w-[58%] overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                    <div className="h-full rounded-full bg-[var(--plip-accent)] motion-safe:transition-[width]"
                      style={{ width: `${desktopQueuePercent}%` }} />
                  </div>
                  <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                    {desktopQueuePercent}%
                  </span>
                </div>
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                {aiMissing
                  ? translate(isMobileDevice
                    ? '还没有连接 AI 服务。请先在设置里连接。'
                    : '还没有连接 AI 服务。请先在设置里连接，或换成本地离线翻译。')
                  : hyMtNotReady
                    ? translate(problems.hy_mt_not_ready)
                    : translate(engine === 'llm'
                      ? '待翻译的原文会发送到你当前使用的 AI 服务，译文会保存在本机。'
                      : '逐章翻译，已翻译的段落会保存在本机。')}
              </p>
            )}
            {showSavedTranslations !== undefined && !autoTranslate && (
              <label className={`${settingRow} cursor-pointer`}>
                <span className={settingLabel}>{translate('显示已存译文')}</span>
                <input type="checkbox" role="switch" checked={showSavedTranslations}
                  onChange={event => translation.setShowSavedTranslations(event.target.checked)}
                  className="plip-setting-switch shrink-0" />
              </label>
            )}
            {canDelegateToDesktop && ephemeralBook && (
              <p className="border-t border-[var(--plip-border)]/70 pt-3 text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                {translate('网页内容在这台设备上翻译，不会交给桌面')}
              </p>
            )}
            {canDelegateToDesktop && !ephemeralBook && (
              <div className="space-y-2.5 border-t border-[var(--plip-border)]/70 pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium leading-5 text-[var(--plip-ink)]">
                    {translate('桌面端翻译整本书')}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[10.5px] text-[var(--plip-ink-soft)]">
                    <span
                      className={`size-1.5 rounded-full ${hasOnlineDesktop ? 'bg-emerald-500' : 'bg-[var(--plip-ink-muted)]/50'}`}
                      aria-hidden="true"
                    />
                    {hasOnlineDesktop ? translate('桌面端在线') : translate('桌面端离线')}
                  </span>
                </div>
                {(liveDesktopProgress || desktopJob?.status === 'running') && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] text-[var(--plip-accent)]">
                      {liveDesktopProgress?.message || translate('桌面端正在翻译整本书…')}
                    </p>
                    <div className="flex items-center gap-3">
                      <div className="h-1 w-72 max-w-[58%] overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                        <div
                          className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                          style={{
                            width: `${Math.max(
                              5,
                              Math.round(
                                (liveDesktopProgress
                                  ? liveDesktopProgress.progress
                                  : desktopJob?.totalChapters
                                    ? (desktopJob.completedChapters ?? 0) / desktopJob.totalChapters
                                    : 0.1) * 100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                      <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                        {Math.max(
                          5,
                          Math.round(
                            (liveDesktopProgress
                              ? liveDesktopProgress.progress
                              : desktopJob?.totalChapters
                                ? (desktopJob.completedChapters ?? 0) / desktopJob.totalChapters
                                : 0.1) * 100,
                          ),
                        )}%
                      </span>
                    </div>
                  </div>
                )}
                {desktopJob?.status === 'pending' && !liveDesktopProgress && (
                  <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {hasOnlineDesktop
                      ? translate('已交给桌面端，等待开始…')
                      : translate('已交给桌面端。打开桌面端 Plip 并连接云盘后，会自动翻译并保存到本机。')}
                  </p>
                )}
                {desktopJob?.status === 'done' && !liveDesktopProgress && (
                  <p className="text-[11px] leading-relaxed text-emerald-600 dark:text-emerald-400">
                    {desktopResultLocal || translation.hasChapterTranslation
                      ? translate('已完成')
                      : translate('桌面端已完成，正在同步到本机')}
                  </p>
                )}
                {desktopJob?.status === 'paused' && (
                  <p role="status" className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {jobStatusLabel(desktopJob, { onDesktop: false })}
                  </p>
                )}
                {desktopJob?.status === 'failed' && desktopJob.error && (
                  <p role="alert" className="text-[11px] leading-relaxed text-[var(--plip-danger)]">
                    {presentJobError(desktopJob.error)}
                  </p>
                )}
                {!desktopJob && (
                  <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate('由桌面端翻译整本书，完成后同步到这台设备。')}
                  </p>
                )}
                {(desktopJob?.status === 'pending' || desktopJob?.status === 'running' || liveDesktopProgress) ? (
                  <div className="flex items-center gap-2">
                    {desktopJob && (
                      <button
                        type="button"
                        onClick={() => void (
                          desktopJob.status === 'running'
                            ? pauseDesktopComputeJob(desktopJob.id)
                            : cancelDesktopComputeJob(desktopJob.id)
                        )}
                        className={`${actionButton} min-h-9 flex-1 bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}
                      >
                        {translate(desktopJob.status === 'running' ? '暂停翻译' : '取消')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => window.dispatchEvent(new Event('plip:request-cloud-sync'))}
                      className={`${primaryAction} min-h-9 flex-1`}
                    >
                      {translate('刷新')}
                    </button>
                  </div>
                ) : desktopJob?.status === 'paused' ? (
                  <button
                    type="button"
                    onClick={() => void retryDesktopComputeJob(desktopJob.id)}
                    className={`${primaryAction} min-h-9 w-full`}
                  >
                    {translate('继续翻译')}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={desktopBusy || !ready}
                    onClick={() => void dispatchDesktopTranslation()}
                    className={`${primaryAction} min-h-9 w-full`}
                  >
                    {desktopBusy
                      ? translate('正在提交…')
                      : desktopJob?.status === 'failed'
                        ? translate('重新翻译整本书')
                        : desktopJob?.status === 'done'
                          ? translate('重新交给桌面端翻译')
                          : translate('交给桌面端翻译')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {engine === 'llm' && (
          <div className="plip-settings-card py-2">
            <button
              type="button"
              onClick={() => setGlossaryOpen((open) => !open)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 py-0.5 text-left"
            >
              <span className={settingLabel}>
                <Sparkles className="plip-settings-row-icon" aria-hidden="true" />
                {translate("本书术语表")}
                {glossary.length > 0 && (
                  <span className="ml-1.5 rounded-full bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[10.5px] font-normal text-[var(--plip-ink-soft)]">
                    {glossary.length}
                  </span>
                )}
              </span>
              <ChevronDown
                className={`size-4 shrink-0 text-[var(--plip-ink-muted)] transition-transform ${glossaryOpen ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </button>
            {glossaryOpen && (
              <div className="mt-2 space-y-2.5 border-t border-[var(--plip-border)]/70 pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {translate("固定专有名词与人名译法，整本翻译保持前后一致。")}
                  </p>
                  <button
                    type="button"
                    disabled={extractingGlossary || !ready}
                    onClick={() => {
                      setGlossaryError('');
                      void translation.extractGlossary().catch(() => {
                        setGlossaryError(translate("提取术语失败，请检查在线服务连接。"));
                      });
                    }}
                    className={`${primaryAction} shrink-0`}
                  >
                    {extractingGlossary ? translate("提取中…") : translate("自动提取")}
                  </button>
                </div>
                {glossaryError && (
                  <p role="alert" className="text-[11px] text-[var(--plip-danger)]">{glossaryError}</p>
                )}
                {glossary.length > 0 && (
                  <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
                    {glossary.map((item) => (
                      <span
                        key={item.source}
                        className="inline-flex max-w-full items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2 py-1 text-[11.5px] text-[var(--plip-ink)]"
                      >
                        <span className="truncate font-medium">{item.source}</span>
                        <span className="text-[var(--plip-ink-muted)]">→</span>
                        <span className="truncate text-[var(--plip-ink-soft)]">{item.target}</span>
                        <button
                          type="button"
                          aria-label={translate("移除")}
                          onClick={() => translation.updateGlossary(glossary.filter((g) => g.source !== item.source))}
                          className="ml-0.5 cursor-pointer text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]"
                        >
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newTermSource.trim() || !newTermTarget.trim()) return;
                    translation.updateGlossary([...glossary, { source: newTermSource, target: newTermTarget }]);
                    setNewTermSource('');
                    setNewTermTarget('');
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    type="text"
                    value={newTermSource}
                    onChange={(e) => setNewTermSource(e.target.value)}
                    placeholder={translate("原文词条")}
                    className="min-w-0 flex-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-xs text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
                  />
                  <input
                    type="text"
                    value={newTermTarget}
                    onChange={(e) => setNewTermTarget(e.target.value)}
                    placeholder={translate("固定译法")}
                    className="min-w-0 flex-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-xs text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
                  />
                  <button
                    type="submit"
                    disabled={!newTermSource.trim() || !newTermTarget.trim()}
                    aria-label={translate("添加")}
                    className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] disabled:opacity-40"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </form>
              </div>
            )}
          </div>
        )}

        <div className="plip-settings-card space-y-2.5 py-3">
          <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {engine === 'llm'
              ? translate("使用已连接的在线服务翻译当前段落，译文更自然并自动保存。")
              : engine === 'hy_mt'
                ? hunyuanUnavailable
                  ? translate("当前设备暂不支持高精度离线翻译，可切换到「本地离线」。")
                  : translate("在本机离线翻译当前段落，译文会自动保存。")
                : translate("阅读时在这台设备上翻译看到的段落。第一次使用某种语言时，需要先下载离线翻译。")}
          </p>
          {!isMobileDevice && engine === 'hy_mt' && localMtStatus?.supported && !localMtStatus.ready && (
            <div className="space-y-2 rounded-xl bg-[var(--plip-surface-muted)]/60 p-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium text-[var(--plip-ink)]">{translate("离线高精度翻译")}</p>
                  <p className="text-[11px] text-[var(--plip-ink-soft)]">
                    {localMtProgress?.message || translate("首次需下载约 1.35 GB 的离线翻译内容，下载完成后即可离线翻译。")}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={localMtStatus.installing}
                  onClick={() => void translation.installLocalMtModel()}
                  className="h-7 shrink-0 rounded-lg bg-[var(--plip-accent)] px-2.5 text-xs font-medium text-white disabled:opacity-55 cursor-pointer"
                >
                  {localMtStatus.installing ? translate("正在下载…") : translate("下载离线翻译")}
                </button>
              </div>
              {localMtProgress && (
                <div className="flex items-center gap-2">
                  <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-surface)]">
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
            <p role="status" className="flex items-center gap-1.5 text-xs text-[var(--plip-accent)]">
              <RefreshCw aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
              {translate("正在翻译当前段落…")}
            </p>
          )}
          {autoTranslate && problem && !(problem === 'hy_mt_not_ready' && engine === 'hy_mt' && !localMtStatus?.ready) && (
            <p role="alert" className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate(problem === 'ai_unconfigured' && isMobileDevice
                ? '尚未连接在线服务。请先在设置中连接账号。'
                : problems[problem])}
            </p>
          )}
          {autoTranslate && (problem === 'download' || problem === 'engine' || problem === 'ai_unconfigured') && (
            <button type="button" onClick={translation.retry} className={primaryAction}>
              {translate("重试")}
            </button>
          )}
          {autoTranslate && !running && !wholeBookRunning && !problem && translation.hasChapterTranslation && (
            <button type="button" onClick={translation.retranslateChapter}
              className={`${actionButton} bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}>
              {translate("重新翻译本章")}
            </button>
          )}
        </div>
      </div>
    </Drawer>
  );
}
