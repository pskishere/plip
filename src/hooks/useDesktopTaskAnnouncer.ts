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
import { DEVICE_BUS_EVENT, type DeviceBusEvent } from '../lib/media/deviceEventBus';
import { finishedJobReadyToAnnounce } from '../lib/media/desktopWorkerPolicy';

// The device bus already carries job.completed / job.failed events to every
// signed-in device, but without this watcher nobody turned them into words.
// The `requestedBy` field on each job already says which origin dispatched
// it, so the watcher only needs to ask: did *this* device send it? A
// translation or a transcript waits until the chapters are actually stored
// here — the job record arrives first, and the toast is said only once.
// The library sync that writes those chapters is what wakes the check again.

interface DesktopTaskAnnouncerOptions {
  cloudConnected: boolean;
  onToast: (message: string) => void;
}

// Module-level because a toast already shown must survive component remounts
// (tab switches) without the same job announcing itself twice.
const announcedJobIds = new Set<string>();
const MAX_ANNOUNCED = 200;

function jobOutcomeLabel(job: DesktopComputeJob): string {
  const title = job.bookTitle || job.bookId;
  // This toast is shown on the device that asked for the work. On that
  // computer, "桌面端" is talking about itself. Translation and subtitles
  // reach this only after the text is stored here.
  const here = canRunDesktopComputeJobs();
  switch (job.kind) {
    case 'youtube_transcript':
      return here
        ? translate('「{title}」的字幕做好了（{count} 句）', { title, count: job.cueCount ?? 0 })
        : translate('电脑做好了「{title}」的字幕（{count} 句）', { title, count: job.cueCount ?? 0 });
    case 'youtube_download':
      return here
        ? translate('「{title}」的视频下载好了，文件在这台电脑上', { title })
        : translate('电脑下载了「{title}」的视频，文件在电脑上', { title });
    case 'book_translation':
      return here
        ? translate('「{title}」翻译好了，存在这台电脑上，断网也能看', { title })
        : translate('电脑翻译好了「{title}」，已经在这台设备上，断网也能看', { title });
    case 'book_audiobook':
      return here
        ? translate('「{title}」的语音做好了，可以在听书里下载', { title })
        : translate('电脑做好了「{title}」的语音，可以在听书里下载', { title });
  }
}

function jobFailureLabel(job: DesktopComputeJob): string {
  const title = job.bookTitle || job.bookId;
  const here = canRunDesktopComputeJobs();
  if (job.error) {
    return here
      ? translate('没能完成「{title}」：{error}', { title, error: job.error })
      : translate('电脑没能完成「{title}」：{error}', { title, error: job.error });
  }
  return here
    ? translate('没能完成「{title}」', { title })
    : translate('电脑没能完成「{title}」', { title });
}

export function useDesktopTaskAnnouncer({ cloudConnected, onToast }: DesktopTaskAnnouncerOptions) {
  useEffect(() => {
    if (!canRunDesktopComputeJobs() && !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return;
    if (!cloudConnected) return;
    let active = true;
    const origin = currentComputeOrigin();

    // A library sync can land while the previous check is still reading.
    // Chain per job so that arrival is checked, instead of dropped.
    const queued = new Map<string, Promise<void>>();

    const deliver = async (jobId: string) => {
      if (!active || announcedJobIds.has(jobId)) return;
      const store = await loadDesktopComputeJobs();
      if (!active || announcedJobIds.has(jobId)) return;
      const job = store.jobs.find((candidate) => candidate.id === jobId);
      // Only announce jobs this device dispatched, and only once per job.
      if (!job || job.requestedBy !== origin) return;
      if (job.status !== 'done' && job.status !== 'failed') return;
      const textIsLocal = job.status === 'done'
        && (job.kind === 'book_translation' || job.kind === 'youtube_transcript')
        ? await desktopTextResultIsLocal(job).catch(() => false)
        : false;
      if (!active || announcedJobIds.has(jobId)) return;
      if (!finishedJobReadyToAnnounce(job, textIsLocal)) return;
      announcedJobIds.add(jobId);
      if (announcedJobIds.size > 240) {
        for (const stale of [...announcedJobIds].slice(0, announcedJobIds.size - MAX_ANNOUNCED)) {
          announcedJobIds.delete(stale);
        }
      }
      onToast(job.status === 'failed' ? jobFailureLabel(job) : jobOutcomeLabel(job));
    };

    const announce = (jobId: string) => {
      if (!jobId || announcedJobIds.has(jobId)) return;
      const earlier = queued.get(jobId) ?? Promise.resolve();
      const run = earlier.catch(() => {}).then(() => deliver(jobId));
      queued.set(jobId, run);
      void run.catch(() => {}).finally(() => {
        if (queued.get(jobId) === run) queued.delete(jobId);
      });
    };

    const onBusEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<DeviceBusEvent>)?.detail;
      if (!detail) return;
      if (detail.type === 'job.completed' || detail.type === 'job.failed') {
        announce(String(detail.payload?.jobId ?? ''));
      }
    };

    // The cloud sync path can flip a job to done without a live bus event
    // (desktop was asleep, phone woke up later); store changes cover it.
    const onJobsChanged = () => {
      void loadDesktopComputeJobs()
        .then((store) => {
          if (!active) return;
          for (const job of store.jobs) {
            if (job.requestedBy === origin) announce(job.id);
          }
        })
        .catch(() => {});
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
