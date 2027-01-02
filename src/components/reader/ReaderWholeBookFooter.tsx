import { formatNumber, translate } from '../../lib/i18n';
import { isBaihuaTranslationLanguage, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import { wholeBookProgressPercent } from '../../lib/ai/wholeBookTranslationManager';
import { formatResourceLanguage } from '../../lib/media/resourceMeta';
import {
  cancelDesktopComputeJob,
  pauseDesktopComputeJob,
  retryDesktopComputeJob,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import type { LiveJobProgress } from '../../lib/media/deviceEventBus';
import { jobStatusLabel, presentJobError } from '../profile/DesktopJobRow';
import { RefreshCw } from '../icons/IconfontIcons';
import {
  actionButton,
  problems,
  type WholeBookTranslationPanelState,
} from './readerTranslationStyles';

export function ReaderWholeBookFooter({
  language,
  ready,
  ephemeralBook,
  engineBlocked,
  canDelegateToDesktop,
  hasOnlineDesktop,
  desktopBusy,
  desktopBusyAction,
  desktopJob,
  otherActiveDesktopJob,
  liveDesktopProgress,
  desktopResultLocal,
  hasChapterTranslation,
  hasSavedPacks,
  desktopDelegatePercent,
  desktopQueueActive,
  desktopPaused,
  desktopQueuePercent,
  wholeBook,
  wholeBookRunning,
  wholeBookProblem,
  canSuggestBaihua,
  suggestedBaihuaLanguage,
  wholeBookMetaLine,
  localFooterCaption,
  onDispatchDesktopTranslation,
  onUnloadLocalMtAfterDesktopHalt,
  onTranslateBook,
  onStopBookTranslation,
  onCancelBookTranslation,
  onTranslateBookWithNewPack,
  onChangeLanguage,
}: {
  language: TranslationLanguage;
  ready: boolean;
  ephemeralBook: boolean;
  engineBlocked: boolean;
  canDelegateToDesktop: boolean;
  hasOnlineDesktop: boolean;
  desktopBusy: boolean;
  desktopBusyAction: 'default' | 'new_pack' | null;
  desktopJob: DesktopComputeJob | null;
  otherActiveDesktopJob: DesktopComputeJob | null;
  liveDesktopProgress: LiveJobProgress | undefined;
  desktopResultLocal: boolean;
  hasChapterTranslation: boolean;
  hasSavedPacks: boolean;
  desktopDelegatePercent: number;
  desktopQueueActive: boolean;
  desktopPaused: boolean;
  desktopQueuePercent: number;
  wholeBook?: WholeBookTranslationPanelState;
  wholeBookRunning: boolean;
  wholeBookProblem: keyof typeof problems | null | undefined;
  canSuggestBaihua: boolean;
  suggestedBaihuaLanguage: TranslationLanguage;
  wholeBookMetaLine: string;
  localFooterCaption: string;
  onDispatchDesktopTranslation: (createNewPack?: boolean) => Promise<void>;
  onUnloadLocalMtAfterDesktopHalt: (haltedJobId: string) => void;
  onTranslateBook: () => void;
  onStopBookTranslation?: () => void;
  onCancelBookTranslation?: () => void;
  onTranslateBookWithNewPack: () => void;
  onChangeLanguage: (language: TranslationLanguage) => void;
}) {
  return (
    <div className="shrink-0 space-y-2 bg-[var(--plip-surface)] px-5 pt-2.5 pb-[max(0.875rem,var(--plip-safe-bottom))] sm:pb-3.5">
      {canDelegateToDesktop && !ephemeralBook ? (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)]">
              <span
                className={`size-1.5 rounded-full ${hasOnlineDesktop ? 'bg-[var(--plip-success)]' : 'bg-[var(--plip-ink-muted)]/50'}`}
                aria-hidden="true"
              />
              {hasOnlineDesktop ? translate('桌面端在线') : translate('桌面端离线')}
            </span>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event('plip:request-cloud-sync'))}
              data-variant="ghost"
              data-size="xs"
              className={`${actionButton} shrink-0`}
            >
              <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
              <span>{translate('刷新')}</span>
            </button>
          </div>

          {otherActiveDesktopJob && (
            <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('桌面端另有 {lang} 正在排队，当前语种可继续提交', {
                lang: formatResourceLanguage(otherActiveDesktopJob.targetLanguage),
              })}
            </p>
          )}

          {(desktopJob?.status === 'pending' || desktopJob?.status === 'running' || liveDesktopProgress) ? (
            <div className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 flex-1 truncate font-medium text-[var(--plip-accent)]">
                  {liveDesktopProgress?.message
                    || (desktopJob?.status === 'running'
                      ? translate('桌面端正在翻译整本书…')
                      : hasOnlineDesktop
                        ? translate('已交给桌面端，等待开始…')
                        : translate('已交给桌面端。打开桌面端 Plip 并连接云盘后，会自动翻译并保存到本机。'))}
                </span>
                {desktopJob && (
                  <div className="flex shrink-0 items-center gap-1">
                    {desktopJob.status === 'running' && (
                      <button
                        type="button"
                        onClick={() => void pauseDesktopComputeJob(desktopJob.id)}
                        data-variant="secondary"
                        data-size="xs"
                        className={`${actionButton} shrink-0`}
                      >
                        {translate('暂停')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void cancelDesktopComputeJob(desktopJob.id)}
                      data-variant="secondary"
                      data-size="xs"
                      className={`${actionButton} shrink-0`}
                    >
                      {translate('取消')}
                    </button>
                  </div>
                )}
              </div>
              {(liveDesktopProgress || desktopJob?.status === 'running') && (
                <div className="flex items-center gap-2">
                  <div
                    role="progressbar"
                    aria-label={translate('桌面端翻译整本书')}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={desktopDelegatePercent}
                    className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]"
                  >
                    <div
                      className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                      style={{ width: `${desktopDelegatePercent}%` }}
                    />
                  </div>
                  <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                    {desktopDelegatePercent}%
                  </span>
                </div>
              )}
            </div>
          ) : desktopJob?.status === 'paused' ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2 text-[11px]">
                <span role="status" className="min-w-0 flex-1 truncate text-[var(--plip-ink-soft)]">
                  {jobStatusLabel(desktopJob, { onDesktop: false })}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void retryDesktopComputeJob(desktopJob.id)}
                    data-variant="soft"
                    data-size="xs"
                    className={`${actionButton} shrink-0`}
                  >
                    {translate('继续翻译')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void cancelDesktopComputeJob(desktopJob.id)}
                    data-variant="secondary"
                    data-size="xs"
                    className={`${actionButton} shrink-0`}
                  >
                    {translate('取消')}
                  </button>
                </div>
              </div>
              {hasSavedPacks && (
                <button
                  type="button"
                  disabled={desktopBusy || !ready}
                  onClick={() => void onDispatchDesktopTranslation(true)}
                  data-variant="secondary"
                  data-size="sm"
                  className={`${actionButton} w-full`}
                >
                  {desktopBusyAction === 'new_pack' ? translate('正在提交…') : translate('生成新包')}
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={desktopBusy || !ready}
                  onClick={() => void onDispatchDesktopTranslation(false)}
                  data-variant="soft"
                  data-size="md"
                  className={`${actionButton} min-w-0 flex-1`}
                >
                  <span className="truncate">
                    {desktopBusyAction === 'default'
                      ? translate('正在提交…')
                      : desktopJob?.status === 'failed' || desktopJob?.status === 'done'
                        ? translate('重新翻译')
                        : translate('桌面端翻译')}
                  </span>
                </button>
                {hasSavedPacks && (
                  <button
                    type="button"
                    disabled={desktopBusy || !ready}
                    onClick={() => void onDispatchDesktopTranslation(true)}
                    data-variant="secondary"
                    data-size="md"
                    className={`${actionButton} shrink-0`}
                  >
                    {desktopBusyAction === 'new_pack' ? translate('正在提交…') : translate('生成新包')}
                  </button>
                )}
              </div>
              {desktopJob?.status === 'failed' && desktopJob.error ? (
                <p role="alert" className="truncate text-[11px] leading-4 text-[var(--plip-danger)]">
                  {presentJobError(desktopJob.error)}
                </p>
              ) : desktopJob?.status === 'done' ? (
                <p className="truncate text-[11px] leading-4 text-[var(--plip-success-ink)]">
                  {desktopResultLocal || hasChapterTranslation
                    ? translate('已完成')
                    : translate('桌面端已完成，正在同步到本机')}
                  {wholeBookMetaLine ? ` · ${wholeBookMetaLine}` : ''}
                </p>
              ) : (
                <p className="truncate text-[11px] leading-4 text-[var(--plip-ink-muted)]">
                  {wholeBookMetaLine || translate('由桌面端翻译整本书，完成后同步到这台设备。')}
                </p>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          {wholeBookRunning && wholeBook ? (
            <div className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span
                  role="status"
                  className="min-w-0 flex-1 truncate font-medium tabular-nums text-[var(--plip-accent)]"
                >
                  {wholeBook.waiting === 'offline'
                    ? translate('网络恢复后将自动继续翻译…')
                    : wholeBook.waiting === 'background'
                      ? translate('返回应用后将自动继续翻译…')
                      : wholeBook.total > 0
                        ? (wholeBook.chapterTotal
                          && wholeBook.chapterTotal > 0
                          && wholeBook.chapterCompleted != null
                          && wholeBook.completed < wholeBook.total
                          ? translate('已完成 {completed}/{total} 章 · 本章 {chapterCompleted}/{chapterTotal} 段', {
                            completed: formatNumber(wholeBook.completed),
                            total: formatNumber(wholeBook.total),
                            chapterCompleted: formatNumber(wholeBook.chapterCompleted),
                            chapterTotal: formatNumber(wholeBook.chapterTotal),
                          })
                          : translate('已完成 {completed}/{total} 章', {
                            completed: formatNumber(wholeBook.completed),
                            total: formatNumber(wholeBook.total),
                          }))
                        : translate('正在翻译整本书…')}
                </span>
                {(onStopBookTranslation || onCancelBookTranslation) && (
                  <div className="flex shrink-0 items-center gap-1">
                    {onStopBookTranslation && (
                      <button
                        type="button"
                        onClick={onStopBookTranslation}
                        data-variant="secondary"
                        data-size="xs"
                        className={`${actionButton} shrink-0`}
                      >
                        {translate(onCancelBookTranslation ? '暂停' : '暂停翻译')}
                      </button>
                    )}
                    {onCancelBookTranslation && (
                      <button
                        type="button"
                        onClick={onCancelBookTranslation}
                        data-variant="secondary"
                        data-size="xs"
                        className={`${actionButton} shrink-0`}
                      >
                        {translate('取消')}
                      </button>
                    )}
                  </div>
                )}
              </div>
              {wholeBook.total > 0 && (() => {
                const percent = wholeBookProgressPercent(wholeBook);
                return (
                  <div className="flex items-center gap-2">
                    <div
                      role="progressbar"
                      aria-label={translate('整本翻译')}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                      className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]"
                    >
                      <div
                        className="h-full rounded-full bg-[var(--plip-accent)] motion-safe:transition-[width]"
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                    <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                      {percent}%
                    </span>
                  </div>
                );
              })()}
            </div>
          ) : (desktopQueueActive || desktopPaused) && desktopJob ? (
            <div className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span role="status" className="min-w-0 flex-1 truncate font-medium text-[var(--plip-accent)]">
                  {jobStatusLabel(desktopJob, { live: liveDesktopProgress, onDesktop: true })}
                </span>
                {desktopQueueActive && desktopJob.status === 'running' && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        void pauseDesktopComputeJob(desktopJob.id);
                        onUnloadLocalMtAfterDesktopHalt(desktopJob.id);
                      }}
                      data-variant="secondary"
                      data-size="xs"
                      className={`${actionButton} shrink-0`}
                    >
                      {translate('暂停')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void cancelDesktopComputeJob(desktopJob.id);
                        onUnloadLocalMtAfterDesktopHalt(desktopJob.id);
                      }}
                      data-variant="secondary"
                      data-size="xs"
                      className={`${actionButton} shrink-0`}
                    >
                      {translate('取消')}
                    </button>
                  </div>
                )}
                {desktopQueueActive && desktopJob.status === 'pending' && (
                  <button
                    type="button"
                    onClick={() => void cancelDesktopComputeJob(desktopJob.id)}
                    data-variant="secondary"
                    data-size="xs"
                    className={`${actionButton} shrink-0`}
                  >
                    {translate('取消')}
                  </button>
                )}
                {desktopPaused && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void retryDesktopComputeJob(desktopJob.id)}
                      data-variant="soft"
                      data-size="xs"
                      className={`${actionButton} shrink-0`}
                    >
                      {translate('继续翻译')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void cancelDesktopComputeJob(desktopJob.id)}
                      data-variant="secondary"
                      data-size="xs"
                      className={`${actionButton} shrink-0`}
                    >
                      {translate('取消')}
                    </button>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <div
                  role="progressbar"
                  aria-label={translate('整本翻译')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={desktopQueuePercent}
                  className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]"
                >
                  <div
                    className="h-full rounded-full bg-[var(--plip-accent)] motion-safe:transition-[width]"
                    style={{ width: `${desktopQueuePercent}%` }}
                  />
                </div>
                <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                  {desktopQueuePercent}%
                </span>
              </div>
            </div>
          ) : wholeBook?.phase === 'completed' ? (
            <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-success-soft)] px-2.5 py-2 text-[11px]">
              <div className="min-w-0">
                <p className="truncate font-medium leading-4 text-[var(--plip-success-ink)]">
                  {translate('整本翻译已完成')}
                </p>
                {wholeBookMetaLine && (
                  <p className="truncate text-[11px] leading-4 tabular-nums text-[var(--plip-ink-soft)]">
                    {wholeBookMetaLine}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={!ready || engineBlocked}
                onClick={onTranslateBookWithNewPack}
                data-variant="secondary"
                data-size="xs"
                className={`${actionButton} shrink-0`}
              >
                {translate('生成新包')}
              </button>
            </div>
          ) : (
            <div className="space-y-1">
              {wholeBook?.phase === 'error' && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 pb-1">
                  <p role="alert" className="min-w-0 flex-1 text-[11px] leading-relaxed text-[var(--plip-danger)]">
                    {translate(wholeBookProblem === 'unsupported' && isBaihuaTranslationLanguage(language)
                      ? '白话文翻译需使用「在线 AI」或「离线高精度」引擎。'
                      : problems[wholeBookProblem ?? 'engine'])}
                  </p>
                  {wholeBookProblem === 'same' && canSuggestBaihua && (
                    <button
                      type="button"
                      onClick={() => onChangeLanguage(suggestedBaihuaLanguage)}
                      data-variant="soft"
                      data-size="sm"
                      className={actionButton}
                    >
                      {translate('改用白话文翻译')}
                    </button>
                  )}
                </div>
              )}
              {wholeBook?.phase === 'paused' && wholeBook.total > 0 && (() => {
                const percent = wholeBookProgressPercent(wholeBook);
                return (
                  <div className="flex items-center gap-2 pb-1">
                    <span className="shrink-0 text-[11px] text-[var(--plip-ink-soft)]">
                      {translate('已完成 {completed}/{total} 章', {
                        completed: formatNumber(wholeBook.completed),
                        total: formatNumber(wholeBook.total),
                      })}
                    </span>
                    <div
                      role="progressbar"
                      aria-label={translate('整本翻译')}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                      className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]"
                    >
                      <div
                        className="h-full rounded-full bg-[var(--plip-accent)]"
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                    <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                      {percent}%
                    </span>
                  </div>
                );
              })()}
              {(wholeBook?.phase === 'paused' || wholeBook?.phase === 'error') && onCancelBookTranslation ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!ready || engineBlocked}
                    onClick={onTranslateBook}
                    data-variant="soft"
                    data-size="md"
                    className={`${actionButton} min-w-0 flex-1`}
                  >
                    {translate(wholeBook.phase === 'paused' ? '继续翻译' : '重试')}
                  </button>
                  <button
                    type="button"
                    onClick={onCancelBookTranslation}
                    data-variant="secondary"
                    data-size="md"
                    className={`${actionButton} shrink-0`}
                  >
                    {translate('取消')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!ready || engineBlocked}
                  onClick={onTranslateBook}
                  data-variant="soft"
                  data-size="md"
                  className={`${actionButton} w-full`}
                >
                  {translate(wholeBook?.phase === 'paused' ? '继续翻译' : wholeBook?.phase === 'error' ? '重试' : '翻译整本书')}
                </button>
              )}
              <p
                title={
                  canDelegateToDesktop && ephemeralBook
                    ? translate('网页内容在这台设备上翻译，不会交给桌面')
                    : localFooterCaption
                }
                className="truncate text-[11px] leading-4 tabular-nums text-[var(--plip-ink-muted)]"
              >
                {canDelegateToDesktop && ephemeralBook
                  ? translate('网页内容在这台设备上翻译，不会交给桌面')
                  : localFooterCaption}
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
