import { useEffect } from 'react';
import { translate } from '../lib/i18n';
import {
  canRunDesktopComputeJobs,
  currentComputeOrigin,
  DESKTOP_JOBS_CHANGED_EVENT,
  loadDesktopComputeJobs,
  type DesktopComputeJob,
} from '../lib/media/desktopComputeJobs';
import { DEVICE_BUS_EVENT, type DeviceBusEvent } from '../lib/media/deviceEventBus';

// The device bus already carries job.completed / job.failed events to every
// signed-in device, but without this watcher nobody turned them into words.
// The `requestedBy` field on each job already says which origin dispatched
// it, so the watcher only needs to ask: did *this* device send it? When yes,
// and the job has finished (via the live bus or the quieter cloud-sync path),
// the outcome is announced through the app toast — a phone that dispatched a
// translation from the reader always learns the moment the desktop delivers.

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
  switch (job.kind) {
    case 'youtube_transcript':
      return translate('电脑已完成「{title}」的字幕（{count} 句）', {
        title,
        count: job.cueCount ?? 0,
      });
    case 'book_translation':
      return translate('电脑已完成「{title}」整书翻译，云同步后即可离线阅读', { title });
    case 'book_audiobook':
      return translate('电脑已生成「{title}」离线语音包，可在听书菜单下载', { title });
  }
}

function jobFailureLabel(job: DesktopComputeJob): string {
  const title = job.bookTitle || job.bookId;
  return job.error
    ? translate('电脑处理「{title}」任务失败：{error}', { title, error: job.error })
    : translate('电脑处理「{title}」任务失败', { title });
}

export function useDesktopTaskAnnouncer({ cloudConnected, onToast }: DesktopTaskAnnouncerOptions) {
  useEffect(() => {
    if (!canRunDesktopComputeJobs() && !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return;
    if (!cloudConnected) return;
    let active = true;
    const origin = currentComputeOrigin();

    const announce = (jobId: string) => {
      if (!jobId || announcedJobIds.has(jobId)) return;
      void loadDesktopComputeJobs()
        .then((store) => {
          if (!active) return;
          const job = store.jobs.find((candidate) => candidate.id === jobId);
          // Only announce jobs this device dispatched, and only once per job.
          if (!job || job.requestedBy !== origin) return;
          if (job.status !== 'done' && job.status !== 'failed') return;
          announcedJobIds.add(jobId);
          if (announcedJobIds.size > 240) {
            for (const stale of [...announcedJobIds].slice(0, announcedJobIds.size - MAX_ANNOUNCED)) {
              announcedJobIds.delete(stale);
            }
          }
          onToast(job.status === 'done' ? jobOutcomeLabel(job) : jobFailureLabel(job));
        })
        .catch(() => {});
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
    return () => {
      active = false;
      window.removeEventListener(DEVICE_BUS_EVENT, onBusEvent);
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, onJobsChanged);
    };
  }, [cloudConnected, onToast]);
}
