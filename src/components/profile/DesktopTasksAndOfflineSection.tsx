import { useCallback, useEffect, useState } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import {
  canRunDesktopComputeJobs,
  clearFinishedDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  loadDesktopComputeJobs,
  removeDesktopComputeJob,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import {
  acknowledgeDesktopTasksTray,
  DesktopJobRow,
  DESKTOP_TRAY_VISIBLE_EVENT,
  isDesktopTasksTrayEnabled,
  setDesktopTasksTrayEnabled,
} from './DesktopJobRow';
import {
  compareDesktopTaskOrder,
  isListedDesktopTask,
  jobCountsAsInProgress,
  type QueueBook,
} from '../../lib/media/desktopWorkerPolicy';
import {
  getInstalledExternalPluginIdsSync,
  useInstalledExternalPlugins,
} from '../../lib/native/externalPluginBridge';
import { getAllBooks } from '../../lib/storage/db';
import { peerDisplayName, useDeviceBusState } from '../../lib/media/deviceEventBus';
import {
  deleteOfflineAudiobookPack,
  downloadOfflineAudiobookPack,
  formatPackBytes,
  listenOfflineAudiobookDownloadProgress,
  listCloudOfflineAudiobookPacks,
  listLocalOfflineAudiobookPacks,
  OFFLINE_AUDIOBOOK_CHANGED_EVENT,
  type CloudAudiobookPackSummary,
  type LocalAudiobookPackSummary,
  type OfflineAudiobookDownloadProgress,
} from '../../lib/audio/offlineAudiobook';

interface DesktopTasksAndOfflineSectionProps {
  cloudConnected: boolean;
  /** Opens the task's book on the page the reader last saved. */
  onOpenBook?: (bookId: string) => void;
}

export function DesktopTasksAndOfflineSection({
  cloudConnected,
  onOpenBook,
}: DesktopTasksAndOfflineSectionProps) {
  const isDesktop = canRunDesktopComputeJobs();
  const isNative = isTauriApp();
  const deviceBus = useDeviceBusState();
  const externalPlugins = useInstalledExternalPlugins();
  const installedPluginIds =
    externalPlugins.length > 0
      ? new Set(externalPlugins.map((p) => p.id))
      : getInstalledExternalPluginIdsSync();
  // Every device that is on the bus right now, this one included.
  const onlineDevices = deviceBus.peers;
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const [libraryBooks, setLibraryBooks] = useState<QueueBook[] | null>(null);
  const [packs, setPacks] = useState<LocalAudiobookPackSummary[]>([]);
  const [cloudPacks, setCloudPacks] = useState<CloudAudiobookPackSummary[]>([]);
  const [checkingCloud, setCheckingCloud] = useState(false);
  const [downloadingPackId, setDownloadingPackId] = useState<string | null>(null);
  const [clearingPackId, setClearingPackId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<OfflineAudiobookDownloadProgress | null>(null);
  const [error, setError] = useState('');
  const [jobFilter, setJobFilter] = useState<'all' | 'active' | 'finished'>('all');
  const [trayEnabled, setTrayEnabled] = useState<boolean>(() => isDesktopTasksTrayEnabled());

  useEffect(() => {
    if (!cloudConnected) return;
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
    window.addEventListener('plip:library-synced', refresh);
    return () => {
      active = false;
      window.removeEventListener('plip:library-synced', refresh);
    };
  }, [cloudConnected]);

  useEffect(() => {
    const syncTray = () => setTrayEnabled(isDesktopTasksTrayEnabled());
    window.addEventListener(DESKTOP_TRAY_VISIBLE_EVENT, syncTray);
    window.addEventListener('storage', syncTray);
    return () => {
      window.removeEventListener(DESKTOP_TRAY_VISIBLE_EVENT, syncTray);
      window.removeEventListener('storage', syncTray);
    };
  }, []);

  useEffect(() => {
    if (!cloudConnected) return;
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
  }, [cloudConnected]);

  // The list is already on screen, so the corner pill must not call the same
  // finished jobs a new update.
  useEffect(() => {
    if (!cloudConnected) return;
    acknowledgeDesktopTasksTray(jobs);
  }, [cloudConnected, jobs]);

  // Phones only: discover desktop-generated packs waiting in the cloud even
  // when the live device bus / sync loop hasn't delivered them yet.
  const refreshCloudPacks = useCallback(() => {
    if (isDesktop || !isNative || !cloudConnected) return;
    setCheckingCloud(true);
    void listCloudOfflineAudiobookPacks()
      .then((nextCloudPacks) => setCloudPacks(nextCloudPacks))
      .finally(() => setCheckingCloud(false));
  }, [isDesktop, isNative, cloudConnected]);

  useEffect(() => {
    if (isDesktop || !isNative || !cloudConnected) return;
    let active = true;
    const initialCheck = window.setTimeout(() => {
      if (!active) return;
      setCheckingCloud(true);
      void listCloudOfflineAudiobookPacks()
        .then((nextCloudPacks) => {
          if (active) setCloudPacks(nextCloudPacks);
        })
        .finally(() => {
          if (active) setCheckingCloud(false);
        });
    }, 2000);
    const onChanged = () => {
      if (!active) return;
      void listCloudOfflineAudiobookPacks()
        .then((nextCloudPacks) => {
          if (active) setCloudPacks(nextCloudPacks);
        })
        .catch(() => {});
    };
    window.addEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, onChanged);
    return () => {
      active = false;
      window.clearTimeout(initialCheck);
      window.removeEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, onChanged);
    };
  }, [isDesktop, isNative, cloudConnected]);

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
  const shelf = isDesktop ? libraryBooks : null;
  const taskJobs = jobs.filter((job) => isListedDesktopTask(job));
  const visibleJobs = (jobFilter === 'active'
    ? taskJobs.filter((job) => jobCountsAsInProgress(job, shelf, installedPluginIds))
    : jobFilter === 'finished'
      ? taskJobs.filter((job) => job.status !== 'pending' && job.status !== 'running')
      : taskJobs
  ).slice().sort(compareDesktopTaskOrder);
  const finishedJobs = taskJobs.filter((job) => job.status !== 'pending' && job.status !== 'running');
  // Cloud packs the desktop prepared that aren't fully on this device yet.
  // Packs whose job is already visible in the queue above are excluded so the
  // same pack never shows twice with competing buttons.
  const jobPackIds = new Set(
    visibleJobs.map((job) => job.audiobookPackId).filter((id): id is string => Boolean(id)),
  );
  const pendingCloudPacks = cloudPacks.filter(
    (pack) =>
      !jobPackIds.has(pack.packId) && (!localPackById.has(pack.packId) || !pack.complete),
  );

  if (!cloudConnected) {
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
      setError(localizeNativeError(err) || translate('下载语音失败'));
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
      setError(localizeNativeError(err) || translate('清理语音失败'));
    }
  };

  const handleClearCloudPack = async (packId: string) => {
    if (clearingPackId) return;
    setError('');
    setClearingPackId(packId);
    try {
      await deleteOfflineAudiobookPack(packId, true);
      const job = jobs.find((item) => item.audiobookPackId === packId);
      if (job) await removeDesktopComputeJob(job.id);
    } catch (err) {
      setError(localizeNativeError(err) || translate('清理语音失败'));
    } finally {
      setClearingPackId(null);
    }
  };

  const handleClearAllCloudPacks = async () => {
    if (clearingPackId) return;
    setError('');
    setClearingPackId('*');
    try {
      for (const pack of pendingCloudPacks) {
        await deleteOfflineAudiobookPack(pack.packId, true);
      }
    } catch (err) {
      setError(localizeNativeError(err) || translate('清理语音失败'));
    } finally {
      setClearingPackId(null);
    }
  };

  const handleClearAllPacks = async () => {
    setError('');
    try {
      for (const pack of packs) {
        await deleteOfflineAudiobookPack(pack.packId, false);
      }
    } catch (err) {
      setError(localizeNativeError(err) || translate('清理语音失败'));
    }
  };

  const handleRemoveJob = (jobId: string) => {
    setError('');
    void removeDesktopComputeJob(jobId).catch((err) => {
      setError(localizeNativeError(err) || translate('清理语音失败'));
    });
  };

  const handleClearFinishedJobs = () => {
    setError('');
    void clearFinishedDesktopComputeJobs().catch((err) => {
      setError(localizeNativeError(err) || translate('清理语音失败'));
    });
  };

  return (
    <section aria-labelledby="profile-desktop-tasks-title" className="plip-settings-card space-y-3 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="profile-desktop-tasks-title" className="text-[13px] font-medium text-[var(--plip-ink)]">
            {translate('桌面任务与离线内容')}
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
              ? translate('当前设备在线')
              : deviceBus.hasOnlineDesktop
                ? translate('桌面端在线')
                : translate('桌面端离线')}
          </span>
          {onlineDevices.length > 0 && (
            <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--plip-ink-soft)]">
              <span>{translate('在线设备')}</span>
              {onlineDevices.map((peer) => (
                <span
                  key={peer.device}
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--plip-surface-muted)] px-2 py-0.5"
                >
                  <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                  {peerDisplayName(peer)}
                </span>
              ))}
            </span>
          )}
        </div>
        {packs.length > 0 && (
          <div className="ms-auto flex flex-wrap items-center justify-end gap-2 text-[11px] text-[var(--plip-ink-soft)]">
            <span className="whitespace-nowrap">{translate('离线语音占 {size}', { size: formatPackBytes(totalLocalBytes) })}</span>
            <button
              type="button"
              onClick={() => void handleClearAllPacks()}
              className="shrink-0 cursor-pointer rounded-md bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
            >
              {translate('全部清理')}
            </button>
          </div>
        )}
      </div>

      {isDesktop && (
        <label className="flex cursor-pointer items-center justify-between gap-3 border-b border-[var(--plip-border)]/60 pb-3">
          <div className="min-w-0">
            <span className="block text-xs font-medium text-[var(--plip-ink)]">
              {translate('显示桌面悬浮任务栏')}
            </span>
            <span className="block text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('有进行中或刚完成的桌面任务时，在页面角落显示悬浮任务栏。')}
            </span>
          </div>
          <input
            type="checkbox"
            role="switch"
            checked={trayEnabled}
            onChange={(e) => {
              const next = e.target.checked;
              setTrayEnabled(next);
              setDesktopTasksTrayEnabled(next);
            }}
            className="plip-setting-switch shrink-0"
          />
        </label>
      )}

      {taskJobs.length === 0 && packs.length === 0 && pendingCloudPacks.length === 0 ? (
        <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
          {isDesktop
            ? translate('让桌面端保持在线并连接云盘，手机发来的字幕、整书翻译和语音任务会自动完成并同步回手机。')
            : translate('在视频、翻译或听书中，可将任务交给在线的桌面端处理，完成后自动保存到本机。')}
        </p>
      ) : (
        <div className="space-y-2.5">
          {taskJobs.length > 0 && (
            <div>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
                    {translate('桌面任务')}
                  </span>
                  <div
                    role="group"
                    aria-label={translate('桌面任务')}
                    className="inline-flex items-center rounded-full bg-[var(--plip-surface-muted)] p-0.5 text-[11px]"
                  >
                    {([
                      ['all', translate('全部')],
                      ['active', translate('进行中')],
                      ['finished', translate('已完成')],
                    ] as const).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={jobFilter === id}
                        onClick={() => setJobFilter(id)}
                        className={`cursor-pointer rounded-full px-2 py-0.5 font-medium transition ${
                          jobFilter === id
                            ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-xs'
                            : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {finishedJobs.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearFinishedJobs}
                    className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)] hover:text-[var(--plip-ink)]"
                  >
                    {translate('清除已完成')}
                  </button>
                )}
              </div>
              {visibleJobs.length === 0 ? (
                <p className="text-[11px] text-[var(--plip-ink-soft)]">
                  {jobFilter === 'active'
                    ? translate('没有进行中的任务')
                    : jobFilter === 'finished'
                      ? translate('没有已完成的任务')
                      : translate('暂无任务')}
                </p>
              ) : (
                <div className="divide-y divide-[var(--plip-border)]/60">
                  {visibleJobs.map((job) => {
                    const localPack = job.audiobookPackId ? localPackById.get(job.audiobookPackId) : undefined;
                    return (
                      <DesktopJobRow
                        key={job.id}
                        job={job}
                        isDesktop={isDesktop}
                        isNative={isNative}
                        libraryBooks={shelf}
                        localPack={localPack}
                        downloadingPackId={downloadingPackId}
                        downloadProgress={downloadProgress}
                        onDownloadPack={(packId) => void handleDownload(packId)}
                        onClearPack={(packId) => void handleClearCloudPack(packId)}
                        onRemove={handleRemoveJob}
                        onOpenBook={
                          onOpenBook && libraryBooks?.some((book) => book.id === job.bookId)
                            ? onOpenBook
                            : undefined
                        }
                      />
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {packs.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
                {translate('已下载到本机的语音')}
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
                    className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
                  >
                    {translate('清理')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {pendingCloudPacks.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 text-[11px] font-medium text-[var(--plip-ink-muted)]">
              {translate('桌面端已生成的语音，等待下载')}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={checkingCloud || clearingPackId !== null}
                onClick={() => void handleClearAllCloudPacks()}
                className="cursor-pointer rounded-md bg-[var(--plip-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] disabled:opacity-50"
              >
                {translate('全部清理')}
              </button>
              <button
                type="button"
                disabled={checkingCloud}
                onClick={() => refreshCloudPacks()}
                className="cursor-pointer rounded-md bg-[var(--plip-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] disabled:opacity-50"
              >
                {checkingCloud ? translate('正在检查云盘…') : translate('刷新')}
              </button>
            </div>
          </div>
          {pendingCloudPacks.map((pack) => (
            <div
              key={pack.packId}
              className="flex items-center justify-between gap-2 border-t border-[var(--plip-border)] py-2 text-xs first:border-t-0"
            >
              <div className="min-w-0">
                <p className="truncate font-medium text-[var(--plip-ink)]">{pack.bookTitle || pack.bookId}</p>
                <p className="truncate text-[11px] text-[var(--plip-ink-soft)]">
                  {pack.voiceLabel} ·{' '}
                  {translate('{count} 章 · {size} · 无需桌面端在线', {
                    count: pack.totalChapters,
                    size: formatPackBytes(pack.totalBytes),
                  })}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={clearingPackId !== null}
                  onClick={() => void handleClearCloudPack(pack.packId)}
                  className="inline-flex min-h-6 cursor-pointer items-center rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] disabled:opacity-50"
                >
                  {translate('清理')}
                </button>
                <button
                  type="button"
                  disabled={downloadingPackId === pack.packId || clearingPackId !== null}
                  onClick={() => void handleDownload(pack.packId)}
                  className="inline-flex min-h-8 cursor-pointer items-center rounded-lg bg-[var(--plip-accent)] px-3 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                >
                  {downloadingPackId === pack.packId
                    ? translate('下载中…')
                    : translate('离线下载')}
                </button>
              </div>
            </div>
          ))}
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
