import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import {
  cancelDesktopComputeJob,
  pauseDesktopComputeJob,
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  desktopTextResultIsLocal,
  loadDesktopComputeJobs,
  retryDesktopComputeJob,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import {
  compareDesktopTaskOrder,
  DESKTOP_SHELF_CHECKED_EVENT,
  DESKTOP_TRAY_SEEN_STORAGE_KEY,
  isListedDesktopTask,
  jobBlockReason,
  jobCountsAsInProgress,
  jobsWaitingForShelf,
  type JobBlockReason,
  type QueueBook,
} from '../../lib/media/desktopWorkerPolicy';
import {
  getInstalledExternalPluginIdsSync,
  useInstalledExternalPlugins,
} from '../../lib/native/externalPluginBridge';
import { useDeviceBusState, useLiveJobProgress } from '../../lib/media/deviceEventBus';
import { getAllBooks } from '../../lib/storage/db';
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

function kindBadgeLabel(kind: DesktopComputeJob['kind']): string {
  switch (kind) {
    case 'youtube_transcript':
      return translate('字幕');
    case 'youtube_download':
      return translate('下载视频');
    case 'book_translation':
      return translate('整书翻译');
    case 'book_audiobook':
      return translate('离线语音');
  }
}

/** Each task kind keeps its own color so a mixed list can be scanned. */
function kindBadgeClass(kind: DesktopComputeJob['kind']): string {
  switch (kind) {
    case 'book_translation':
      return 'text-[var(--plip-task-translation)]';
    case 'book_audiobook':
      return 'text-[var(--plip-task-audio)]';
    case 'youtube_transcript':
      return 'text-[var(--plip-task-caption)]';
    case 'youtube_download':
      return 'text-[var(--plip-task-download)]';
  }
}

export function jobStatusLabel(
  job: DesktopComputeJob,
  context: {
    live?: { message?: string };
    localPack?: LocalAudiobookPackSummary;
    isDownloading?: boolean;
    downloadProgress?: OfflineAudiobookDownloadProgress | null;
    /** Set when this pending job will not be claimed. */
    block?: JobBlockReason | null;
    /** Finished translation or transcript is already stored here. */
    resultOnDevice?: boolean;
    /** This device is the computer that runs the queue. Phones only wait. */
    onDesktop?: boolean;
  } = {},
): string {
  const { live, localPack, isDownloading, downloadProgress, block, resultOnDevice, onDesktop = true } = context;
  if (isDownloading && downloadProgress && downloadProgress.total > 0) {
    return translate('正在下载离线语音（{completed}/{total} 章）…', {
      completed: downloadProgress.completed,
      total: downloadProgress.total,
    });
  }
  if (live?.message) return live.message;
  switch (job.status) {
    case 'pending':
      if (block === 'ephemeral') return translate('网页内容在这台设备上翻译，不会交给桌面');
      if (block === 'missing-book') return translate('这本书不在电脑，不会处理');
      if (block === 'plugin-missing') return translate('缺少对应插件，重装后自动恢复');
      if (!onDesktop) return translate('等待处理');
      return translate('等待桌面端开始处理…');
    case 'running':
      return job.totalChapters
        ? translate('桌面端正在处理（{completed}/{total} 章）…', {
            completed: job.completedChapters ?? 0,
            total: job.totalChapters,
          })
        : translate('桌面端正在处理…');
    case 'done':
      if (job.kind === 'youtube_download') return translate('桌面端已下载视频');
      if (job.kind === 'book_audiobook') {
        return localPack?.complete
          ? translate('已离线下载 · {size}', { size: formatPackBytes(localPack.localBytes) })
          : translate('桌面端已生成（{size}），可下载到本机', { size: formatPackBytes(job.totalBytes) });
      }
      if (!resultOnDevice) return translate('桌面端已完成，正在同步到本机');
      if (job.kind === 'youtube_transcript') {
        return translate('已完成（{count} 句字幕）', { count: job.cueCount ?? 0 });
      }
      return translate('已完成');
    case 'paused':
      return job.totalChapters
        ? translate('已暂停（{completed}/{total} 章）', {
            completed: job.completedChapters ?? 0,
            total: job.totalChapters,
          })
        : translate('已暂停');
    case 'cancelled':
      return translate('已取消');
    default:
      return presentJobError(job.error);
  }
}

export function presentJobError(error: string | undefined): string {
  if (error === 'same') return translate('这本书已经是目标语言，不用翻译。');
  if (error === 'unknown') return translate('没能识别这本书的语言。');
  if (error?.includes('hint?.trim')) return translate('这本书的语言信息有问题，翻译没有开始。');
  return error || translate('没有成功');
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

function isJobActive(
  job: DesktopComputeJob,
  live?: unknown,
): boolean {
  return job.status === 'pending' || job.status === 'running' || Boolean(live);
}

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
}: DesktopJobRowProps) {
  const live = useLiveJobProgress(job.id);
  const externalPlugins = useInstalledExternalPlugins();
  const installedPluginIds = externalPlugins.length > 0 ? new Set(externalPlugins.map((p) => p.id)) : getInstalledExternalPluginIdsSync();
  const isActive = isJobActive(job, live);
  const block = job.status === 'pending' ? jobBlockReason(job, isDesktop ? libraryBooks : null, installedPluginIds) : null;
  const [resultOnDevice, setResultOnDevice] = useState(false);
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
  const canDownloadPack =
    isNative &&
    job.kind === 'book_audiobook' &&
    job.status === 'done' &&
    Boolean(job.audiobookPackId) &&
    !localPack?.complete;
  const isThisDownloading = Boolean(job.audiobookPackId && downloadingPackId === job.audiobookPackId);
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

  return (
    <div className="space-y-1 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className={`shrink-0 text-[10px] font-medium tracking-wide ${kindBadgeClass(job.kind)}`}>
          {kindBadgeLabel(job.kind)}
        </span>
        <span className="truncate font-medium text-[var(--plip-ink)]">
          {job.bookTitle || job.bookId}
        </span>
      </div>

      <div className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
        {jobStatusLabel(job, {
          live,
          localPack,
          isDownloading: isThisDownloading,
          downloadProgress,
          block,
          resultOnDevice,
          onDesktop: isDesktop,
        })}
      </div>

      {(live || job.status === 'running' || job.status === 'paused') && (
        <div className="flex w-full items-center gap-3">
          <div className="h-1 w-72 max-w-[58%] shrink-0 overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
            <div
              className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
              style={{ width: `${jobProgressRatio(job, live)}%` }}
            />
          </div>
          <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
            {jobProgressRatio(job, live)}%
          </span>
          {canOpenBook && (
            <button
              type="button"
              onClick={() => onOpenBook?.(job.bookId)}
              className="ml-auto inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-md px-1.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
            >
              {translate('阅读')}
            </button>
          )}
          {job.status === 'paused' && job.kind === 'book_translation' && (
            <button
              type="button"
              onClick={() => void retryDesktopComputeJob(job.id)}
              className={`${canOpenBook ? '' : 'ml-auto '}inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-md bg-[var(--plip-accent-soft)] px-2 text-[11px] font-medium text-[var(--plip-accent)]`}
            >
              {translate('继续翻译')}
            </button>
          )}
          {job.status === 'paused' && canRemove && (
            <button
              type="button"
              onClick={() => onRemove?.(job.id)}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-md px-1.5 text-[11px] font-medium text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              {translate('删除记录')}
            </button>
          )}
          {isActive && (
            <button
              type="button"
              onClick={() => {
                if (job.kind === 'book_translation' && job.status === 'running') {
                  void pauseDesktopComputeJob(job.id);
                  return;
                }
                if (isDesktop && job.kind === 'book_audiobook' && job.audiobookPackId) {
                  void cancelOfflineAudiobookBuild(job.audiobookPackId);
                }
                void cancelDesktopComputeJob(job.id);
              }}
              className={`${canOpenBook ? '' : 'ml-auto '}inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-md bg-[var(--plip-surface-muted)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]`}
            >
              {translate(job.kind === 'book_translation' && job.status === 'running' ? '暂停翻译' : '取消')}
            </button>
          )}
        </div>
      )}

      {hasRowActions && !(live || job.status === 'running' || job.status === 'paused') && (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {canOpenBook && (
            <button
              type="button"
              onClick={() => onOpenBook?.(job.bookId)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-md px-1.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
            >
              {translate('阅读')}
            </button>
          )}
          {canRemove && (
            <button
              type="button"
              onClick={() => onRemove?.(job.id)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-md px-1.5 text-[11px] font-medium text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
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
              className="inline-flex min-h-6 cursor-pointer items-center rounded-md bg-[var(--plip-surface-muted)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
            >
              {translate('取消')}
            </button>
          )}
          {!hideRetry && (job.status === 'failed' || job.status === 'cancelled') && (
            <button
              type="button"
              onClick={() => void retryDesktopComputeJob(job.id)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-md bg-[var(--plip-accent-soft)] px-2 text-[11px] font-medium text-[var(--plip-accent)]"
            >
              {translate('重试')}
            </button>
          )}
          {canDownloadPack && job.audiobookPackId && onClearPack && (
            <button
              type="button"
              disabled={Boolean(downloadingPackId)}
              onClick={() => onClearPack(job.audiobookPackId!)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-md bg-[var(--plip-surface-muted)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] disabled:opacity-50"
            >
              {translate('清理')}
            </button>
          )}
          {canDownloadPack && job.audiobookPackId && onDownloadPack && (
            <button
              type="button"
              disabled={Boolean(downloadingPackId)}
              onClick={() => onDownloadPack(job.audiobookPackId!)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-md bg-[var(--plip-accent)] px-2 text-[11px] font-medium text-white disabled:opacity-50"
            >
              {isThisDownloading ? translate('下载中…') : translate('离线下载')}
            </button>
          )}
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
const TRAY_POS_STORAGE_KEY = 'plip:desktop-tasks-tray-pos';
const TRAY_EDGE_GAP = 8;

interface TrayPosition {
  left: number;
  top: number;
}

function clampTrayPosition(left: number, top: number, width: number, height: number): TrayPosition {
  const maxLeft = Math.max(TRAY_EDGE_GAP, window.innerWidth - width - TRAY_EDGE_GAP);
  const maxTop = Math.max(TRAY_EDGE_GAP, window.innerHeight - height - TRAY_EDGE_GAP);
  return {
    left: Math.round(Math.max(TRAY_EDGE_GAP, Math.min(maxLeft, left))),
    top: Math.round(Math.max(TRAY_EDGE_GAP, Math.min(maxTop, top))),
  };
}

function readTrayPosition(): TrayPosition | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(TRAY_POS_STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<TrayPosition>;
    if (typeof data.left !== 'number' || typeof data.top !== 'number') return null;
    if (!Number.isFinite(data.left) || !Number.isFinite(data.top)) return null;
    return { left: data.left, top: data.top };
  } catch {
    return null;
  }
}

function writeTrayPosition(pos: TrayPosition): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(TRAY_POS_STORAGE_KEY, JSON.stringify(pos));
  } catch {
    // ignore quota errors
  }
}

/**
 * The one line the tray shows when it is closed.
 *
 * A tray that only says "one task" leaves the reader guessing. The desktop
 * is busy with something they asked for, so the collapsed tray names it:
 * what kind of work, for which book, and how far along it is.
 */
function trayHeadline(
  jobs: DesktopComputeJob[],
  live: Record<string, { progress: number; message?: string }>,
  books: QueueBook[] | null,
  installedPluginIds?: ReadonlySet<string>,
): { label: string; detail: string; ratio: number; working: boolean } | null {
  const active = jobs.filter((job) => jobCountsAsInProgress(job, books, installedPluginIds));
  if (active.length === 0) {
    const blocked = jobs.find((job) => job.status === 'pending' && jobBlockReason(job, books, installedPluginIds));
    if (blocked) {
      return {
        label: translate('有任务不会在这台电脑上处理'),
        detail: jobStatusLabel(blocked, { block: jobBlockReason(blocked, books, installedPluginIds) }),
        ratio: 0,
        working: false,
      };
    }
    // Finished work is not a new task. Name what ended, instead of "有更新".
    return finishedTrayHeadline(jobs);
  }
  const job = active[0];
  const progress = live[job.id];
  const kind = kindBadgeLabel(job.kind);
  const title = job.bookTitle || job.bookId;
  const label =
    active.length > 1
      ? translate('桌面端正在处理 {count} 项任务', { count: active.length })
      : translate('{kind}：{title}', { kind, title });
  const detail = progress?.message
    ? progress.message
    : job.status === 'pending'
      ? translate('等待开始…')
      : jobStatusLabel(job, { live: progress });
  return { label, detail, ratio: jobProgressRatio(job, progress), working: true };
}

function finishedJobHeadline(job: DesktopComputeJob): string {
  const kind = kindBadgeLabel(job.kind);
  const title = job.bookTitle || job.bookId;
  if (job.status === 'failed') return translate('{kind}没有成功：{title}', { kind, title });
  if (job.status === 'cancelled') return translate('{kind}已取消：{title}', { kind, title });
  return translate('{kind}已完成：{title}', { kind, title });
}

/** Collapsed tray line once nothing is still running. Null when nothing finished. */
function finishedTrayHeadline(
  jobs: DesktopComputeJob[],
): { label: string; detail: string; ratio: number; working: boolean } | null {
  const finished = jobs.filter(
    (job) => job.status === 'done' || job.status === 'failed' || job.status === 'cancelled',
  );
  if (finished.length === 0) return null;
  const latest = finished.reduce((best, job) => (job.updatedAt >= best.updatedAt ? job : best));
  const detail = latest.status === 'failed'
    ? presentJobError(latest.error)
    : latest.status === 'done' && latest.kind === 'youtube_transcript'
      ? translate('已完成（{count} 句字幕）', { count: latest.cueCount ?? 0 })
      : jobStatusLabel(latest);
  if (finished.length === 1) {
    return { label: finishedJobHeadline(latest), detail, ratio: 0, working: false };
  }
  const failed = finished.some((job) => job.status === 'failed');
  return {
    label: failed
      ? translate('{count} 项桌面任务已结束', { count: finished.length })
      : translate('{count} 项桌面任务已完成', { count: finished.length }),
    detail: finishedJobHeadline(latest),
    ratio: 0,
    working: false,
  };
}

const DESKTOP_TRAY_VISIBLE_KEY = 'plip:desktop-tasks-tray-visible';
export const DESKTOP_TRAY_VISIBLE_EVENT = 'plip:desktop-tray-visible-changed';

export function isDesktopTasksTrayEnabled(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return true;
  try {
    return window.localStorage.getItem(DESKTOP_TRAY_VISIBLE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setDesktopTasksTrayEnabled(enabled: boolean): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(DESKTOP_TRAY_VISIBLE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new Event(DESKTOP_TRAY_VISIBLE_EVENT));
}

const TRAY_SEEN_STORAGE_KEY = DESKTOP_TRAY_SEEN_STORAGE_KEY;
const DESKTOP_TRAY_SEEN_EVENT = 'plip:desktop-tray-seen';

function readTraySeenFinishedAt(): number {
  if (typeof window === 'undefined' || !window.localStorage) return 0;
  try {
    const raw = window.localStorage.getItem(TRAY_SEEN_STORAGE_KEY);
    const seen = raw ? Number(raw) : 0;
    return Number.isFinite(seen) ? seen : 0;
  } catch {
    return 0;
  }
}

/**
 * The corner pill is for work the reader has not already looked at.
 * Opening the task list (or closing the tray) marks finished jobs as seen,
 * so a completed subtitle does not keep saying there is a new task.
 */
export function acknowledgeDesktopTasksTray(
  jobs: Array<{ status: string; updatedAt: number }>,
): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const finishedAt = jobs.reduce((max, job) => {
    if (job.status !== 'done' && job.status !== 'failed' && job.status !== 'cancelled') return max;
    return Math.max(max, job.updatedAt);
  }, 0);
  if (finishedAt <= readTraySeenFinishedAt()) return;
  try {
    window.localStorage.setItem(TRAY_SEEN_STORAGE_KEY, String(finishedAt));
  } catch {
    return;
  }
  window.dispatchEvent(new Event(DESKTOP_TRAY_SEEN_EVENT));
}

export function DesktopTasksTray({ cloudConnected, onOpenProfile, offsetForNotice }: DesktopTasksTrayProps) {
  const [enabled, setEnabled] = useState<boolean>(() => isDesktopTasksTrayEnabled());
  const [open, setOpen] = useState(false);
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const [libraryBooks, setLibraryBooks] = useState<QueueBook[] | null>(null);
  const [checkedMissingIds, setCheckedMissingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [position, setPosition] = useState<TrayPosition | null>(() => readTrayPosition());
  const [seenFinishedAt, setSeenFinishedAt] = useState(() => readTraySeenFinishedAt());
  const trayRef = useRef<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);
  const deviceBus = useDeviceBusState();
  const trayPlugins = useInstalledExternalPlugins();
  useTrayJobs(setJobs);

  useEffect(() => {
    const sync = () => setEnabled(isDesktopTasksTrayEnabled());
    window.addEventListener(DESKTOP_TRAY_VISIBLE_EVENT, sync);
    window.addEventListener('storage', sync);
    const syncSeen = () => setSeenFinishedAt(readTraySeenFinishedAt());
    window.addEventListener(DESKTOP_TRAY_SEEN_EVENT, syncSeen);
    window.addEventListener('storage', syncSeen);
    return () => {
      window.removeEventListener(DESKTOP_TRAY_VISIBLE_EVENT, sync);
      window.removeEventListener('storage', sync);
      window.removeEventListener(DESKTOP_TRAY_SEEN_EVENT, syncSeen);
      window.removeEventListener('storage', syncSeen);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void getAllBooks()
        .then((books) => {
          if (!active) return;
          const mapped = books.map((book) => ({
            id: book.id,
            title: book.title,
            format: book.format,
            localComicArchive: book.localComicArchive,
            mediaPluginId: book.mediaPluginId,
            youtubeVideoId: book.youtubeVideoId,
          }));
          setLibraryBooks(mapped);
        })
        .catch(() => { if (active) setLibraryBooks([]); });
    };
    refresh();
    const onShelfChecked = (ev: Event) => {
      const ids = (ev as CustomEvent<{ bookIds?: unknown }>).detail?.bookIds;
      if (Array.isArray(ids)) {
        setCheckedMissingIds((current) => {
          const next = new Set(current);
          for (const id of ids) if (typeof id === 'string') next.add(id);
          return next;
        });
      }
      refresh();
    };
    window.addEventListener('plip:library-synced', refresh);
    window.addEventListener(DESKTOP_SHELF_CHECKED_EVENT, onShelfChecked);
    return () => {
      active = false;
      window.removeEventListener('plip:library-synced', refresh);
      window.removeEventListener(DESKTOP_SHELF_CHECKED_EVENT, onShelfChecked);
    };
  }, []);

  const visibleJobs = jobs
    .filter((job) => isListedDesktopTask(job))
    .filter(
      (job) =>
        job.status === 'pending' ||
        job.status === 'running' ||
        ((job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') &&
          job.updatedAt > seenFinishedAt &&
          Date.now() - job.updatedAt < TRAY_FINISHED_WINDOW_MS),
    )
    .sort(compareDesktopTaskOrder)
    .slice(0, 8);
  const shown = enabled && cloudConnected && visibleJobs.length > 0;

  // Keep a dragged tray inside the viewport when mounting, expanding, collapsing, or resizing.
  useLayoutEffect(() => {
    if (!shown || !position) return;
    const clampToViewport = () => {
      const el = trayRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      setPosition((current) => {
        if (!current) return current;
        const next = clampTrayPosition(current.left, current.top, rect.width, rect.height);
        return next.left === current.left && next.top === current.top ? current : next;
      });
    };
    clampToViewport();
    window.addEventListener('resize', clampToViewport);
    return () => window.removeEventListener('resize', clampToViewport);
  }, [shown, position !== null, open]);

  const onDragStart = (event: React.PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const target = event.target as HTMLElement;
    if (target.closest('[data-tray-no-drag]')) return;
    const el = trayRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const startLeft = rect.left;
    const startTop = rect.top;
    let moved = false;
    let latest: TrayPosition | null = null;

    const onMove = (move: PointerEvent) => {
      const dx = move.clientX - startX;
      const dy = move.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      latest = clampTrayPosition(startLeft + dx, startTop + dy, rect.width, rect.height);
      setPosition(latest);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (moved) {
        suppressClickRef.current = true;
        window.setTimeout(() => { suppressClickRef.current = false; }, 0);
        if (latest) writeTrayPosition(latest);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  if (!shown) return null;

  // A missing book is not "won't run" until this computer has pulled the shelf
  // once. Until then the row stays quiet instead of refusing the job.
  const trayPluginIds = trayPlugins.length > 0 ? new Set(trayPlugins.map((p) => p.id)) : getInstalledExternalPluginIdsSync();
  const shelfStillStale = Boolean(
    cloudConnected
    && canRunDesktopComputeJobs()
    && libraryBooks
    && jobsWaitingForShelf(jobs, libraryBooks, trayPluginIds).some((job) => !checkedMissingIds.has(job.bookId)),
  );
  const booksForLabel = shelfStillStale ? null : libraryBooks;
  const headline = trayHeadline(visibleJobs, deviceBus.jobProgress, booksForLabel, trayPluginIds);

  const defaultPositionClass = offsetForNotice
    ? 'bottom-[calc(88px+env(safe-area-inset-bottom,0px))] right-[calc(12px+env(safe-area-inset-right,0px))] sm:bottom-[124px] sm:right-4'
    : 'bottom-[calc(88px+env(safe-area-inset-bottom,0px))] right-[calc(12px+env(safe-area-inset-right,0px))] sm:bottom-4 sm:right-4';

  return (
    <div
      ref={trayRef}
      dir="auto"
      style={position ? { left: position.left, top: position.top } : undefined}
      className={`fixed z-[60] ${position ? '' : defaultPositionClass}`}
    >
      {open ? (
        <div className="w-[min(320px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-[var(--plip-border)] bg-[var(--plip-surface)] shadow-[var(--plip-shadow-lg)]">
          <div
            onPointerDown={onDragStart}
            className="flex cursor-grab select-none touch-none items-center justify-between gap-2 border-b border-[var(--plip-border)] px-3 py-2 active:cursor-grabbing"
          >
            <p className="text-[12px] font-medium text-[var(--plip-ink)]">
              {translate('桌面任务')}
            </p>
            <div className="flex items-center gap-1" data-tray-no-drag>
              {onOpenProfile && (
                <button
                  type="button"
                  onClick={() => {
                    acknowledgeDesktopTasksTray(visibleJobs);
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
                aria-label={translate('关闭')}
                title={translate('关闭')}
                onClick={() => {
                  acknowledgeDesktopTasksTray(visibleJobs);
                  setOpen(false);
                }}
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
                <DesktopJobRow job={job} isDesktop isNative={false} libraryBooks={booksForLabel} />
              </div>
            ))}
          </div>
        </div>
      ) : (
        <button
          type="button"
          onPointerDown={onDragStart}
          onClick={() => {
            if (suppressClickRef.current) return;
            setOpen(true);
          }}
          className="flex w-[min(300px,calc(100vw-32px))] cursor-grab select-none touch-none flex-col gap-1.5 rounded-2xl border border-[var(--plip-border)] bg-[var(--plip-surface)] px-3 py-2 text-left shadow-[var(--plip-shadow-lg)] active:cursor-grabbing"
        >
          <div className="flex items-center gap-2">
            <span
              className={`size-2 shrink-0 rounded-full ${headline?.working ? 'animate-pulse bg-[var(--plip-accent)]' : 'bg-[var(--plip-ink-muted)]'}`}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--plip-ink)]">
              {headline?.label ?? translate('桌面任务有更新')}
            </span>
          </div>
          {headline && (
            <>
              <span className="truncate pl-4 text-[11px] text-[var(--plip-ink-soft)]">
                {headline.detail}
              </span>
              {headline.working && (
                <span className="ml-4 flex w-[calc(100%-1rem)] items-center gap-2">
                  <span className="block h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                    <span
                      className="block h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                      style={{ width: `${headline.ratio}%` }}
                    />
                  </span>
                  <span className="shrink-0 tabular-nums text-[10px] text-[var(--plip-ink-soft)]">
                    {headline.ratio}%
                  </span>
                </span>
              )}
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
