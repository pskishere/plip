import { useEffect, useState } from 'react';
import { translate } from '../../lib/i18n';
import {
  cancelDesktopComputeJob,
  DESKTOP_JOBS_CHANGED_EVENT,
  loadDesktopComputeJobs,
  retryDesktopComputeJob,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import { useDeviceBusState } from '../../lib/media/deviceEventBus';
import {
  cancelOfflineAudiobookBuild,
  formatPackBytes,
  type LocalAudiobookPackSummary,
  type OfflineAudiobookDownloadProgress,
} from '../../lib/audio/offlineAudiobook';

// The same job row travels three journeys: inside the profile's task section,
// inside the desktop tray, and (via the completion announcer) it sets the
// wording for the toast a phone shows when a job finishes. Keeping one row
// here means one vocabulary for all of them.

export function kindBadgeLabel(kind: DesktopComputeJob['kind']): string {
  switch (kind) {
    case 'youtube_transcript':
      return translate('字幕');
    case 'book_translation':
      return translate('整书翻译');
    case 'book_audiobook':
      return translate('离线语音');
  }
}

export function jobStatusLabel(
  job: DesktopComputeJob,
  context: {
    live?: { message?: string };
    localPack?: LocalAudiobookPackSummary;
    isDownloading?: boolean;
    downloadProgress?: OfflineAudiobookDownloadProgress | null;
  } = {},
): string {
  const { live, localPack, isDownloading, downloadProgress } = context;
  if (isDownloading && downloadProgress && downloadProgress.total > 0) {
    return translate('正在下载离线语音（{completed}/{total} 章）…', {
      completed: downloadProgress.completed,
      total: downloadProgress.total,
    });
  }
  if (live?.message) return live.message;
  switch (job.status) {
    case 'pending':
      return translate('等待电脑开始处理…');
    case 'running':
      return job.totalChapters
        ? translate('电脑正在处理（{completed}/{total} 章）…', {
            completed: job.completedChapters ?? 0,
            total: job.totalChapters,
          })
        : translate('电脑正在处理…');
    case 'done':
      if (job.kind === 'book_audiobook') {
        return localPack?.complete
          ? translate('已离线下载 · {size}', { size: formatPackBytes(localPack.localBytes) })
          : translate('电脑已生成（{size}），可以下载到本机', { size: formatPackBytes(job.totalBytes) });
      }
      if (job.kind === 'youtube_transcript') {
        return translate('已完成（{count} 句字幕）', { count: job.cueCount ?? 0 });
      }
      return translate('已完成并同步至本机，可离线阅读');
    case 'cancelled':
      return translate('已取消');
    default:
      return job.error || translate('执行失败');
  }
}

export function jobProgressRatio(
  job: DesktopComputeJob,
  live?: { progress: number },
): number {
  return Math.max(
    6,
    Math.round(
      (live
        ? live.progress
        : job.totalChapters
          ? (job.completedChapters ?? 0) / job.totalChapters
          : 0.1) * 100,
    ),
  );
}

export function isJobActive(
  job: DesktopComputeJob,
  live?: unknown,
): boolean {
  return job.status === 'pending' || job.status === 'running' || Boolean(live);
}

interface DesktopJobRowProps {
  job: DesktopComputeJob;
  isDesktop: boolean;
  isNative: boolean;
  localPack?: LocalAudiobookPackSummary;
  downloadingPackId?: string | null;
  downloadProgress?: OfflineAudiobookDownloadProgress | null;
  onDownloadPack?: (packId: string) => void;
  /** Shows a remove button on finished jobs when the list lets readers tidy up. */
  onRemove?: (jobId: string) => void;
  /** Hides the retry button when the tray wants its own layout. */
  hideRetry?: boolean;
}

export function DesktopJobRow({
  job,
  isDesktop,
  isNative,
  localPack,
  downloadingPackId,
  downloadProgress,
  onDownloadPack,
  onRemove,
  hideRetry,
}: DesktopJobRowProps) {
  const deviceBus = useDeviceBusState();
  const live = deviceBus.jobProgress[job.id];
  const isActive = isJobActive(job, live);
  const canDownloadPack =
    isNative &&
    job.kind === 'book_audiobook' &&
    job.status === 'done' &&
    Boolean(job.audiobookPackId) &&
    !localPack?.complete;
  const isThisDownloading = Boolean(job.audiobookPackId && downloadingPackId === job.audiobookPackId);
  const isFinished = job.status === 'done' || job.status === 'failed' || job.status === 'cancelled';
  // On narrow phone screens the badges + buttons must not squeeze the book
  // title: stack the action buttons under the title when they can't fit.
  const hasRowActions =
    isActive ||
    (!hideRetry && (job.status === 'failed' || job.status === 'cancelled')) ||
    Boolean(onRemove && isFinished) ||
    Boolean(canDownloadPack && job.audiobookPackId && onDownloadPack);

  return (
    <div className="space-y-1.5 py-2 text-xs">
      <div className={hasRowActions ? 'flex flex-wrap items-center gap-x-2 gap-y-1' : 'flex items-center justify-between gap-2'}>
        <div className="min-w-0 flex-1 basis-0 flex items-center gap-1.5">
          <span className="shrink-0 text-[10px] font-medium tracking-wide text-[var(--plip-ink-muted)]">
            {kindBadgeLabel(job.kind)}
          </span>
          <span className="truncate font-medium text-[var(--plip-ink)]">
            {job.bookTitle || job.bookId}
          </span>
        </div>
        {hasRowActions && (
          <div className="flex shrink-0 items-center gap-1.5">
          {isActive && (
            <button
              type="button"
              onClick={() => {
                if (isDesktop && job.kind === 'book_audiobook' && job.audiobookPackId) {
                  void cancelOfflineAudiobookBuild(job.audiobookPackId);
                }
                void cancelDesktopComputeJob(job.id);
              }}
              className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              {translate('取消')}
            </button>
          )}
          {!hideRetry && (job.status === 'failed' || job.status === 'cancelled') && (
            <button
              type="button"
              onClick={() => void retryDesktopComputeJob(job.id)}
              className="cursor-pointer rounded-md bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-accent)]"
            >
              {translate('重试')}
            </button>
          )}
          {canDownloadPack && job.audiobookPackId && onDownloadPack && (
            <button
              type="button"
              disabled={Boolean(downloadingPackId)}
              onClick={() => onDownloadPack(job.audiobookPackId!)}
              className="cursor-pointer rounded-md bg-[var(--plip-accent)] px-2 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
            >
              {isThisDownloading ? translate('下载中…') : translate('离线下载')}
            </button>
          )}
          {onRemove && isFinished && (
            <button
              type="button"
              onClick={() => onRemove(job.id)}
              className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              {translate('移除记录')}
            </button>
          )}
          </div>
        )}
      </div>

      <div className="text-[11px] text-[var(--plip-ink-soft)]">
        {jobStatusLabel(job, { live, localPack, isDownloading: isThisDownloading, downloadProgress })}
      </div>

      {(live || job.status === 'running') && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
          <div
            className="h-full rounded-full bg-[var(--plip-accent)] transition-all duration-300"
            style={{ width: `${jobProgressRatio(job, live)}%` }}
          />
        </div>
      )}
    </div>
  );
}

// The tray lives in the corner of a desktop window and only shows itself when
// there is something to report: an active job, a recent completion, or a
// recent failure. The announcer in the main app consumes the same store to
// raise toasts, so a phone never has to guess what its computer did.

interface DesktopTasksTrayProps {
  cloudConnected: boolean;
  onOpenProfile?: () => void;
  /** Set when the update notice occupies the same corner. */
  offsetForNotice?: boolean;
}

const TRAY_FINISHED_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * The one line the tray shows when it is closed.
 *
 * A tray that only says "one task" leaves the reader guessing. The desktop
 * is busy with something they asked for, so the collapsed tray names it:
 * what kind of work, for which book, and how far along it is.
 */
export function trayHeadline(
  jobs: DesktopComputeJob[],
  live: Record<string, { progress: number; message?: string }>,
): { label: string; detail: string; ratio: number } | null {
  const active = jobs.filter((job) => job.status === 'running' || job.status === 'pending');
  if (active.length === 0) return null;
  const job = active[0];
  const progress = live[job.id];
  const kind = kindBadgeLabel(job.kind);
  const title = job.bookTitle || job.bookId;
  const label =
    active.length > 1
      ? translate('电脑正在处理 {count} 件事', { count: active.length })
      : translate('{kind}：{title}', { kind, title });
  const detail = progress?.message
    ? progress.message
    : job.status === 'pending'
      ? translate('等待开始…')
      : jobStatusLabel(job, { live: progress });
  return { label, detail, ratio: jobProgressRatio(job, progress) };
}

export function DesktopTasksTray({ cloudConnected, onOpenProfile, offsetForNotice }: DesktopTasksTrayProps) {
  const [open, setOpen] = useState(false);
  const [dismissedAt, setDismissedAt] = useState(0);
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const deviceBus = useDeviceBusState();
  useTrayJobs(setJobs);

  const visibleJobs = jobs
    .filter(
      (job) =>
        job.status === 'pending' ||
        job.status === 'running' ||
        ((job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') &&
          Date.now() - job.updatedAt < TRAY_FINISHED_WINDOW_MS),
    )
    .slice(0, 8);
  if (!cloudConnected || visibleJobs.length === 0 || Date.now() < dismissedAt) return null;

  const activeCount = visibleJobs.filter((job) => job.status === 'pending' || job.status === 'running').length;
  const headline = trayHeadline(visibleJobs, deviceBus.jobProgress);

  return (
    <div
      dir="auto"
      className={`fixed bottom-[calc(12px+env(safe-area-inset-bottom,0px))] right-[calc(12px+env(safe-area-inset-right,0px))] z-[60] pointer-fine:bottom-4${offsetForNotice ? ' pointer-fine:bottom-[124px]' : ''}`}
    >
      {open ? (
        <div className="w-[min(320px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-[var(--plip-border)] bg-[var(--plip-surface)] shadow-[var(--plip-shadow-lg)]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--plip-border)] px-3 py-2">
            <p className="text-[12px] font-medium text-[var(--plip-ink)]">
              {translate('电脑上的任务')}
            </p>
            <div className="flex items-center gap-1">
              {onOpenProfile && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenProfile();
                  }}
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
                >
                  {translate('查看全部')}
                </button>
              )}
              <button
                type="button"
                aria-label={translate('清除已完成的记录')}
                title={translate('清除已完成的记录')}
                onClick={() => setDismissedAt(Date.now() + TRAY_FINISHED_WINDOW_MS + 60_000)}
                className="cursor-pointer rounded-md p-0.5 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M2.5 2.5l7 7M9.5 2.5l-7 7"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </div>
          </div>
          <div className="max-h-[40vh] overflow-y-auto overscroll-contain px-3">
            {visibleJobs.map((job) => (
              <div key={job.id} className="border-t border-[var(--plip-border)] first:border-t-0">
                <DesktopJobRow job={job} isDesktop isNative={false} />
              </div>
            ))}
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="flex w-[min(300px,calc(100vw-32px))] cursor-pointer flex-col gap-1.5 rounded-2xl border border-[var(--plip-border)] bg-[var(--plip-surface)] px-3 py-2 text-left shadow-[var(--plip-shadow-lg)]"
        >
          <div className="flex items-center gap-2">
            <span
              className={`size-2 shrink-0 rounded-full ${activeCount > 0 ? 'animate-pulse bg-[var(--plip-accent)]' : 'bg-emerald-500'}`}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--plip-ink)]">
              {headline?.label ?? translate('电脑上的任务有更新')}
            </span>
          </div>
          {headline && (
            <>
              <span className="truncate pl-4 text-[11px] text-[var(--plip-ink-soft)]">
                {headline.detail}
              </span>
              <span className="ml-4 block h-1 w-[calc(100%-1rem)] overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                <span
                  className="block h-full rounded-full bg-[var(--plip-accent)] transition-all duration-300"
                  style={{ width: `${headline.ratio}%` }}
                />
              </span>
            </>
          )}
        </button>
      )}
    </div>
  );
}

// Subscribes the tray to the shared job store events. Kept as its own hook so
// the tray component above stays a pure render target.
function useTrayJobs(setJobs: (jobs: DesktopComputeJob[]) => void) {
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void loadDesktopComputeJobs()
        .then((store) => { if (active) setJobs(store.jobs); })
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
  }, [setJobs]);
}