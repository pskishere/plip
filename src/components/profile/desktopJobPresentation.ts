import { translate } from "../../lib/i18n";
import { BookOpen, FileText, Headphones, Play } from "../icons/IconfontIcons";
import type { DesktopComputeJob } from "../../lib/media/desktopComputeJobs";
import type { JobBlockReason } from "../../lib/media/desktopWorkerPolicy";
import {
  formatPackBytes,
  type LocalAudiobookPackSummary,
  type OfflineAudiobookDownloadProgress,
} from "../../lib/audio/offlineAudiobook";

export function kindBadgeLabel(kind: DesktopComputeJob['kind']): string {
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
export function kindBadgeClass(kind: DesktopComputeJob['kind']): string {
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

export function isJobActive(
  job: DesktopComputeJob,
  live?: unknown,
): boolean {
  return job.status === 'pending' || job.status === 'running' || Boolean(live);
}

export function kindIconSpec(kind: DesktopComputeJob['kind']) {
  switch (kind) {
    case 'book_audiobook':
      return { tone: 'amber' as const, Icon: Headphones };
    case 'book_translation':
      return { tone: 'blue' as const, Icon: BookOpen };
    case 'youtube_transcript':
      return { tone: 'emerald' as const, Icon: FileText };
    case 'youtube_download':
      return { tone: 'violet' as const, Icon: Play };
  }
}

