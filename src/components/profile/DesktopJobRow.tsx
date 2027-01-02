import { useEffect, useState, type ReactNode } from "react";
import { translate } from "../../lib/i18n";
import { cancelLocalMt } from "../../lib/native/tauriBridge";
import { DEFAULT_TRANSLATION_PACK_ID } from "../../lib/ai/translationTypes";
import {
  CHAPTER_TRANSLATION_UPDATED_EVENT,
  wholeBookTranslationManager,
  type ChapterTranslationUpdate,
} from "../../lib/ai/wholeBookTranslationManager";
import {
  cancelDesktopComputeJob,
  pauseDesktopComputeJob,
  desktopTextResultIsLocal,
  loadDesktopComputeJobs,
  retryDesktopComputeJob,
  type DesktopComputeJob,
} from "../../lib/media/desktopComputeJobs";
import { jobBlockReason, type QueueBook } from "../../lib/media/desktopWorkerPolicy";
import {
  getInstalledExternalPluginIdsSync,
  useInstalledExternalPlugins,
} from "../../lib/native/externalPluginBridge";
import { useLiveJobProgress } from "../../lib/media/deviceEventBus";
import { getBookChapter, getBookTranslationPackStats, getLocalMediaFileSize } from "../../lib/storage/db";
import {
  cancelOfflineAudiobookBuild,
  countChaptersInRanges,
  type LocalAudiobookPackSummary,
  type OfflineAudiobookDownloadProgress,
} from "../../lib/audio/offlineAudiobook";
import {
  describeAudiobookParams,
  describeTranslationParams,
  formatResourceBytes,
} from "../../lib/media/resourceMeta";
import {
  isJobActive,
  jobProgressRatio,
  jobStatusLabel,
  kindBadgeClass,
  kindBadgeLabel,
  kindIconSpec,
  presentJobError,
} from "./desktopJobPresentation";
export { jobProgressRatio, jobStatusLabel, presentJobError };

interface DesktopJobRowProps {
  job: DesktopComputeJob;
  isDesktop: boolean;
  isNative: boolean;
  /** Desktop shelf. Null on a phone, which only knows that ephemeral items will not be sent. */
  libraryBooks?: QueueBook[] | null;
  localPack?: LocalAudiobookPackSummary;
  downloadingPackId?: string | null;
  downloadProgress?: OfflineAudiobookDownloadProgress | null;
  onDownloadPack?: (packId: string) => void;
  /** Deletes a desktop-generated audiobook pack, including its cloud files. */
  onClearPack?: (packId: string) => void;
  /** Shows a remove button on finished jobs when the list lets readers tidy up. */
  onRemove?: (jobId: string) => void;
  /** Hides the retry button when the tray wants its own layout. */
  hideRetry?: boolean;
  /** Opens this task's book on its saved reading page. */
  onOpenBook?: (bookId: string) => void;
  /** 'page' renders the wide settings subpage horizontal band; 'tray' renders the compact corner popover row. */
  variant?: 'page' | 'tray';
}

export function DesktopJobRow({
  job,
  isDesktop,
  isNative,
  libraryBooks = null,
  localPack,
  downloadingPackId,
  downloadProgress,
  onDownloadPack,
  onClearPack,
  onRemove,
  hideRetry,
  onOpenBook,
  variant = 'page',
}: DesktopJobRowProps) {
  const rawLive = useLiveJobProgress(job.id);
  const live = job.status === 'pending' || job.status === 'running' ? rawLive : undefined;
  const externalPlugins = useInstalledExternalPlugins();
  const installedPluginIds = externalPlugins.length > 0 ? new Set(externalPlugins.map((p) => p.id)) : getInstalledExternalPluginIdsSync();
  const isActive = isJobActive(job, live);
  const block = job.status === 'pending' ? jobBlockReason(job, isDesktop ? libraryBooks : null, installedPluginIds) : null;
  const [resultOnDevice, setResultOnDevice] = useState(false);
  const [measuredBytes, setMeasuredBytes] = useState<number | null>(null);
  const [measuredChapters, setMeasuredChapters] = useState<number | null>(null);
  useEffect(() => {
    if (job.status !== 'done' || job.kind === 'book_audiobook') {
      setResultOnDevice(false);
      return;
    }
    let active = true;
    void desktopTextResultIsLocal(job)
      .then((ready) => { if (active) setResultOnDevice(ready); })
      .catch(() => { if (active) setResultOnDevice(false); });
    return () => { active = false; };
  }, [job]);

  useEffect(() => {
    if (job.kind === 'book_audiobook') {
      setMeasuredBytes(null);
      setMeasuredChapters(null);
      return;
    }
    let active = true;
    const measure = () => {
      if (job.kind === 'book_translation' && job.targetLanguage) {
        const expectedPackId = job.translationPackId || DEFAULT_TRANSLATION_PACK_ID;
        void getBookTranslationPackStats(job.bookId)
          .then((stats) => {
            if (!active) return;
            const hit = stats.find(
              (entry) => entry.language === job.targetLanguage && entry.packId === expectedPackId,
            );
            setMeasuredBytes(hit && hit.bytes > 0 ? hit.bytes : null);
            setMeasuredChapters(hit && hit.chapters > 0 ? hit.chapters : null);
          })
          .catch(() => {});
        return;
      }
      if (job.kind === 'youtube_download') {
        if (job.totalBytes && job.totalBytes > 0) {
          setMeasuredBytes(job.totalBytes);
          return;
        }
        void getLocalMediaFileSize(job.bookId)
          .then((bytes) => {
            if (active) setMeasuredBytes(bytes);
          })
          .catch(() => {});
        return;
      }
      if (job.kind === 'youtube_transcript') {
        if (job.totalBytes && job.totalBytes > 0) {
          setMeasuredBytes(job.totalBytes);
          return;
        }
        void getBookChapter(job.bookId, 0)
          .then((ch0) => {
            if (!active || !ch0) return;
            const text = ch0.blocks
              .map((b) => ('text' in b ? b.text : ''))
              .filter(Boolean)
              .join('\n');
            const size = text ? new TextEncoder().encode(text).byteLength : 0;
            setMeasuredBytes(size > 0 ? size : null);
          })
          .catch(() => {});
      }
    };
    measure();
    const onChapterUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<ChapterTranslationUpdate>)?.detail;
      if (
        detail
        && detail.bookId === job.bookId
        && detail.language === job.targetLanguage
        && (detail.packId || DEFAULT_TRANSLATION_PACK_ID) === (job.translationPackId || DEFAULT_TRANSLATION_PACK_ID)
      ) {
        measure();
      }
    };
    window.addEventListener('plip:library-synced', measure);
    window.addEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, onChapterUpdated);
    return () => {
      active = false;
      window.removeEventListener('plip:library-synced', measure);
      window.removeEventListener(CHAPTER_TRANSLATION_UPDATED_EVENT, onChapterUpdated);
    };
  }, [job.bookId, job.completedChapters, job.kind, job.status, job.targetLanguage, job.totalBytes, job.translationPackId]);

  const isThisDownloading = Boolean(job.audiobookPackId && downloadingPackId === job.audiobookPackId);
  const statusText = jobStatusLabel(job, {
    live,
    localPack,
    isDownloading: isThisDownloading,
    downloadProgress,
    block,
    resultOnDevice,
    onDesktop: isDesktop,
  });

  const statusShowsChapterProgress =
    job.status === 'running'
    || job.status === 'paused'
    || isThisDownloading
    || Boolean(live?.message);

  const metaParts = (() => {
    if (job.kind === 'book_audiobook') {
      const parts = describeAudiobookParams({
        language: job.audiobookLanguage ?? localPack?.language ?? null,
        engine: localPack?.engine ?? job.audiobookEngine,
        voiceLabel: localPack?.voiceLabel ?? job.audiobookVoiceLabel,
        voice: localPack?.voice ?? job.audiobookVoice,
        quality: localPack?.quality ?? job.audiobookQuality,
      });
      if (!statusShowsChapterProgress) {
        const done = Math.max(
          countChaptersInRanges(live?.availableChapters),
          localPack?.downloadedChapters.length ?? 0,
          job.completedChapters ?? 0,
        );
        const total = Math.max(live?.totalChapters ?? 0, job.totalChapters ?? 0, localPack?.totalChapters ?? 0, done);
        if (total > 0 && done > 0) {
          parts.push(
            done >= total
              ? translate('{count} 章', { count: total })
              : translate('{done}/{total} 章', { done, total }),
          );
        }
      }
      return parts;
    }
    if (job.kind === 'book_translation') {
      const parts = describeTranslationParams({
        language: job.targetLanguage,
        engine: job.translationEngine,
        model: job.translationModel,
        glossaryCount: job.translationGlossaryCount,
      });
      if (!statusShowsChapterProgress) {
        const done = Math.max(measuredChapters ?? 0, job.completedChapters ?? 0);
        const total = Math.max(job.totalChapters ?? 0, done);
        if (total > 0 && done > 0) {
          parts.push(
            done >= total
              ? translate('{count} 章', { count: total })
              : translate('{done}/{total} 章', { done, total }),
          );
        }
      }
      return parts;
    }
    if (job.kind === 'youtube_transcript') {
      const statusShowsCues = job.status === 'done' && resultOnDevice;
      return [
        translate('语音识别'),
        ...(!statusShowsCues && job.cueCount ? [translate('{count} 句字幕', { count: job.cueCount })] : []),
      ];
    }
    return [];
  })();

  const sizeBadge = (() => {
    if (job.kind === 'book_audiobook') {
      const remoteBytes = Math.max(live?.totalBytes ?? 0, job.totalBytes ?? 0, localPack?.totalBytes ?? 0);
      const localBytes = localPack?.localBytes ?? 0;
      if (!isDesktop && localBytes > 0 && remoteBytes > localBytes) {
        return translate('本机 {local} / 共 {total}', {
          local: formatResourceBytes(localBytes),
          total: formatResourceBytes(remoteBytes),
        });
      }
      const best = Math.max(localBytes, remoteBytes);
      return best > 0 ? formatResourceBytes(best) : '';
    }
    const best = Math.max(live?.totalBytes ?? 0, job.totalBytes ?? 0, measuredBytes ?? 0);
    return best > 0 ? formatResourceBytes(best) : '';
  })();

  const liveReadyAudiobookChapters = Math.max(
    countChaptersInRanges(live?.availableChapters),
    job.completedChapters ?? 0,
    localPack?.availableChapters.length ?? 0,
  );
  const downloadedAudiobookChapters = localPack?.downloadedChapters.length ?? 0;
  const totalAudiobookChapters = Math.max(
    live?.totalChapters ?? 0,
    job.totalChapters ?? 0,
    localPack?.totalChapters ?? 0,
    liveReadyAudiobookChapters,
  );
  const canDownloadPartialPack = Boolean(
    isNative &&
    !isDesktop &&
    job.kind === 'book_audiobook' &&
    job.status === 'running' &&
    job.audiobookPackId &&
    onDownloadPack &&
    liveReadyAudiobookChapters > downloadedAudiobookChapters,
  );
  const canDownloadPack =
    isNative &&
    job.kind === 'book_audiobook' &&
    job.status === 'done' &&
    Boolean(job.audiobookPackId) &&
    !localPack?.complete;
  // A running job is cancelled first, so the desktop stops before the row goes.
  // Everything else can leave the list directly.
  const canRemove = Boolean(onRemove) && job.status !== 'running';
  // Actions sit on their own row under the title so phone screens never
  // squeeze the book name or the buttons.
  const canOpenBook = Boolean(onOpenBook && job.bookId);
  const hasRowActions =
    canOpenBook ||
    isActive ||
    (!hideRetry && (job.status === 'failed' || job.status === 'cancelled')) ||
    canRemove ||
    Boolean(canDownloadPack && job.audiobookPackId && (onDownloadPack || onClearPack));

  const metaLine = metaParts.join(' · ');

  const handlePauseTranslation = () => {
    void pauseDesktopComputeJob(job.id);
    if (isDesktop && wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
      void loadDesktopComputeJobs().then((store) => {
        const otherRunning = store.jobs.some(
          (item) => item.kind === 'book_translation' && item.status === 'running' && item.id !== job.id,
        );
        if (!otherRunning) void cancelLocalMt({ unload: true });
      }).catch(() => {});
    }
  };

  const handleCancelJob = () => {
    if (job.kind === 'book_translation' && job.status === 'running') {
      void cancelDesktopComputeJob(job.id);
      if (isDesktop && wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
        void loadDesktopComputeJobs().then((store) => {
          const otherRunning = store.jobs.some(
            (item) => item.kind === 'book_translation' && item.status === 'running' && item.id !== job.id,
          );
          if (!otherRunning) void cancelLocalMt({ unload: true });
        }).catch(() => {});
      }
      return;
    }
    if (isDesktop && job.kind === 'book_audiobook' && job.audiobookPackId) {
      void cancelOfflineAudiobookBuild(job.audiobookPackId);
    }
    void cancelDesktopComputeJob(job.id);
  };

  if (variant === 'page') {
    const { tone, Icon } = kindIconSpec(job.kind);
    const showProgress = Boolean(live || job.status === 'running' || job.status === 'paused');
    const ratio = jobProgressRatio(job, live);
    const dotState: 'busy' | 'ok' | 'danger' | 'idle' =
      isThisDownloading || live || job.status === 'running'
        ? 'busy'
        : job.status === 'done'
          ? 'ok'
          : job.status === 'failed'
            ? 'danger'
            : 'idle';
    const dotText = (() => {
      if (isThisDownloading) {
        if (downloadProgress && downloadProgress.total > 0) {
          const pct = Math.round((downloadProgress.completed / downloadProgress.total) * 100);
          return `${translate('下载中…')} · ${pct}%`;
        }
        return translate('下载中…');
      }
      if (live || job.status === 'running') return `${translate('进行中')} · ${ratio}%`;
      if (job.status === 'paused') return `${translate('已暂停')} · ${ratio}%`;
      if (job.status === 'done') return translate('已完成');
      if (job.status === 'cancelled') return translate('已取消');
      if (job.status === 'failed') return translate('没有成功');
      return translate('等待处理');
    })();

    const detailSegment = (() => {
      if (isThisDownloading) return statusText;
      if (job.status === 'failed') {
        const errText = presentJobError(job.error);
        return errText === translate('没有成功') ? '' : errText;
      }
      if (job.status === 'pending') return block ? statusText : '';
      if (live?.message) return live.message;
      if (job.status === 'running' && job.totalChapters) {
        return translate('{done}/{total} 章', {
          done: job.completedChapters ?? 0,
          total: job.totalChapters,
        });
      }
      if (job.status === 'paused' && job.totalChapters) {
        return translate('{done}/{total} 章', {
          done: job.completedChapters ?? 0,
          total: job.totalChapters,
        });
      }
      if (job.status === 'done') {
        if (job.kind === 'book_audiobook') {
          return localPack?.complete
            ? ''
            : statusText;
        }
        if (!resultOnDevice) return statusText;
        if (job.kind === 'youtube_transcript' && job.cueCount) {
          return translate('{count} 句字幕', { count: job.cueCount });
        }
      }
      return '';
    })();

    const suppressSizeDuplicate = Boolean(
      job.status === 'done' && job.kind === 'book_audiobook' && !localPack?.complete && detailSegment,
    );
    const unifiedMeta = [
      kindBadgeLabel(job.kind),
      ...metaParts,
      detailSegment,
      suppressSizeDuplicate ? '' : sizeBadge,
    ].filter(Boolean).join(' · ');

    const slashActions: ReactNode[] = [];
    if (canOpenBook) {
      slashActions.push(
        <button
          key="open"
          type="button"
          onClick={() => onOpenBook?.(job.bookId)}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="primary"
        >
          {translate('阅读')}
        </button>,
      );
    }
    if (isActive && job.kind === 'book_translation' && job.status === 'running') {
      slashActions.push(
        <button
          key="pause"
          type="button"
          onClick={handlePauseTranslation}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="muted"
        >
          {translate('暂停')}
        </button>,
      );
      slashActions.push(
        <button
          key="cancel"
          type="button"
          onClick={handleCancelJob}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="danger"
        >
          {translate('取消')}
        </button>,
      );
    } else if (isActive) {
      slashActions.push(
        <button
          key="cancel"
          type="button"
          onClick={handleCancelJob}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="danger"
        >
          {translate('取消')}
        </button>,
      );
    } else if (job.status === 'paused' && !canRemove && job.kind === 'book_translation') {
      slashActions.push(
        <button
          key="cancel"
          type="button"
          onClick={() => void cancelDesktopComputeJob(job.id)}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="danger"
        >
          {translate('取消')}
        </button>,
      );
    }
    if (canRemove) {
      slashActions.push(
        <button
          key="remove"
          type="button"
          onClick={() => onRemove?.(job.id)}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="muted"
        >
          {translate('删除记录')}
        </button>,
      );
    }
    if (canDownloadPack && job.audiobookPackId && onClearPack) {
      slashActions.push(
        <button
          key="clear"
          type="button"
          disabled={Boolean(downloadingPackId)}
          onClick={() => onClearPack(job.audiobookPackId!)}
          className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
          data-tone="muted"
        >
          {translate('清理')}
        </button>,
      );
    }

    const primaryPill = (() => {
      if (canDownloadPartialPack && job.audiobookPackId && onDownloadPack) {
        return (
          <button
            type="button"
            disabled={Boolean(downloadingPackId)}
            onClick={() => onDownloadPack(job.audiobookPackId!)}
            className="plip-press-control plip-nav-hit plip-control-xs relative inline-flex shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-accent-soft-solid)] px-2.5 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)] disabled:opacity-50"
          >
            {isThisDownloading
              ? translate('下载中…')
              : translate('下载已生成（{ready}/{total}）', {
                  ready: liveReadyAudiobookChapters,
                  total: totalAudiobookChapters,
                })}
          </button>
        );
      }
      if (job.status === 'paused' && (job.kind === 'book_translation' || job.kind === 'book_audiobook')) {
        return (
          <button
            type="button"
            onClick={() => void retryDesktopComputeJob(job.id)}
            className="plip-press-control plip-nav-hit plip-control-xs relative inline-flex shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-accent-soft-solid)] px-2.5 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]"
          >
            {translate(job.kind === 'book_audiobook' ? '继续生成' : '继续翻译')}
          </button>
        );
      }
      if (!hideRetry && (job.status === 'failed' || job.status === 'cancelled')) {
        return (
          <button
            type="button"
            onClick={() => void retryDesktopComputeJob(job.id)}
            className="plip-press-control plip-nav-hit plip-control-xs relative inline-flex shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-accent-soft-solid)] px-2.5 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]"
          >
            {translate('重试')}
          </button>
        );
      }
      if (canDownloadPack && job.audiobookPackId && onDownloadPack) {
        return (
          <button
            type="button"
            disabled={Boolean(downloadingPackId)}
            onClick={() => onDownloadPack(job.audiobookPackId!)}
            className="plip-press-control plip-nav-hit plip-control-xs relative inline-flex shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-accent-soft-solid)] px-2.5 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)] disabled:opacity-50"
          >
            {isThisDownloading ? translate('下载中…') : translate('离线下载')}
          </button>
        );
      }
      return null;
    })();

    return (
      <div className="plip-set-task">
        <span className="plip-set-app-ico" data-tone={tone} aria-hidden="true">
          <Icon className="size-full" />
        </span>

        <div className="plip-set-task-main">
          <div className="flex min-w-0 items-center gap-x-2">
            <span
              title={job.bookTitle || job.bookId}
              className="min-w-0 truncate text-[12.5px] font-medium text-[var(--plip-ink)]"
            >
              {job.bookTitle || job.bookId}
            </span>
            <span className="plip-set-dot shrink-0 tabular-nums" data-state={dotState}>
              {dotText}
            </span>
          </div>
          {unifiedMeta && (
            <p className="text-[11.5px] leading-[1.45] tabular-nums text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
              {unifiedMeta}
            </p>
          )}
          {showProgress && (
            <div className="plip-set-prog mt-1 max-w-[320px]">
              <div style={{ width: `${ratio}%` }} />
            </div>
          )}
        </div>

        {(slashActions.length > 0 || primaryPill) && (
          <div className="plip-set-task-act">
            {slashActions.length > 0 && (
              <div className="flex flex-wrap items-center justify-end gap-2">
                {slashActions.map((node, index) => (
                  <span key={index} className="inline-flex items-center gap-2">
                    {index > 0 && <span className="plip-slash" aria-hidden="true">/</span>}
                    {node}
                  </span>
                ))}
              </div>
            )}
            {primaryPill}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1 py-1.5 text-xs">
      <div className="flex min-w-0 items-baseline gap-x-1.5">
        <span className={`shrink-0 text-[11px] font-medium tracking-wide ${kindBadgeClass(job.kind)}`}>
          {kindBadgeLabel(job.kind)}
        </span>
        <span
          title={job.bookTitle || job.bookId}
          className="min-w-0 truncate font-medium text-[var(--plip-ink)]"
        >
          {job.bookTitle || job.bookId}
        </span>
        {sizeBadge && (
          <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
            {sizeBadge}
          </span>
        )}
      </div>

      {metaLine && (
        <p className="text-[11px] leading-relaxed tabular-nums text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
          {metaLine}
        </p>
      )}

      <div className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
        {statusText}
      </div>

      {(live || job.status === 'running' || job.status === 'paused') && (
        <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1.5">
          <div className="flex min-w-[6.5rem] flex-1 items-center gap-2">
            <div className="plip-set-prog min-w-0 flex-1">
              <div
                style={{ width: `${jobProgressRatio(job, live)}%` }}
              />
            </div>
            <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
              {jobProgressRatio(job, live)}%
            </span>
          </div>
          <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1 empty:hidden">
            {canOpenBook && (
              <button
                type="button"
                onClick={() => onOpenBook?.(job.bookId)}
                className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
              >
                {translate('阅读')}
              </button>
            )}
            {canDownloadPartialPack && job.audiobookPackId && onDownloadPack && (
              <button
                type="button"
                disabled={Boolean(downloadingPackId)}
                onClick={() => onDownloadPack(job.audiobookPackId!)}
                data-variant="primary"
                data-size="xs"
                className="plip-btn plip-press-control"
              >
                {isThisDownloading
                  ? translate('下载中…')
                  : translate('下载已生成（{ready}/{total}）', {
                      ready: liveReadyAudiobookChapters,
                      total: totalAudiobookChapters,
                    })}
              </button>
            )}
            {job.status === 'paused' && (job.kind === 'book_translation' || job.kind === 'book_audiobook') && (
              <button
                type="button"
                onClick={() => void retryDesktopComputeJob(job.id)}
                className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-accent-soft-solid)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]"
              >
                {translate(job.kind === 'book_audiobook' ? '继续生成' : '继续翻译')}
              </button>
            )}
            {job.status === 'paused' && canRemove && (
              <button
                type="button"
                onClick={() => onRemove?.(job.id)}
                className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] px-2 text-[11px] font-medium text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
              >
                {translate('删除记录')}
              </button>
            )}
            {job.status === 'paused' && !canRemove && job.kind === 'book_translation' && (
              <button
                type="button"
                onClick={() => void cancelDesktopComputeJob(job.id)}
                className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
              >
                {translate('取消')}
              </button>
            )}
            {isActive && job.kind === 'book_translation' && job.status === 'running' ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    void pauseDesktopComputeJob(job.id);
                    if (isDesktop && wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
                      void loadDesktopComputeJobs().then((store) => {
                        const otherRunning = store.jobs.some(
                          (item) => item.kind === 'book_translation' && item.status === 'running' && item.id !== job.id,
                        );
                        if (!otherRunning) void cancelLocalMt({ unload: true });
                      }).catch(() => {});
                    }
                  }}
                  className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
                >
                  {translate('暂停')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void cancelDesktopComputeJob(job.id);
                    if (isDesktop && wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
                      void loadDesktopComputeJobs().then((store) => {
                        const otherRunning = store.jobs.some(
                          (item) => item.kind === 'book_translation' && item.status === 'running' && item.id !== job.id,
                        );
                        if (!otherRunning) void cancelLocalMt({ unload: true });
                      }).catch(() => {});
                    }
                  }}
                  className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
                >
                  {translate('取消')}
                </button>
              </>
            ) : isActive && (
              <button
                type="button"
                onClick={() => {
                  if (isDesktop && job.kind === 'book_audiobook' && job.audiobookPackId) {
                    void cancelOfflineAudiobookBuild(job.audiobookPackId);
                  }
                  void cancelDesktopComputeJob(job.id);
                }}
                className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
              >
                {translate('取消')}
              </button>
            )}
          </div>
        </div>
      )}

      {hasRowActions && !(live || job.status === 'running' || job.status === 'paused') && (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {canOpenBook && (
            <button
              type="button"
              onClick={() => onOpenBook?.(job.bookId)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
            >
              {translate('阅读')}
            </button>
          )}
          {canRemove && (
            <button
              type="button"
              onClick={() => onRemove?.(job.id)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] px-2 text-[11px] font-medium text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              {translate('删除记录')}
            </button>
          )}
          {isActive && (
            <button
              type="button"
              onClick={() => {
                if (isDesktop && job.kind === 'book_audiobook' && job.audiobookPackId) {
                  void cancelOfflineAudiobookBuild(job.audiobookPackId);
                }
                void cancelDesktopComputeJob(job.id);
              }}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
            >
              {translate('取消')}
            </button>
          )}
          {!hideRetry && (job.status === 'failed' || job.status === 'cancelled') && (
            <button
              type="button"
              onClick={() => void retryDesktopComputeJob(job.id)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-accent-soft-solid)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]"
            >
              {translate('重试')}
            </button>
          )}
          {canDownloadPack && job.audiobookPackId && onClearPack && (
            <button
              type="button"
              disabled={Boolean(downloadingPackId)}
              onClick={() => onClearPack(job.audiobookPackId!)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)] disabled:opacity-50"
            >
              {translate('清理')}
            </button>
          )}
          {canDownloadPack && job.audiobookPackId && onDownloadPack && (
            <button
              type="button"
              disabled={Boolean(downloadingPackId)}
              onClick={() => onDownloadPack(job.audiobookPackId!)}
              data-variant="primary"
              data-size="xs"
              className="plip-btn plip-press-control"
            >
              {isThisDownloading ? translate('下载中…') : translate('离线下载')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
