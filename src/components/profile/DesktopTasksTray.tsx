import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatNumber, translate } from "../../lib/i18n";
import { BookOpen, X } from "../icons/IconfontIcons";
import { cancelLocalMt } from "../../lib/native/tauriBridge";
import { DEFAULT_TRANSLATION_PACK_ID } from "../../lib/ai/translationTypes";
import {
  wholeBookJobKey,
  wholeBookProgressPercent,
  wholeBookTranslationManager,
  type WholeBookProgress,
} from "../../lib/ai/wholeBookTranslationManager";
import {
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  loadDesktopComputeJobs,
  type DesktopComputeJob,
} from "../../lib/media/desktopComputeJobs";
import {
  compareDesktopTaskOrder,
  DESKTOP_SHELF_CHECKED_EVENT,
  DESKTOP_TRAY_SEEN_STORAGE_KEY,
  isListedDesktopTask,
  jobBlockReason,
  jobCountsAsInProgress,
  jobsWaitingForShelf,
  type QueueBook,
} from "../../lib/media/desktopWorkerPolicy";
import {
  getInstalledExternalPluginIdsSync,
  useInstalledExternalPlugins,
} from "../../lib/native/externalPluginBridge";
import { useDeviceBusState } from "../../lib/media/deviceEventBus";
import { useOutsideDismiss } from "../../hooks/useOutsideDismiss";
import { getAllBooks, getBookTranslationPackStats } from "../../lib/storage/db";
import { describeTranslationParams, formatResourceBytes } from "../../lib/media/resourceMeta";
import {
  anchorToDesktopTrayPoint,
  clampDesktopTrayPoint,
  DESKTOP_TRAY_EDGE_GAP,
  DESKTOP_TRAY_POS_STORAGE_KEY,
  pointToDesktopTrayAnchor,
  readDesktopTrayPosition,
  writeDesktopTrayAnchor,
  type DesktopTrayAnchor,
  type DesktopTrayBounds,
  type DesktopTrayPoint,
  type StoredDesktopTrayPosition,
} from "./desktopTrayGeometry";
import {
  jobProgressRatio,
  jobStatusLabel,
  kindBadgeLabel,
  presentJobError,
} from "./desktopJobPresentation";
import { DesktopJobRow } from "./DesktopJobRow";


// The tray lives in the corner of a desktop window and only shows itself when
// there is something to report: an active job, a recent completion, or a
// recent failure. The announcer in the main app consumes the same store to
// raise toasts, so a phone never has to guess what its computer did.

interface DesktopTasksTrayProps {
  cloudConnected: boolean;
  inReader?: boolean;
  activeReaderBookId?: string;
  onOpenProfile?: () => void;
  onOpenBook?: (bookId: string) => void;
  /** Set when the update notice occupies the same corner. */
  offsetForNotice?: boolean;
}

const TRAY_FINISHED_WINDOW_MS = 6 * 60 * 60 * 1000;
const TRAY_DRAG_THRESHOLD_PX = 6;
const TRAY_CLICK_SUPPRESS_MS = 260;

function readTrayViewportBounds(): DesktopTrayBounds | null {
  if (typeof window === 'undefined') return null;
  const width = window.innerWidth || document.documentElement?.clientWidth || 0;
  const height = window.innerHeight || document.documentElement?.clientHeight || 0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height, edgeGap: DESKTOP_TRAY_EDGE_GAP };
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

function localWholeBookRatio(job: WholeBookProgress): number {
  if (job.total <= 0) return job.phase === 'running' ? 6 : 0;
  return wholeBookProgressPercent(job);
}

function localWholeBookDetail(job: WholeBookProgress): string {
  if (job.phase === 'completed') return translate('整本翻译已完成');
  if (job.phase === 'error') return translate('整本翻译已中断');
  if (job.phase === 'paused') {
    if (job.total > 0) {
      return `${translate('整本翻译已暂停')} · ${translate('已完成 {completed}/{total} 章', {
        completed: formatNumber(job.completed),
        total: formatNumber(job.total),
      })}`;
    }
    return translate('整本翻译已暂停');
  }
  if (job.waiting === 'offline') return translate('网络恢复后将自动继续翻译…');
  if (job.waiting === 'background') return translate('返回应用后将自动继续翻译…');
  if (job.total > 0) {
    if (
      job.chapterTotal
      && job.chapterTotal > 0
      && job.chapterCompleted != null
      && job.completed < job.total
    ) {
      return translate('已完成 {completed}/{total} 章 · 本章 {chapterCompleted}/{chapterTotal} 段', {
        completed: formatNumber(job.completed),
        total: formatNumber(job.total),
        chapterCompleted: formatNumber(job.chapterCompleted),
        chapterTotal: formatNumber(job.chapterTotal),
      });
    }
    return translate('已完成 {completed}/{total} 章', {
      completed: formatNumber(job.completed),
      total: formatNumber(job.total),
    });
  }
  return translate('正在翻译整本书…');
}

export function LocalWholeBookJobRow({
  job,
  title,
  onOpenBook,
  onPause,
  onCancel,
  onClear,
  variant = 'page',
}: {
  job: WholeBookProgress;
  title: string;
  onOpenBook?: (bookId: string) => void;
  onPause?: (job: WholeBookProgress) => void;
  onCancel?: (job: WholeBookProgress) => void;
  onClear?: (job: WholeBookProgress) => void;
  variant?: 'page' | 'tray';
}) {
  const ratio = localWholeBookRatio(job);
  const barWidth = job.phase === 'running' ? Math.max(6, ratio) : ratio;
  const isRunning = job.phase === 'running';
  const [measuredBytes, setMeasuredBytes] = useState<number | null>(job.totalBytes ?? null);

  useEffect(() => {
    let active = true;
    const expectedPackId = job.packId || DEFAULT_TRANSLATION_PACK_ID;
    void getBookTranslationPackStats(job.bookId)
      .then((stats) => {
        if (!active) return;
        const hit = stats.find(
          (entry) => entry.language === job.language && entry.packId === expectedPackId,
        );
        setMeasuredBytes(hit && hit.bytes > 0 ? hit.bytes : (job.totalBytes ?? null));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [job.bookId, job.chapterCompleted, job.completed, job.language, job.packId, job.phase, job.totalBytes]);

  const metaLine = describeTranslationParams({
    language: job.language,
    engine: job.engine,
    model: job.modelName,
    glossaryCount: job.glossaryCount,
  }).join(' · ');
  const sizeBadge = measuredBytes && measuredBytes > 0 ? formatResourceBytes(measuredBytes) : '';

  if (variant === 'page') {
    const dotState: 'busy' | 'ok' | 'danger' | 'idle' = isRunning
      ? 'busy'
      : job.phase === 'completed'
        ? 'ok'
        : job.phase === 'error'
          ? 'danger'
          : 'idle';
    const dotText = isRunning
      ? `${translate('进行中')} · ${ratio}%`
      : job.phase === 'completed'
        ? translate('已完成')
        : job.phase === 'paused'
          ? `${translate('已暂停')} · ${ratio}%`
          : translate('没有成功');
    const detail = localWholeBookDetail(job);
    const unifiedMeta = [
      translate('整本翻译'),
      metaLine,
      job.phase === 'completed' ? '' : detail,
      sizeBadge,
    ].filter(Boolean).join(' · ');

    const slashActions: ReactNode[] = [];
    if (onOpenBook) {
      slashActions.push(
        <button
          key="open"
          type="button"
          onClick={() => onOpenBook(job.bookId)}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="primary"
        >
          {translate('阅读')}
        </button>,
      );
    }
    if (isRunning && onPause) {
      slashActions.push(
        <button
          key="pause"
          type="button"
          onClick={() => onPause(job)}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="muted"
        >
          {translate(onCancel ? '暂停' : '暂停翻译')}
        </button>,
      );
    }
    if (isRunning && onCancel) {
      slashActions.push(
        <button
          key="cancel"
          type="button"
          onClick={() => onCancel(job)}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="danger"
        >
          {translate('取消')}
        </button>,
      );
    }
    if (!isRunning && onClear) {
      slashActions.push(
        <button
          key="clear"
          type="button"
          onClick={() => onClear(job)}
          className="plip-inline-act plip-nav-hit relative text-[12px]"
          data-tone="muted"
        >
          {translate('删除记录')}
        </button>,
      );
    }

    return (
      <div className="plip-set-task">
        <span className="plip-set-app-ico" data-tone="blue" aria-hidden="true">
          <BookOpen className="size-full" />
        </span>

        <div className="plip-set-task-main">
          <div className="flex min-w-0 items-center gap-x-2">
            <span title={title} className="min-w-0 truncate text-[12.5px] font-medium text-[var(--plip-ink)]">
              {title}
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
          {(isRunning || job.phase === 'paused') && (
            <div className="plip-set-prog mt-1 max-w-[320px]">
              <div style={{ width: `${barWidth}%` }} />
            </div>
          )}
        </div>

        {slashActions.length > 0 && (
          <div className="plip-set-task-act">
            <div className="flex flex-wrap items-center justify-end gap-2">
              {slashActions.map((node, index) => (
                <span key={index} className="inline-flex items-center gap-2">
                  {index > 0 && <span className="plip-slash" aria-hidden="true">/</span>}
                  {node}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1 py-2 text-xs">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-baseline gap-x-1.5">
          <span className="shrink-0 text-[11px] font-medium tracking-wide text-[var(--plip-task-translation)]">
            {translate('整本翻译')}
          </span>
          <span title={title} className="min-w-0 truncate font-medium text-[var(--plip-ink)]">{title}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {sizeBadge && (
            <span className="text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
              {sizeBadge}
            </span>
          )}
          {isRunning && (
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--plip-accent)]">
              <span className="size-1.5 animate-pulse rounded-full bg-[var(--plip-accent)]" aria-hidden="true" />
              {translate('进行中')}
            </span>
          )}
        </div>
      </div>
      {metaLine && (
        <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
          {metaLine}
        </p>
      )}
      <div className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
        {localWholeBookDetail(job)}
      </div>
      <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1.5">
        <div className="flex min-w-[6.5rem] flex-1 items-center gap-2">
          <div className="plip-set-prog min-w-0 flex-1">
            <div
              style={{ width: `${barWidth}%` }}
            />
          </div>
          <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
            {ratio}%
          </span>
        </div>
        <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1 empty:hidden">
          {onOpenBook && (
            <button
              type="button"
              onClick={() => onOpenBook(job.bookId)}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
            >
              {translate('阅读')}
            </button>
          )}
          {isRunning && onPause && (
            <button
              type="button"
              onClick={() => onPause(job)}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
            >
              {translate(onCancel ? '暂停' : '暂停翻译')}
            </button>
          )}
          {isRunning && onCancel && (
            <button
              type="button"
              onClick={() => onCancel(job)}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
            >
              {translate('取消')}
            </button>
          )}
          {!isRunning && onClear && (
            <button
              type="button"
              onClick={() => onClear(job)}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] px-2 text-[11px] font-medium text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              {translate('删除记录')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function DesktopTasksTray({
  cloudConnected,
  inReader = false,
  activeReaderBookId,
  onOpenProfile,
  onOpenBook,
  offsetForNotice,
}: DesktopTasksTrayProps) {
  const [enabled, setEnabled] = useState<boolean>(() => isDesktopTasksTrayEnabled());
  const [open, setOpen] = useState(false);
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const [libraryBooks, setLibraryBooks] = useState<QueueBook[] | null>(null);
  const [checkedMissingIds, setCheckedMissingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [savedPosition, setSavedPosition] = useState<StoredDesktopTrayPosition | null>(() => readDesktopTrayPosition());
  const [point, setPoint] = useState<DesktopTrayPoint | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [seenFinishedAt, setSeenFinishedAt] = useState(() => readTraySeenFinishedAt());
  const trayRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const deviceBus = useDeviceBusState();
  const trayPlugins = useInstalledExternalPlugins();
  const activeLocalWholeBookAll = useSyncExternalStore(
    wholeBookTranslationManager.subscribe,
    wholeBookTranslationManager.getActiveJobsSnapshot,
    wholeBookTranslationManager.getActiveJobsSnapshot,
  );
  useTrayJobs(setJobs);

  useEffect(() => {
    const sync = () => setEnabled(isDesktopTasksTrayEnabled());
    window.addEventListener(DESKTOP_TRAY_VISIBLE_EVENT, sync);
    window.addEventListener('storage', sync);
    const syncSeen = () => setSeenFinishedAt(readTraySeenFinishedAt());
    window.addEventListener(DESKTOP_TRAY_SEEN_EVENT, syncSeen);
    window.addEventListener('storage', syncSeen);
    const syncPosition = (ev: StorageEvent) => {
      if (ev.key !== null && ev.key !== DESKTOP_TRAY_POS_STORAGE_KEY) return;
      if (isDraggingRef.current) return;
      const next = readDesktopTrayPosition();
      setSavedPosition(next);
      if (!next) setPoint(null);
    };
    window.addEventListener('storage', syncPosition);
    return () => {
      window.removeEventListener(DESKTOP_TRAY_VISIBLE_EVENT, sync);
      window.removeEventListener('storage', sync);
      window.removeEventListener(DESKTOP_TRAY_SEEN_EVENT, syncSeen);
      window.removeEventListener('storage', syncSeen);
      window.removeEventListener('storage', syncPosition);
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

  const showCloudJobs = enabled && cloudConnected && !inReader && canRunDesktopComputeJobs();
  const visibleJobs = showCloudJobs
    ? jobs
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
        .slice(0, 8)
    : [];
  const visibleLocalWholeBookJobs = activeLocalWholeBookAll.filter(
    (job) => job.bookId !== activeReaderBookId,
  );
  const shown = visibleJobs.length > 0 || visibleLocalWholeBookJobs.length > 0;

  useOutsideDismiss({
    open: shown && open,
    onDismiss: () => {
      acknowledgeDesktopTasksTray(visibleJobs);
      setOpen(false);
    },
    isInside: (target) => Boolean(trayRef.current?.contains(target)),
  });

  // Keep a dragged tray anchored to its normalized viewport ratio when mounting,
  // expanding, collapsing, resizing, or changing height — without mutating the
  // saved anchor itself.
  useLayoutEffect(() => {
    if (!shown || !savedPosition) return;
    const el = trayRef.current;
    if (!el) return;

    const sync = () => {
      if (isDraggingRef.current) return;
      const bounds = readTrayViewportBounds();
      if (!bounds) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const size = { width: rect.width, height: rect.height };
      if (savedPosition.kind === 'legacy') {
        const migrated = pointToDesktopTrayAnchor(savedPosition.point, bounds, size);
        writeDesktopTrayAnchor(migrated);
        setSavedPosition({ kind: 'anchor', anchor: migrated });
        const next = anchorToDesktopTrayPoint(migrated, bounds, size);
        setPoint((current) =>
          current && current.left === next.left && current.top === next.top ? current : next,
        );
        return;
      }
      const next = anchorToDesktopTrayPoint(savedPosition.anchor, bounds, size);
      setPoint((current) =>
        current && current.left === next.left && current.top === next.top ? current : next,
      );
    };

    sync();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    observer?.observe(el);
    window.addEventListener('resize', sync);
    window.visualViewport?.addEventListener('resize', sync);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', sync);
      window.visualViewport?.removeEventListener('resize', sync);
    };
  }, [shown, savedPosition, open]);

  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  }, []);

  const onDragStart = (event: React.PointerEvent<HTMLElement>) => {
    suppressClickUntilRef.current = 0;
    if (isDraggingRef.current) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-tray-no-drag]')) return;
    const el = trayRef.current;
    const initialBounds = readTrayViewportBounds();
    if (!el || !initialBounds) return;
    const initialRect = el.getBoundingClientRect();
    if (initialRect.width <= 0 || initialRect.height <= 0) return;

    const captureEl = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const startLeft = initialRect.left;
    const startTop = initialRect.top;
    let moved = false;
    let captured = false;
    let rafId = 0;
    let latestPoint: DesktopTrayPoint | null = null;
    let latestAnchor: DesktopTrayAnchor | null = null;

    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      const dx = move.clientX - startX;
      const dy = move.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < TRAY_DRAG_THRESHOLD_PX) return;
      if (!moved) {
        moved = true;
        isDraggingRef.current = true;
        setIsDragging(true);
        // Pin to top-left synchronously so transform starts at the exact current rect with zero 1-frame jump.
        el.style.top = '0px';
        el.style.left = '0px';
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        el.style.willChange = 'transform';
        el.style.transform = `translate3d(${startLeft}px, ${startTop}px, 0)`;
        try {
          captureEl.setPointerCapture(pointerId);
          captured = true;
        } catch {
          // Pointer capture is optional; window listeners still track the drag.
        }
      }
      const currentBounds = readTrayViewportBounds() ?? initialBounds;
      const currentRect = el.getBoundingClientRect();
      const size = {
        width: currentRect.width > 0 ? currentRect.width : initialRect.width,
        height: currentRect.height > 0 ? currentRect.height : initialRect.height,
      };
      latestPoint = clampDesktopTrayPoint(startLeft + dx, startTop + dy, currentBounds, size);
      latestAnchor = pointToDesktopTrayAnchor(latestPoint, currentBounds, size);
      if (rafId === 0) {
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          if (latestPoint) {
            el.style.transform = `translate3d(${latestPoint.left}px, ${latestPoint.top}px, 0)`;
          }
        });
      }
    };

    const detachListeners = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      el.style.willChange = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onBlur);
      if (captured) {
        captured = false;
        try {
          if (captureEl.hasPointerCapture(pointerId)) {
            captureEl.releasePointerCapture(pointerId);
          }
        } catch {
          // ignore if element disconnected
        }
      }
    };

    const finishDrag = () => {
      detachListeners();
      dragCleanupRef.current = null;
      if (moved) {
        isDraggingRef.current = false;
        setIsDragging(false);
        suppressClickUntilRef.current = performance.now() + TRAY_CLICK_SUPPRESS_MS;
        if (latestPoint) {
          el.style.transform = `translate3d(${latestPoint.left}px, ${latestPoint.top}px, 0)`;
          setPoint(latestPoint);
        }
        if (latestAnchor) {
          setSavedPosition({ kind: 'anchor', anchor: latestAnchor });
          writeDesktopTrayAnchor(latestAnchor);
        }
      }
    };

    const onUnmountCleanup = () => {
      detachListeners();
      isDraggingRef.current = false;
      if (moved && latestAnchor) {
        writeDesktopTrayAnchor(latestAnchor);
      }
    };

    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      finishDrag();
    };

    const onBlur = () => {
      finishDrag();
    };

    dragCleanupRef.current?.();
    dragCleanupRef.current = onUnmountCleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onBlur);
  };

  const handleTrayClickCapture = (event: React.MouseEvent) => {
    if (performance.now() < suppressClickUntilRef.current) {
      suppressClickUntilRef.current = 0;
      event.preventDefault();
      event.stopPropagation();
    }
  };

  useLayoutEffect(() => {
    const el = trayRef.current;
    if (!el || point === null) return;
    el.style.removeProperty('top');
    el.style.removeProperty('left');
    el.style.removeProperty('right');
    el.style.removeProperty('bottom');
  }, [point]);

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
  const bookTitleById = new Map((libraryBooks ?? []).map((b) => [b.id, b.title]));
  const resolveLocalTitle = (job: WholeBookProgress) =>
    job.bookTitle || bookTitleById.get(job.bookId) || job.bookId;
  const pauseLocalWholeBookJob = (job: WholeBookProgress) => {
    wholeBookTranslationManager.pause(job.bookId, job.engine, job.language, job.packId);
    if (wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
      const anyDesktopRunning = jobs.some(
        (item) => item.kind === 'book_translation' && item.status === 'running',
      );
      if (!anyDesktopRunning) void cancelLocalMt({ unload: true });
    }
  };
  const cancelLocalWholeBookJob = (job: WholeBookProgress) => {
    wholeBookTranslationManager.cancel(job.bookId, job.engine, job.language, job.packId);
    if (wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
      const anyDesktopRunning = jobs.some(
        (item) => item.kind === 'book_translation' && item.status === 'running',
      );
      if (!anyDesktopRunning) void cancelLocalMt({ unload: true });
    }
  };
  const cloudHeadline = visibleJobs.length > 0
    ? trayHeadline(visibleJobs, deviceBus.jobProgress, booksForLabel, trayPluginIds)
    : null;
  const activeCloudCount = visibleJobs.filter((job) =>
    jobCountsAsInProgress(job, booksForLabel, trayPluginIds),
  ).length;
  const totalActiveCount = activeCloudCount + visibleLocalWholeBookJobs.length;
  const headline = (() => {
    if (visibleLocalWholeBookJobs.length > 0 && activeCloudCount === 0) {
      const first = visibleLocalWholeBookJobs[0];
      const title = resolveLocalTitle(first);
      return {
        label: visibleLocalWholeBookJobs.length > 1
          ? translate('正在翻译 {count} 本书', { count: visibleLocalWholeBookJobs.length })
          : translate('{kind}：{title}', { kind: translate('整本翻译'), title }),
        detail: localWholeBookDetail(first),
        ratio: localWholeBookRatio(first),
        working: true,
      };
    }
    if (visibleLocalWholeBookJobs.length > 0 && cloudHeadline?.working) {
      return {
        ...cloudHeadline,
        label: translate('桌面端正在处理 {count} 项任务', { count: totalActiveCount }),
      };
    }
    return cloudHeadline;
  })();

  const defaultPositionClass = offsetForNotice
    ? 'bottom-[calc(88px+var(--plip-safe-bottom))] right-[calc(12px+env(safe-area-inset-right,0px))] sm:bottom-[124px] sm:right-4'
    : 'bottom-[calc(88px+var(--plip-safe-bottom))] right-[calc(12px+env(safe-area-inset-right,0px))] sm:bottom-4 sm:right-4';
  const isPositioned = point !== null;
  const awaitingRestore = savedPosition !== null && !isPositioned;

  return (
    <div
      ref={trayRef}
      dir="auto"
      draggable={false}
      onClickCapture={handleTrayClickCapture}
      style={isPositioned ? { transform: `translate3d(${point.left}px, ${point.top}px, 0)` } : undefined}
      className={`fixed z-[var(--plip-z-float)] ${
        awaitingRestore
          ? 'invisible pointer-events-none top-0 left-0'
          : isPositioned
            ? 'top-0 left-0'
            : defaultPositionClass
      }`}
    >
      {open ? (
        <div className="w-[min(320px,calc(100vw-24px))] overflow-hidden rounded-2xl bg-[var(--plip-surface)] shadow-[var(--plip-toolbar-shadow)]">
          <div
            onPointerDown={onDragStart}
            className={`flex select-none touch-none items-center justify-between gap-2 px-3 pt-2.5 pb-1.5 ${
              isDragging ? 'cursor-grabbing' : 'cursor-grab active:cursor-grabbing'
            }`}
          >
            <p className="text-[12px] font-medium text-[var(--plip-ink)]">
              {visibleJobs.length > 0 ? translate('桌面任务') : translate('整本翻译')}
            </p>
            <div className="flex items-center gap-1" data-tray-no-drag>
              {onOpenProfile && (visibleJobs.length > 0 || (cloudConnected && visibleLocalWholeBookJobs.length > 0)) && (
                <button
                  type="button"
                  onClick={() => {
                    acknowledgeDesktopTasksTray(visibleJobs);
                    setOpen(false);
                    onOpenProfile();
                  }}
                  className="cursor-pointer rounded-[var(--plip-control-radius-sm)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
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
                className="plip-close-button grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
              >
                <X aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="max-h-[40vh] space-y-1.5 overflow-y-auto overscroll-contain px-3 pb-2">
            {visibleLocalWholeBookJobs.map((job) => {
              const ratio = localWholeBookRatio(job);
              const barWidth = Math.max(6, ratio);
              const title = resolveLocalTitle(job);
              return (
                <div
                  key={wholeBookJobKey(job.bookId, job.engine, job.language, job.packId)}
                  className="space-y-1 py-1.5 text-xs"
                >
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                    <span className="shrink-0 text-[11px] font-medium tracking-wide text-[var(--plip-task-translation)]">
                      {translate('整本翻译')}
                    </span>
                    <span className="min-w-0 font-medium text-[var(--plip-ink)] [overflow-wrap:anywhere]">{title}</span>
                  </div>
                  <div className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                    {localWholeBookDetail(job)}
                  </div>
                  <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1.5">
                    <div className="flex min-w-[6.5rem] flex-1 items-center gap-2">
                      <div className="plip-set-prog min-w-0 flex-1">
                        <div
                          className="transition-[width] duration-300"
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>
                      <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                        {ratio}%
                      </span>
                    </div>
                    <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1">
                      {onOpenBook && (
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onOpenBook(job.bookId);
                          }}
                          className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] px-2 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
                        >
                          {translate('阅读')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => pauseLocalWholeBookJob(job)}
                        className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
                      >
                        {translate('暂停')}
                      </button>
                      <button
                        type="button"
                        onClick={() => cancelLocalWholeBookJob(job)}
                        className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-btn-secondary-bg)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]"
                      >
                        {translate('取消')}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
            {visibleJobs.map((job) => (
              <DesktopJobRow key={job.id} job={job} isDesktop isNative={false} libraryBooks={booksForLabel} variant="tray" />
            ))}
          </div>
        </div>
      ) : (
        <button
          type="button"
          draggable={false}
          onPointerDown={onDragStart}
          onClick={() => {
            if (performance.now() < suppressClickUntilRef.current) return;
            setOpen(true);
          }}
          className={`flex w-[min(300px,calc(100vw-32px))] select-none touch-none flex-col gap-1.5 rounded-2xl bg-[var(--plip-surface)] px-3 py-2 text-left shadow-[var(--plip-toolbar-shadow)] ${
            isDragging ? 'cursor-grabbing' : 'cursor-grab active:cursor-grabbing'
          }`}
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
                  <span className="plip-set-prog block min-w-0 flex-1">
                    <span
                      className="transition-[width] duration-300"
                      style={{ width: `${headline.ratio}%` }}
                    />
                  </span>
                  <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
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

