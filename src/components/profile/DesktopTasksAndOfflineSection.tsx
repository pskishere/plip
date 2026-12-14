import { useEffect, useState } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import {
  cancelDesktopComputeJob,
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  loadDesktopComputeJobs,
  retryDesktopComputeJob,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import { useDeviceBusState } from '../../lib/media/deviceEventBus';
import {
  cancelOfflineAudiobookBuild,
  deleteOfflineAudiobookPack,
  downloadOfflineAudiobookPack,
  formatPackBytes,
  listenOfflineAudiobookDownloadProgress,
  listLocalOfflineAudiobookPacks,
  OFFLINE_AUDIOBOOK_CHANGED_EVENT,
  type LocalAudiobookPackSummary,
  type OfflineAudiobookDownloadProgress,
} from '../../lib/audio/offlineAudiobook';

interface DesktopTasksAndOfflineSectionProps {
  cloudConnected: boolean;
}

function kindBadgeLabel(kind: DesktopComputeJob['kind']): string {
  switch (kind) {
    case 'youtube_transcript':
      return translate('字幕');
    case 'book_translation':
      return translate('整书翻译');
    case 'book_audiobook':
      return translate('离线语音');
  }
}

export function DesktopTasksAndOfflineSection({
  cloudConnected,
}: DesktopTasksAndOfflineSectionProps) {
  const isDesktop = canRunDesktopComputeJobs();
  const isNative = isTauriApp();
  const deviceBus = useDeviceBusState();
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const [packs, setPacks] = useState<LocalAudiobookPackSummary[]>([]);
  const [downloadingPackId, setDownloadingPackId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<OfflineAudiobookDownloadProgress | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void Promise.all([
        loadDesktopComputeJobs().then((s) => s.jobs).catch(() => [] as DesktopComputeJob[]),
        listLocalOfflineAudiobookPacks().catch(() => [] as LocalAudiobookPackSummary[]),
      ]).then(([nextJobs, nextPacks]) => {
        if (!active) return;
        setJobs(nextJobs);
        setPacks(nextPacks);
      });
    };
    refresh();
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    window.addEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, refresh);
    window.addEventListener('plip:library-synced', refresh);
    return () => {
      active = false;
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
      window.removeEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, refresh);
      window.removeEventListener('plip:library-synced', refresh);
    };
  }, []);

  useEffect(() => {
    if (!isNative) return;
    let dispose: (() => void) | undefined;
    let active = true;
    void listenOfflineAudiobookDownloadProgress((progress) => {
      if (!active) return;
      setDownloadProgress(progress);
    }).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      dispose?.();
    };
  }, [isNative]);

  const totalLocalBytes = packs.reduce((sum, pack) => sum + pack.localBytes, 0);
  const localPackById = new Map(packs.map((p) => [p.packId, p]));
  const visibleJobs = jobs.slice(0, 12);

  if (!cloudConnected && visibleJobs.length === 0 && packs.length === 0) {
    return null;
  }

  const handleDownload = async (packId: string) => {
    if (downloadingPackId) return;
    setError('');
    setDownloadingPackId(packId);
    setDownloadProgress(null);
    try {
      await downloadOfflineAudiobookPack(packId);
    } catch (err) {
      setError(localizeNativeError(err) || translate('下载离线语音包失败'));
    } finally {
      setDownloadingPackId(null);
      setDownloadProgress(null);
    }
  };

  const handleDeletePack = async (packId: string) => {
    setError('');
    try {
      await deleteOfflineAudiobookPack(packId, false);
    } catch (err) {
      setError(localizeNativeError(err) || translate('清理离线语音包失败'));
    }
  };

  const handleClearAllPacks = async () => {
    setError('');
    try {
      for (const pack of packs) {
        await deleteOfflineAudiobookPack(pack.packId, false);
      }
    } catch (err) {
      setError(localizeNativeError(err) || translate('清理离线语音包失败'));
    }
  };

  return (
    <section aria-labelledby="profile-desktop-tasks-title" className="plip-settings-card space-y-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 id="profile-desktop-tasks-title" className="text-[13px] font-medium text-[var(--plip-ink)]">
            {translate('桌面任务与离线资源')}
          </h2>
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[10.5px] text-[var(--plip-ink-soft)]">
            <span
              className={`size-1.5 rounded-full ${
                isDesktop || deviceBus.hasOnlineDesktop
                  ? 'bg-emerald-500'
                  : 'bg-[var(--plip-ink-muted)]/50'
              }`}
              aria-hidden="true"
            />
            {isDesktop
              ? translate('本机在线')
              : deviceBus.hasOnlineDesktop
                ? translate('桌面在线')
                : translate('桌面离线')}
          </span>
        </div>
        {packs.length > 0 && (
          <div className="flex items-center gap-2 text-[11px] text-[var(--plip-ink-soft)]">
            <span>{translate('离线语音占 {size}', { size: formatPackBytes(totalLocalBytes) })}</span>
            <button
              type="button"
              onClick={() => void handleClearAllPacks()}
              className="cursor-pointer rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
            >
              {translate('全部清理')}
            </button>
          </div>
        )}
      </div>

      {visibleJobs.length === 0 && packs.length === 0 ? (
        <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
          {isDesktop
            ? translate('保持此电脑在线并开启云同步，手机端发送的视频字幕、整书翻译和离线语音包任务会自动在此后台处理并同步。')
            : translate('可在视频阅读页、翻译面板或听书音色菜单中将耗时任务交给在线电脑处理，完成后离线保存到本机。')}
        </p>
      ) : (
        <div className="space-y-2.5">
          {visibleJobs.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
                {translate('协同任务队列')}
              </div>
              {visibleJobs.map((job) => {
                const live = deviceBus.jobProgress[job.id];
                const isActive = job.status === 'pending' || job.status === 'running' || Boolean(live);
                const localPack = job.audiobookPackId ? localPackById.get(job.audiobookPackId) : undefined;
                const canDownloadPack =
                  isNative &&
                  job.kind === 'book_audiobook' &&
                  job.status === 'done' &&
                  Boolean(job.audiobookPackId) &&
                  !localPack?.complete;
                const isThisDownloading = Boolean(job.audiobookPackId && downloadingPackId === job.audiobookPackId);

                return (
                  <div
                    key={job.id}
                    className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)]/60 px-2.5 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex items-center gap-1.5">
                        <span className="shrink-0 rounded-md bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--plip-ink-soft)]">
                          {kindBadgeLabel(job.kind)}
                        </span>
                        <span className="truncate font-medium text-[var(--plip-ink)]">
                          {job.bookTitle || job.bookId}
                        </span>
                      </div>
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
                            className="cursor-pointer rounded-md bg-[var(--plip-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
                          >
                            {translate('取消')}
                          </button>
                        )}
                        {(job.status === 'failed' || job.status === 'cancelled') && (
                          <button
                            type="button"
                            onClick={() => void retryDesktopComputeJob(job.id)}
                            className="cursor-pointer rounded-md bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-accent)]"
                          >
                            {translate('重试')}
                          </button>
                        )}
                        {canDownloadPack && job.audiobookPackId && (
                          <button
                            type="button"
                            disabled={Boolean(downloadingPackId)}
                            onClick={() => void handleDownload(job.audiobookPackId!)}
                            className="cursor-pointer rounded-md bg-[var(--plip-accent)] px-2 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
                          >
                            {isThisDownloading ? translate('下载中…') : translate('离线下载')}
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="text-[11px] text-[var(--plip-ink-soft)]">
                      {isThisDownloading && downloadProgress && downloadProgress.total > 0
                        ? translate('正在下载离线语音（{completed}/{total} 章）…', {
                            completed: downloadProgress.completed,
                            total: downloadProgress.total,
                          })
                        : live?.message
                          ? live.message
                          : job.status === 'pending'
                            ? translate('等待桌面端开始处理…')
                            : job.status === 'running'
                              ? job.totalChapters
                                ? translate('桌面执行中（{completed}/{total} 章）…', {
                                    completed: job.completedChapters ?? 0,
                                    total: job.totalChapters,
                                  })
                                : translate('桌面端正在执行…')
                              : job.status === 'done'
                                ? job.kind === 'book_audiobook'
                                  ? localPack?.complete
                                    ? translate('已离线下载 · {size}', { size: formatPackBytes(localPack.localBytes) })
                                    : translate('桌面已生成（{size}），可离线下载', { size: formatPackBytes(job.totalBytes) })
                                  : job.kind === 'youtube_transcript'
                                    ? translate('已完成（{count} 句字幕）', { count: job.cueCount ?? 0 })
                                    : translate('已完成并同步至本机，可离线阅读')
                                : job.status === 'cancelled'
                                  ? translate('已取消')
                                  : job.error || translate('执行失败')}
                    </div>

                    {(live || job.status === 'running') && (
                      <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                        <div
                          className="h-full rounded-full bg-[var(--plip-accent)] transition-all duration-300"
                          style={{
                            width: `${Math.max(
                              6,
                              Math.round(
                                (live
                                  ? live.progress
                                  : job.totalChapters
                                    ? (job.completedChapters ?? 0) / job.totalChapters
                                    : 0.1) * 100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {packs.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
                {translate('本机已下载离线语音包')}
              </div>
              {packs.map((pack) => (
                <div
                  key={pack.packId}
                  className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)]/50 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-[var(--plip-ink)]">{pack.bookTitle || pack.bookId}</p>
                    <p className="truncate text-[11px] text-[var(--plip-ink-soft)]">
                      {pack.voiceLabel} ·{' '}
                      {pack.complete
                        ? translate('{count} 章 · 断网可听', { count: pack.downloadedChapters.length })
                        : translate('已生成 {done}/{total} 章（未完成）', {
                            done: pack.downloadedChapters.length,
                            total: Math.max(pack.totalChapters, pack.downloadedChapters.length),
                          })}{' '}
                      · {formatPackBytes(pack.localBytes)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeletePack(pack.packId)}
                    className="shrink-0 cursor-pointer rounded-md bg-[var(--plip-surface)] px-2 py-1 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
                  >
                    {translate('清理')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-[var(--plip-danger)]">
          {error}
        </p>
      )}
    </section>
  );
}
