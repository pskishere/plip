import { useEffect } from 'react';
import { translate } from '../lib/i18n';
import {
  canRunDesktopComputeJobs,
  currentComputeOrigin,
  DESKTOP_JOBS_CHANGED_EVENT,
  desktopTextResultIsLocal,
  loadDesktopComputeJobs,
  type DesktopComputeJob,
} from '../lib/media/desktopComputeJobs';
import { DEVICE_BUS_EVENT, getOrCreateDeviceId, type DeviceBusEvent } from '../lib/media/deviceEventBus';
import {
  announcedDesktopJobToken,
  DESKTOP_TRAY_SEEN_STORAGE_KEY,
  formatDesktopTaskTitle,
  MAX_ANNOUNCED_JOB_AGE_MS,
  shouldAnnounceFinishedDesktopJob,
} from '../lib/media/desktopWorkerPolicy';

// The device bus already carries job.completed / job.failed events to every
// signed-in device, and cloud sync updates the job store after offline gaps.
// Announced completion tokens are persisted in localStorage so finished jobs
// never re-announce themselves after app restarts or background reloads.

interface DesktopTaskAnnouncerOptions {
  cloudConnected: boolean;
  onToast: (message: string) => void;
}

const ANNOUNCED_JOBS_STORAGE_KEY = 'plip:desktop-announced-jobs';
const MAX_ANNOUNCED = 200;

let cachedAnnouncedTokens: Set<string> | null = null;

function readAnnouncedTokens(): Set<string> {
  if (cachedAnnouncedTokens) return cachedAnnouncedTokens;
  const set = new Set<string>();
  if (typeof window !== 'undefined') {
    try {
      const raw = window.localStorage.getItem(ANNOUNCED_JOBS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as unknown : [];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item) set.add(item);
        }
      }
    } catch {
      // Ignore storage errors and keep in-memory dedupe active.
    }
  }
  cachedAnnouncedTokens = set;
  return set;
}

function rememberAnnouncedTokens(tokens: readonly string[]): void {
  if (tokens.length === 0) return;
  const set = readAnnouncedTokens();
  let changed = false;
  for (const token of tokens) {
    if (token && !set.has(token)) {
      set.add(token);
      changed = true;
    }
  }
  if (!changed) return;
  if (set.size > MAX_ANNOUNCED) {
    const trimmed = [...set].slice(-MAX_ANNOUNCED);
    set.clear();
    for (const token of trimmed) set.add(token);
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(ANNOUNCED_JOBS_STORAGE_KEY, JSON.stringify([...set]));
    } catch {
      // A full disk should not block the toast itself.
    }
  }
}

function readTraySeenFinishedAt(): number {
  if (typeof window === 'undefined' || !window.localStorage) return 0;
  try {
    const raw = window.localStorage.getItem(DESKTOP_TRAY_SEEN_STORAGE_KEY);
    const seen = raw ? Number(raw) : 0;
    return Number.isFinite(seen) ? seen : 0;
  } catch {
    return 0;
  }
}

function jobKindFailureName(kind: DesktopComputeJob['kind']): string {
  switch (kind) {
    case 'youtube_transcript':
      return translate('字幕生成');
    case 'youtube_download':
      return translate('视频下载');
    case 'book_translation':
      return translate('整书翻译');
    case 'book_audiobook':
      return translate('离线语音');
  }
}

function jobOutcomeLabel(job: DesktopComputeJob): string {
  const title = formatDesktopTaskTitle(job.bookTitle || job.bookId) || job.bookId;
  const here = canRunDesktopComputeJobs();
  switch (job.kind) {
    case 'youtube_transcript':
      return translate('《{title}》字幕已生成', { title });
    case 'youtube_download':
      return here
        ? translate('《{title}》视频已下载到本地', { title })
        : translate('桌面端已下载《{title}》视频', { title });
    case 'book_translation':
      return here
        ? translate('《{title}》整书翻译已完成', { title })
        : translate('《{title}》整书翻译已完成，已同步到本机', { title });
    case 'book_audiobook':
      return here
        ? translate('《{title}》离线语音已生成', { title })
        : translate('《{title}》离线语音已生成，可在听书中下载', { title });
  }
}

function jobFailureLabel(job: DesktopComputeJob): string {
  const title = formatDesktopTaskTitle(job.bookTitle || job.bookId) || job.bookId;
  const kind = jobKindFailureName(job.kind);
  if (job.error) {
    return translate('《{title}》{kind}失败：{error}', { title, kind, error: job.error });
  }
  return translate('《{title}》{kind}失败', { title, kind });
}

export function useDesktopTaskAnnouncer({ cloudConnected, onToast }: DesktopTaskAnnouncerOptions) {
  useEffect(() => {
    const onDesktop = canRunDesktopComputeJobs();
    if (!onDesktop && !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return;
    if (!cloudConnected) return;
    let active = true;
    const origin = currentComputeOrigin();
    const localDeviceId = onDesktop ? getOrCreateDeviceId() : '';

    // Serialize sweeps so concurrent bus / job-store / library-sync events
    // never race past each other and announce the same job twice.
    let pendingSweep: Promise<void> = Promise.resolve();

    const checkJobs = async (targetJobId?: string) => {
      if (!active) return;
      const store = await loadDesktopComputeJobs().catch(() => null);
      if (!active || !store) return;

      const announced = readAnnouncedTokens();
      const seenFinishedAt = readTraySeenFinishedAt();
      const now = Date.now();
      const candidates = targetJobId
        ? store.jobs.filter((job) => job.id === targetJobId)
        : store.jobs;

      const readyToToast: DesktopComputeJob[] = [];
      const tokensToRecord: string[] = [];

      for (const job of candidates) {
        if (!active) return;
        if (job.requestedBy !== origin) continue;
        if (job.status !== 'done' && job.status !== 'failed') continue;

        const token = announcedDesktopJobToken(job);
        if (announced.has(token)) continue;

        if (
          (seenFinishedAt > 0 && job.updatedAt <= seenFinishedAt)
          || now - job.updatedAt > MAX_ANNOUNCED_JOB_AGE_MS
          || (onDesktop && job.status === 'done' && Boolean(localDeviceId) && job.claimedBy === localDeviceId)
        ) {
          // Record already-seen, stale, or locally-handled completions so later
          // syncs do not re-check IndexedDB for them.
          tokensToRecord.push(token);
          continue;
        }

        const textIsLocal = job.status === 'done'
          && (job.kind === 'book_translation' || job.kind === 'youtube_transcript')
          ? await desktopTextResultIsLocal(job).catch(() => false)
          : false;
        if (!active || announced.has(token)) continue;

        const shouldAnnounce = shouldAnnounceFinishedDesktopJob({
          job,
          origin,
          onDesktop,
          localDeviceId,
          textIsLocal,
          alreadyAnnounced: false,
          seenFinishedAt,
          now,
        });

        if (shouldAnnounce) {
          tokensToRecord.push(token);
          readyToToast.push(job);
        }
      }

      if (!active) return;
      rememberAnnouncedTokens(tokensToRecord);

      if (readyToToast.length === 1) {
        const job = readyToToast[0];
        onToast(job.status === 'failed' ? jobFailureLabel(job) : jobOutcomeLabel(job));
      } else if (readyToToast.length > 1) {
        const anyFailed = readyToToast.some((job) => job.status === 'failed');
        onToast(
          anyFailed
            ? translate('{count} 项桌面任务已结束', { count: readyToToast.length })
            : translate('{count} 项桌面任务已完成', { count: readyToToast.length }),
        );
      }
    };

    const scheduleCheck = (targetJobId?: string) => {
      pendingSweep = pendingSweep.catch(() => {}).then(() => checkJobs(targetJobId));
    };

    const onBusEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
      if (!detail) return;
      if (detail.type === 'job.completed' || detail.type === 'job.failed') {
        const jobId = String(detail.payload?.jobId ?? '');
        if (jobId) scheduleCheck(jobId);
      }
    };

    // The cloud sync path can flip a job to done without a live bus event
    // (desktop was asleep, phone woke up later); store changes cover it.
    const onJobsChanged = () => {
      scheduleCheck();
    };

    window.addEventListener(DEVICE_BUS_EVENT, onBusEvent);
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, onJobsChanged);
    // Chapters and cues arrive with the library, after the job record.
    window.addEventListener('plip:library-synced', onJobsChanged);
    return () => {
      active = false;
      window.removeEventListener(DEVICE_BUS_EVENT, onBusEvent);
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, onJobsChanged);
      window.removeEventListener('plip:library-synced', onJobsChanged);
    };
  }, [cloudConnected, onToast]);
}
